import type { ChatTransport, UIMessageChunk } from 'ai'
import { toAgentMessages } from '@/lib/chat'
import type { ChatMessage } from '@/types/chat'

// Eventos que o mastra-core manda pelo WebSocket (contrato em docs/chat-websocket.md)
export type ServerEvent =
  | { type: 'STATUS_UPDATE'; requestId: string; state: string; message: string }
  | { type: 'TEXT_CHUNK'; requestId: string; delta: string }
  | {
      type: 'SOURCE'
      requestId: string
      source:
        | { sourceType: 'url'; url: string; title?: string }
        | { sourceType: 'document'; title: string; filename?: string; mediaType: string }
    }
  | { type: 'ERROR'; requestId: string; code: string; message: string }
  | { type: 'MESSAGE_COMPLETE'; requestId: string }

export const CONNECTION_ERROR_MESSAGE =
  'Sem conexão com o assistente. Verifique sua internet e tente novamente.'
export const DISCONNECTED_MESSAGE =
  'A conexão com o assistente caiu no meio da resposta. Tente novamente.'

type Listener = (event: ServerEvent | { type: 'DISCONNECTED' }) => void

const SERVER_EVENT_TYPES = new Set<string>([
  'STATUS_UPDATE',
  'TEXT_CHUNK',
  'SOURCE',
  'ERROR',
  'MESSAGE_COMPLETE',
])

// Confere o formato da mensagem do servidor. Mensagem fora do contrato (null, número,
// type desconhecido, requestId que não é texto) é ignorada em vez de quebrar o chat.
export function parseServerEvent(raw: string): ServerEvent | undefined {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null) return undefined
  const { type, requestId } = data as { type?: unknown; requestId?: unknown }
  if (typeof type !== 'string' || !SERVER_EVENT_TYPES.has(type)) return undefined
  if (typeof requestId !== 'string') return undefined
  return data as ServerEvent
}

// Transporte do useChat por WebSocket: manda a pergunta pelo socket e transforma os eventos
// do servidor (STATUS_UPDATE, TEXT_CHUNK...) de volta no formato que o useChat entende.
// Uma conexão só, aberta na primeira pergunta e reaberta sozinha se cair.
export class WebSocketChatTransport implements ChatTransport<ChatMessage> {
  private socket?: WebSocket
  private opening?: Promise<WebSocket>
  private readonly listeners = new Map<string, Listener>()

  constructor(private readonly url: string) {}

  private connect(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket)
    if (this.opening) return this.opening

    this.opening = new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(this.url)

      socket.addEventListener('open', () => {
        this.socket = socket
        this.opening = undefined
        resolve(socket)
      })
      socket.addEventListener('message', (event) => {
        const data = parseServerEvent(String(event.data))
        if (!data) return
        const listener = this.listeners.get(data.requestId)
        if (typeof listener === 'function') listener(data)
      })
      socket.addEventListener('close', () => {
        if (this.socket === socket) this.socket = undefined
        if (this.opening) {
          this.opening = undefined
          reject(new Error(CONNECTION_ERROR_MESSAGE))
        }
        // Quem esperava resposta fica sabendo que a conexão caiu
        for (const listener of [...this.listeners.values()]) listener({ type: 'DISCONNECTED' })
      })
    })
    return this.opening
  }

  async sendMessages({
    chatId,
    messages,
    abortSignal,
    trigger,
    messageId,
  }: Parameters<ChatTransport<ChatMessage>['sendMessages']>[0]): Promise<
    ReadableStream<UIMessageChunk>
  > {
    const socket = await this.connect()
    const requestId = crypto.randomUUID()
    const textId = `text-${requestId}`
    const listeners = this.listeners

    return new ReadableStream<UIMessageChunk>({
      start(controller) {
        let textStarted = false
        let closed = false

        const close = (last?: UIMessageChunk) => {
          if (closed) return
          closed = true
          listeners.delete(requestId)
          if (last) controller.enqueue(last)
          controller.close()
        }

        listeners.set(requestId, (event) => {
          switch (event.type) {
            case 'STATUS_UPDATE':
              controller.enqueue({
                type: 'data-status',
                data: { state: event.state, message: event.message },
                transient: true,
              })
              break
            case 'TEXT_CHUNK':
              if (!textStarted) {
                textStarted = true
                controller.enqueue({ type: 'text-start', id: textId })
              }
              controller.enqueue({ type: 'text-delta', id: textId, delta: event.delta })
              break
            case 'SOURCE': {
              const sourceId = `${requestId}-${Math.random().toString(36).slice(2)}`
              const { source } = event
              controller.enqueue(
                source.sourceType === 'url'
                  ? { type: 'source-url', sourceId, url: source.url, title: source.title }
                  : {
                      type: 'source-document',
                      sourceId,
                      title: source.title,
                      filename: source.filename,
                      mediaType: source.mediaType,
                    },
              )
              break
            }
            case 'ERROR':
              close({ type: 'error', errorText: event.message })
              break
            case 'MESSAGE_COMPLETE':
              if (textStarted) controller.enqueue({ type: 'text-end', id: textId })
              close({ type: 'finish' })
              break
            case 'DISCONNECTED':
              close({ type: 'error', errorText: DISCONNECTED_MESSAGE })
              break
          }
        })

        // Botão "parar": avisa o servidor para interromper a geração
        abortSignal?.addEventListener(
          'abort',
          () => {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'CANCEL', requestId }))
            }
            close()
          },
          { once: true },
        )

        controller.enqueue({ type: 'start' })
        socket.send(
          JSON.stringify({
            type: 'USER_MESSAGE',
            requestId,
            id: chatId,
            trigger,
            messageId,
            messages: toAgentMessages(messages),
          }),
        )
      },
    })
  }

  // O servidor não guarda respostas para retomar depois
  async reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    return null
  }
}
