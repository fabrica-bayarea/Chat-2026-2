import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import type { UIMessageChunk } from "ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "../context/context-window.js";
import { registerChatWebSocket, type ServerEvent } from "./chat.ws.js";
import { STREAM_ERROR_MESSAGES } from "./error.js";

// WebSocket de verdade (servidor Hono + cliente WebSocket do Node) com um fluxo de chat falso:
// testa o protocolo (eventos, erros, cancelamento), não o agente.

// Os imports criam o agente, que exige LLM_MODEL; aqui o modelo nunca é chamado
vi.hoisted(() => {
  process.env.LLM_MODEL ??= "modelo-teste";
});

const ORIGIN = "http://localhost:5173";

// O que o fluxo falso vai devolver e o que ele recebeu
let script: UIMessageChunk[] = [];
let hangForever = false;
const received: Array<{ messages: IncomingMessage[]; signal: AbortSignal }> = [];

function fakeStream(messages: IncomingMessage[], signal: AbortSignal): ReadableStream<UIMessageChunk> {
  received.push({ messages, signal });
  const chunks = [...script];
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      if (hangForever) {
        // Fica "gerando" até o cancelamento
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        controller.close();
        return;
      }
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
}

let server: ServerType;
let url: string;

beforeAll(async () => {
  const app = new Hono();
  const { injectWebSocket } = registerChatWebSocket(
    app,
    { corsOrigins: [ORIGIN], maxBodyBytes: 10_000, maxMessages: 50, maxMessageChars: 4000 },
    fakeStream,
  );
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
  });
  injectWebSocket(server);
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/chat`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  script = [];
  hangForever = false;
  received.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

// Cliente de teste: guarda os eventos recebidos e espera até chegar o que o teste pede
async function connect(origin = ORIGIN) {
  // O WebSocket do Node (undici) aceita headers; o do navegador manda o Origin sozinho
  const ws = new WebSocket(url, { headers: { origin } } as never);
  const events: ServerEvent[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (event) => {
    events.push(JSON.parse(String(event.data)) as ServerEvent);
    waiters.splice(0).forEach((wake) => wake());
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("conexão recusada")), { once: true });
  });

  async function until(check: (events: ServerEvent[]) => boolean) {
    const deadline = Date.now() + 3000;
    while (!check(events)) {
      if (Date.now() > deadline) throw new Error(`tempo esgotado; eventos: ${JSON.stringify(events)}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }
  const send = (message: unknown) => ws.send(JSON.stringify(message));
  return { ws, events, until, send };
}

const question = (requestId: string, text = "Qual o horário da biblioteca?") => ({
  type: "USER_MESSAGE",
  requestId,
  id: "conversa-1",
  messages: [{ id: "u1", role: "user", parts: [{ type: "text", text }] }],
});

describe("WebSocket do chat", () => {
  it("recusa conexão de uma origem que não é o front", async () => {
    await expect(connect("http://site-malicioso.example")).rejects.toThrow("conexão recusada");
  });

  it("responde em streaming: STATUS_UPDATE, TEXT_CHUNK, SOURCE e MESSAGE_COMPLETE, em ordem", async () => {
    script = [
      { type: "data-status", data: { state: "thinking", message: "Pensando…" }, transient: true },
      { type: "start" },
      { type: "source-url", sourceId: "rag-1", url: "https://www.iesb.br/biblioteca/", title: "Biblioteca" },
      { type: "text-start", id: "t1" },
      { type: "data-status", data: { state: "generating", message: "Escrevendo a resposta…" }, transient: true },
      { type: "text-delta", id: "t1", delta: "Abre às " },
      { type: "text-delta", id: "t1", delta: "8h." },
      { type: "text-end", id: "t1" },
      { type: "finish" },
    ];
    const client = await connect();

    client.send(question("r1"));
    await client.until((events) => events.some((event) => event.type === "MESSAGE_COMPLETE"));

    expect(client.events).toEqual([
      { type: "STATUS_UPDATE", requestId: "r1", state: "thinking", message: "Pensando…" },
      { type: "SOURCE", requestId: "r1", source: { sourceType: "url", url: "https://www.iesb.br/biblioteca/", title: "Biblioteca" } },
      { type: "STATUS_UPDATE", requestId: "r1", state: "generating", message: "Escrevendo a resposta…" },
      { type: "TEXT_CHUNK", requestId: "r1", delta: "Abre às " },
      { type: "TEXT_CHUNK", requestId: "r1", delta: "8h." },
      { type: "MESSAGE_COMPLETE", requestId: "r1" },
    ]);
    // A pergunta chegou ao fluxo do chat
    expect(received[0]?.messages[0]?.parts[0]).toEqual({ type: "text", text: "Qual o horário da biblioteca?" });
    client.ws.close();
  });

  it("erro na geração vira ERROR com código e encerra o pedido sem MESSAGE_COMPLETE", async () => {
    script = [
      { type: "start" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Come" },
      { type: "error", errorText: STREAM_ERROR_MESSAGES.TIMEOUT },
      { type: "finish" },
    ];
    const client = await connect();

    client.send(question("r2"));
    await client.until((events) => events.some((event) => event.type === "ERROR"));
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(client.events.at(-1)).toEqual({
      type: "ERROR",
      requestId: "r2",
      code: "TIMEOUT",
      message: STREAM_ERROR_MESSAGES.TIMEOUT,
    });
    expect(client.events.some((event) => event.type === "MESSAGE_COMPLETE")).toBe(false);
    client.ws.close();
  });

  it("mensagem inválida recebe ERROR INVALID_REQUEST e a conexão continua de pé", async () => {
    script = [{ type: "text-delta", id: "t1", delta: "ok" }];
    const client = await connect();

    client.ws.send("isto não é json");
    client.send({ type: "USER_MESSAGE", requestId: "r3", messages: [] });
    await client.until((events) => events.filter((event) => event.type === "ERROR").length === 2);
    expect(client.events.map((event) => event.type === "ERROR" && event.code)).toEqual([
      "INVALID_REQUEST",
      "INVALID_REQUEST",
    ]);
    expect(received).toHaveLength(0);

    // Depois do erro, uma pergunta válida funciona na mesma conexão
    client.send(question("r4"));
    await client.until((events) => events.some((event) => event.type === "MESSAGE_COMPLETE"));
    client.ws.close();
  });

  it("CANCEL interrompe a geração (o sinal do fluxo é abortado) e não manda MESSAGE_COMPLETE", async () => {
    hangForever = true;
    const client = await connect();

    client.send(question("r5"));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    client.send({ type: "CANCEL", requestId: "r5" });

    await vi.waitFor(() => expect(received[0]?.signal.aborted).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(client.events).toEqual([]);
    client.ws.close();
  });

  it("uma pergunta por vez: a segunda durante a primeira recebe ERROR BUSY", async () => {
    hangForever = true;
    const client = await connect();

    client.send(question("r6"));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    client.send(question("r7"));

    await client.until((events) => events.some((event) => event.type === "ERROR"));
    expect(client.events[0]).toMatchObject({ type: "ERROR", requestId: "r7", code: "BUSY" });
    client.ws.close();
  });

  it("conexão fechada no meio da resposta para a geração", async () => {
    hangForever = true;
    const client = await connect();

    client.send(question("r8"));
    await vi.waitFor(() => expect(received).toHaveLength(1));
    client.ws.close();

    await vi.waitFor(() => expect(received[0]?.signal.aborted).toBe(true));
  });
});
