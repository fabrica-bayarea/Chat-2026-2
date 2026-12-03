import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import type { WSContext } from "hono/ws";
import type { UIMessageChunk } from "ai";
import type { ServerConfig } from "../config/server.config.js";
import type { IncomingMessage } from "../context/context-window.js";
import { buildChatBodySchema } from "./chat.schema.js";
import { createChatStream } from "./chat.stream.js";
import { STREAM_ERROR_MESSAGES, type ChatErrorCode } from "./error.js";

// Chat por WebSocket (GET /ws/chat). Contrato completo em docs/chat-websocket.md.
//
// Cliente → servidor (uma mensagem JSON por envio):
//   { type: "USER_MESSAGE", requestId, id?, messages }   pergunta (mesmo corpo do POST /api/chat)
//   { type: "CANCEL", requestId }                        para a resposta em andamento
//
// Servidor → cliente:
//   { type: "STATUS_UPDATE", requestId, state, message } o que o agente está fazendo
//   { type: "TEXT_CHUNK", requestId, delta }             pedaço da resposta (streaming)
//   { type: "SOURCE", requestId, source }                fonte do RAG usada na resposta
//   { type: "ERROR", requestId, code, message }          falha (encerra o pedido)
//   { type: "MESSAGE_COMPLETE", requestId }              resposta terminou
//
// Cada pedido termina com MESSAGE_COMPLETE ou com ERROR (ou com nada, se o cliente cancelou).

export type SocketErrorCode = ChatErrorCode | "BUSY";

export type SocketSource =
  | { sourceType: "url"; url: string; title?: string }
  | { sourceType: "document"; title: string; filename?: string; mediaType: string };

export type ServerEvent =
  | { type: "STATUS_UPDATE"; requestId: string; state: string; message: string }
  | { type: "TEXT_CHUNK"; requestId: string; delta: string }
  | { type: "SOURCE"; requestId: string; source: SocketSource }
  | { type: "ERROR"; requestId: string; code: SocketErrorCode; message: string }
  | { type: "MESSAGE_COMPLETE"; requestId: string };

const SOCKET_ERROR_MESSAGES = {
  INVALID_REQUEST: "Mensagem inválida. Atualize a página e tente novamente.",
  BUSY: "Aguarde a resposta atual terminar antes de enviar outra pergunta.",
} as const;

// O fluxo do chat devolve só o texto do erro; o código volta pelo texto (são fixos)
function errorCodeFromText(text: string): SocketErrorCode {
  const found = Object.entries(STREAM_ERROR_MESSAGES).find(([, message]) => message === text);
  return (found?.[0] as SocketErrorCode | undefined) ?? "INTERNAL_ERROR";
}

// Traduz um evento do fluxo do chat (protocolo do AI SDK) para o evento do WebSocket.
// Eventos internos (start, text-start, finish, passos...) não vão para o cliente.
export function toServerEvent(chunk: UIMessageChunk, requestId: string): ServerEvent | undefined {
  switch (chunk.type) {
    case "data-status": {
      const data = chunk.data as { state: string; message: string };
      return { type: "STATUS_UPDATE", requestId, state: data.state, message: data.message };
    }
    case "text-delta":
      return chunk.delta ? { type: "TEXT_CHUNK", requestId, delta: chunk.delta } : undefined;
    case "source-url":
      return { type: "SOURCE", requestId, source: { sourceType: "url", url: chunk.url, title: chunk.title } };
    case "source-document":
      return {
        type: "SOURCE",
        requestId,
        source: {
          sourceType: "document",
          title: chunk.title,
          filename: chunk.filename,
          mediaType: chunk.mediaType,
        },
      };
    case "error":
      return { type: "ERROR", requestId, code: errorCodeFromText(chunk.errorText), message: chunk.errorText };
    default:
      return undefined;
  }
}

type ClientMessage =
  | { type: "USER_MESSAGE"; requestId: string; id?: string; messages: IncomingMessage[] }
  | { type: "CANCEL"; requestId: string };

// Cria o fluxo do chat; no teste dá para trocar por um falso
export type ChatStreamFactory = (
  messages: IncomingMessage[],
  signal: AbortSignal,
) => ReadableStream<UIMessageChunk>;

export function registerChatWebSocket(
  app: Hono,
  config: Pick<ServerConfig, "corsOrigins" | "maxBodyBytes" | "maxMessages" | "maxMessageChars">,
  createStream: ChatStreamFactory = createChatStream,
) {
  const { upgradeWebSocket, injectWebSocket, wss } = createNodeWebSocket({ app });
  // Mensagem acima do limite derruba a conexão antes de ocupar memória (mesmo limite do POST)
  wss.options.maxPayload = config.maxBodyBytes;

  const bodySchema = buildChatBodySchema(config);
  const allowAnyOrigin = config.corsOrigins.includes("*");

  // Navegador não aplica CORS no WebSocket: sem conferir a origem, qualquer site poderia
  // abrir uma conexão em nome do usuário
  app.use("/ws/chat", async (c, next) => {
    const origin = c.req.header("origin");
    if (!allowAnyOrigin && (!origin || !config.corsOrigins.includes(origin))) {
      return c.text("Origem não permitida.", 403);
    }
    await next();
  });

  app.get(
    "/ws/chat",
    upgradeWebSocket(() => {
      // Pedido em andamento nesta conexão (um por vez)
      let current: { requestId: string; controller: AbortController } | undefined;

      const send = (ws: WSContext, event: ServerEvent) => {
        if (ws.readyState === 1) ws.send(JSON.stringify(event));
      };

      async function answer(ws: WSContext, requestId: string, messages: IncomingMessage[]) {
        const controller = new AbortController();
        current = { requestId, controller };
        let failed = false;
        try {
          const reader = createStream(messages, controller.signal).getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const event = toServerEvent(value, requestId);
            if (!event) continue;
            send(ws, event);
            if (event.type === "ERROR") {
              failed = true;
              await reader.cancel().catch(() => {});
              break;
            }
          }
        } catch (error) {
          console.error("[ws] falha inesperada no fluxo do chat:", error);
          failed = true;
          send(ws, { type: "ERROR", requestId, code: "INTERNAL_ERROR", message: STREAM_ERROR_MESSAGES.INTERNAL_ERROR });
        } finally {
          if (!failed && !controller.signal.aborted) send(ws, { type: "MESSAGE_COMPLETE", requestId });
          if (current?.requestId === requestId) current = undefined;
        }
      }

      return {
        onMessage(event, ws) {
          let message: ClientMessage;
          try {
            message = JSON.parse(String(event.data)) as ClientMessage;
          } catch {
            send(ws, { type: "ERROR", requestId: "", code: "INVALID_REQUEST", message: SOCKET_ERROR_MESSAGES.INVALID_REQUEST });
            return;
          }

          const requestId =
            typeof message?.requestId === "string" && message.requestId.length <= 100
              ? message.requestId
              : randomUUID();

          if (message?.type === "CANCEL") {
            if (current?.requestId === requestId) {
              console.log("[ws] cliente cancelou a resposta; geração interrompida.");
              current.controller.abort();
            }
            return;
          }

          if (message?.type !== "USER_MESSAGE") {
            send(ws, { type: "ERROR", requestId, code: "INVALID_REQUEST", message: SOCKET_ERROR_MESSAGES.INVALID_REQUEST });
            return;
          }

          if (current) {
            send(ws, { type: "ERROR", requestId, code: "BUSY", message: SOCKET_ERROR_MESSAGES.BUSY });
            return;
          }

          const parsed = bodySchema.safeParse(message);
          if (!parsed.success) {
            const field = parsed.error.issues[0]?.path.join(".") || "corpo";
            console.warn(`[ws] mensagem inválida (campo: ${field})`);
            send(ws, { type: "ERROR", requestId, code: "INVALID_REQUEST", message: SOCKET_ERROR_MESSAGES.INVALID_REQUEST });
            return;
          }

          void answer(ws, requestId, parsed.data.messages as IncomingMessage[]);
        },
        // Conexão caiu (aba fechada, rede): para a geração para não gastar o modelo à toa
        onClose() {
          current?.controller.abort();
          current = undefined;
        },
      };
    }),
  );

  return { injectWebSocket };
}
