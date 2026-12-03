import type { UIMessageChunk } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONNECTION_ERROR_MESSAGE,
  DISCONNECTED_MESSAGE,
  WebSocketChatTransport,
  type ServerEvent,
} from '@/lib/ws-chat-transport'
import type { ChatMessage } from '@/types/chat'

// WebSocket falso: o teste decide quando abre, o que o "servidor" manda e quando cai
class FakeSocket extends EventTarget {
  static readonly OPEN = 1
  static instances: FakeSocket[] = []
  readyState = 0
  sent: Array<Record<string, unknown>> = []

  constructor(public url: string) {
    super()
    FakeSocket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  serverSends(event: ServerEvent) {
    this.serverSendsRaw(JSON.stringify(event))
  }
  serverSendsRaw(data: string) {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
  drop() {
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }
}

const userMessage: ChatMessage = {
  id: 'u1',
  role: 'user',
  parts: [
    { type: 'text', text: 'Minha matrícula é 12345' },
    { type: 'file', mediaType: 'application/pdf', filename: 'a.pdf', url: 'data:application/pdf;base64,AAAA' },
  ],
}

async function readAll(stream: ReadableStream<UIMessageChunk>) {
  const chunks: UIMessageChunk[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return chunks
    chunks.push(value)
  }
}

// Abre a conexão e manda a pergunta; devolve o socket, o stream e o requestId usado
async function ask(transport: WebSocketChatTransport, abortSignal?: AbortSignal) {
  const pending = transport.sendMessages({
    chatId: 'conversa-1',
    messages: [userMessage],
    abortSignal,
    trigger: 'submit-message',
    messageId: undefined,
  })
  const socket = FakeSocket.instances.at(-1)!
  socket.open()
  const stream = await pending
  const requestId = socket.sent.at(-1)!.requestId as string
  return { socket, stream, requestId }
}

beforeEach(() => {
  FakeSocket.instances = []
  vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('WebSocketChatTransport', () => {
  it('manda USER_MESSAGE com a conversa (anexos sem o conteúdo) e monta a resposta dos eventos', async () => {
    const transport = new WebSocketChatTransport('ws://localhost:3000/ws/chat')
    const { socket, stream, requestId } = await ask(transport)

    expect(socket.url).toBe('ws://localhost:3000/ws/chat')
    const sent = socket.sent[0]!
    expect(sent).toMatchObject({ type: 'USER_MESSAGE', id: 'conversa-1', trigger: 'submit-message' })
    const parts = (sent.messages as ChatMessage[])[0]!.parts
    expect(parts[1]).toMatchObject({ type: 'file', url: '' })

    socket.serverSends({ type: 'STATUS_UPDATE', requestId, state: 'tool', message: 'Consultando sistema de matrículas…' })
    socket.serverSends({ type: 'SOURCE', requestId, source: { sourceType: 'url', url: 'https://www.iesb.br/', title: 'IESB' } })
    socket.serverSends({ type: 'TEXT_CHUNK', requestId, delta: 'Matrícula ' })
    socket.serverSends({ type: 'TEXT_CHUNK', requestId, delta: 'ativa.' })
    socket.serverSends({ type: 'TEXT_CHUNK', requestId: 'outro-pedido', delta: 'não é meu' })
    socket.serverSends({ type: 'MESSAGE_COMPLETE', requestId })

    const chunks = await readAll(stream)
    const textId = `text-${requestId}`
    expect(chunks).toEqual([
      { type: 'start' },
      {
        type: 'data-status',
        data: { state: 'tool', message: 'Consultando sistema de matrículas…' },
        transient: true,
      },
      expect.objectContaining({ type: 'source-url', url: 'https://www.iesb.br/', title: 'IESB' }),
      { type: 'text-start', id: textId },
      { type: 'text-delta', id: textId, delta: 'Matrícula ' },
      { type: 'text-delta', id: textId, delta: 'ativa.' },
      { type: 'text-end', id: textId },
      { type: 'finish' },
    ])
  })

  it('mensagem fora do contrato é ignorada sem quebrar a resposta', async () => {
    const { socket, stream, requestId } = await ask(new WebSocketChatTransport('ws://x'))

    for (const raw of [
      'null',
      '42',
      '"texto"',
      '[]',
      'não é json',
      JSON.stringify({ type: 'TEXT_CHUNK', delta: 'sem requestId' }),
      JSON.stringify({ type: 'TEXT_CHUNK', requestId: 123, delta: 'requestId número' }),
      JSON.stringify({ type: 'DISCONNECTED', requestId }),
      JSON.stringify({ type: 'constructor', requestId }),
      JSON.stringify({ type: 'TEXT_CHUNK', requestId: '__proto__', delta: 'x' }),
    ]) {
      expect(() => socket.serverSendsRaw(raw)).not.toThrow()
    }
    socket.serverSends({ type: 'TEXT_CHUNK', requestId, delta: 'ok' })
    socket.serverSends({ type: 'MESSAGE_COMPLETE', requestId })

    const chunks = await readAll(stream)
    const textId = `text-${requestId}`
    expect(chunks).toEqual([
      { type: 'start' },
      { type: 'text-start', id: textId },
      { type: 'text-delta', id: textId, delta: 'ok' },
      { type: 'text-end', id: textId },
      { type: 'finish' },
    ])
  })

  it('ERROR do servidor vira erro do useChat com a mensagem amigável', async () => {
    const { socket, stream, requestId } = await ask(new WebSocketChatTransport('ws://x'))

    socket.serverSends({ type: 'ERROR', requestId, code: 'TIMEOUT', message: 'A resposta demorou mais do que o esperado.' })

    const chunks = await readAll(stream)
    expect(chunks.at(-1)).toEqual({ type: 'error', errorText: 'A resposta demorou mais do que o esperado.' })
  })

  it('conexão que cai no meio da resposta avisa o usuário', async () => {
    const { socket, stream } = await ask(new WebSocketChatTransport('ws://x'))

    socket.drop()

    const chunks = await readAll(stream)
    expect(chunks.at(-1)).toEqual({ type: 'error', errorText: DISCONNECTED_MESSAGE })
  })

  it('servidor fora do ar: a pergunta falha com aviso de conexão', async () => {
    const transport = new WebSocketChatTransport('ws://x')
    const pending = transport.sendMessages({
      chatId: 'c',
      messages: [userMessage],
      abortSignal: undefined,
      trigger: 'submit-message',
      messageId: undefined,
    })
    FakeSocket.instances.at(-1)!.drop()

    await expect(pending).rejects.toThrow(CONNECTION_ERROR_MESSAGE)
  })

  it('botão parar manda CANCEL para o servidor', async () => {
    const controller = new AbortController()
    const { socket, stream, requestId } = await ask(new WebSocketChatTransport('ws://x'), controller.signal)

    controller.abort()

    await readAll(stream)
    expect(socket.sent.at(-1)).toEqual({ type: 'CANCEL', requestId })
  })

  it('reaproveita a conexão aberta e reconecta depois que ela cai', async () => {
    const transport = new WebSocketChatTransport('ws://x')
    const first = await ask(transport)
    first.socket.serverSends({ type: 'MESSAGE_COMPLETE', requestId: first.requestId })
    await readAll(first.stream)

    // Segunda pergunta na mesma conexão
    await transport.sendMessages({
      chatId: 'c',
      messages: [userMessage],
      abortSignal: undefined,
      trigger: 'submit-message',
      messageId: undefined,
    })
    expect(FakeSocket.instances).toHaveLength(1)

    // Caiu: a próxima pergunta abre outra conexão
    first.socket.drop()
    await ask(transport)
    expect(FakeSocket.instances).toHaveLength(2)
  })
})
