import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { criarApiFalsa } from "../../../mcp-server/test/api-falsa.js";

// Teste de integração da ferramenta MCP no chat: agente Mastra de verdade, apps/mcp-server de
// verdade (processo filho, stdio), API Mock falsa e um Ollama falso que pede a ferramenta.
// Confere o caminho inteiro: modelo pede a ferramenta → MCP consulta a API → resultado volta
// para o modelo → resposta e eventos chegam na tela.

type OllamaMessage = { role: string; content: string; tool_calls?: unknown[] };
type OllamaChatBody = {
  model: string;
  messages: OllamaMessage[];
  tools?: Array<{ function: { name: string; parameters: { required?: string[] } } }>;
};

const chatRequests: OllamaChatBody[] = [];
// Matrícula que o modelo falso pede na ferramenta
let requestedEnrollment = "12345";

const fakeOllama = http.createServer((request, response) => {
  let raw = "";
  request.on("data", (data) => (raw += data));
  request.on("end", () => {
    const body = JSON.parse(raw || "{}");

    if (request.url === "/api/embed") {
      const inputs: string[] = Array.isArray(body.input) ? body.input : [body.input];
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ model: body.model, embeddings: inputs.map(() => [0, 1, 0]) }));
      return;
    }

    if (request.url === "/api/chat") {
      chatRequests.push(body);
      const line = (message: OllamaMessage, done: boolean) =>
        JSON.stringify({
          model: body.model,
          created_at: "2026-12-02T00:00:00.000Z",
          message,
          done,
          ...(done ? { done_reason: "stop", prompt_eval_count: 1, eval_count: 2 } : {}),
        });

      // 1ª chamada (sem resultado de ferramenta): o modelo pede consultar_matricula.
      // 2ª chamada (com o resultado): o modelo responde em texto.
      // Sem a ferramenta oferecida, o modelo só pode responder em texto
      const hasToolResult = body.messages.some((message: OllamaMessage) => message.role === "tool");
      const toolOffered = (body.tools ?? []).some(
        (tool: { function: { name: string } }) => tool.function.name === "consultar_matricula",
      );
      const lines = hasToolResult || !toolOffered
        ? [
            line({ role: "assistant", content: "A matrícula está " }, false),
            line({ role: "assistant", content: "ativa." }, false),
          ]
        : [
            line(
              {
                role: "assistant",
                content: "",
                tool_calls: [
                  { function: { name: "consultar_matricula", arguments: { matricula: requestedEnrollment } } },
                ],
              },
              false,
            ),
          ];
      response.writeHead(200, { "Content-Type": "application/x-ndjson" });
      response.end([...lines, line({ role: "assistant", content: "" }, true)].join("\n") + "\n");
      return;
    }

    response.writeHead(404).end();
  });
});

const { server: fakeApi, requisicoes: apiRequests } = criarApiFalsa();

type StreamEvent = { type: string; [key: string]: unknown };

async function readEvents(response: Response): Promise<StreamEvent[]> {
  const body = await response.text();
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice("data: ".length)) as StreamEvent);
}

function userMessage(text: string) {
  return { id: `u-${Math.random()}`, role: "user" as const, parts: [{ type: "text", text }] };
}

function textOf(events: StreamEvent[]): string {
  return events
    .filter((event) => event.type === "text-delta")
    .map((event) => event.delta)
    .join("");
}

let createChatResponse: typeof import("./chat.stream.js").createChatResponse;
let closeMcpClient: typeof import("../mcp/client.js").closeMcpClient;
let dir: string;
const originalEnv = { ...process.env };

beforeAll(async () => {
  await new Promise<void>((resolve) => fakeOllama.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => fakeApi.listen(0, "127.0.0.1", resolve));
  const ollamaPort = (fakeOllama.address() as AddressInfo).port;
  const apiPort = (fakeApi.address() as AddressInfo).port;
  dir = await mkdtemp(path.join(tmpdir(), "chat-mcp-"));

  process.env.LLM_MODEL = "modelo-teste";
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${ollamaPort}/api`;
  process.env.LLM_TIMEOUT_MS = "15000";
  // Base do RAG vazia: a pergunta é só sobre a matrícula
  process.env.RAG_VECTOR_DB_URL = `file:${path.join(dir, "rag.db")}`;
  process.env.MCP_COMMAND = process.execPath;
  process.env.MCP_ARGS = JSON.stringify(["--import", "tsx", "src/server.ts"]);
  process.env.MCP_CWD = fileURLToPath(new URL("../../../mcp-server", import.meta.url));
  process.env.MCP_ENV = JSON.stringify({
    API_MOCK_URL: `http://127.0.0.1:${apiPort}/matriculas`,
    API_MOCK_TIMEOUT_MS: "2000",
  });
  process.env.MCP_TIMEOUT_MS = "10000";

  // Import depois do env: o agente lê LLM_MODEL e OLLAMA_BASE_URL ao ser criado
  ({ createChatResponse } = await import("./chat.stream.js"));
  ({ closeMcpClient } = await import("../mcp/client.js"));
});

afterAll(async () => {
  await closeMcpClient();
  process.env = originalEnv;
  fakeOllama.closeAllConnections();
  fakeApi.closeAllConnections();
  await new Promise<void>((resolve) => fakeOllama.close(() => resolve()));
  await new Promise<void>((resolve) => fakeApi.close(() => resolve()));
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

beforeEach(() => {
  chatRequests.length = 0;
  requestedEnrollment = "12345";
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("chat com ferramenta MCP", () => {
  it("o modelo recebe a ferramenta consultar_matricula com o schema do MCP", async () => {
    await readEvents(createChatResponse([userMessage("Minha matrícula é 12345, qual minha situação?")], AbortSignal.timeout(20000)));

    const tool = chatRequests[0]?.tools?.find((item) => item.function.name === "consultar_matricula");
    expect(tool, "a ferramenta não foi oferecida ao modelo").toBeDefined();
    expect(tool!.function.parameters.required).toEqual(["matricula"]);
  }, 30_000);

  it("executa a ferramenta com a matrícula, devolve o resultado ao modelo e responde", async () => {
    const response = createChatResponse(
      [userMessage("Minha matrícula é 12345, qual minha situação?")],
      AbortSignal.timeout(20000),
    );
    const events = await readEvents(response);

    // A API Mock recebeu exatamente a matrícula pedida
    expect(apiRequests.at(-1)).toBe("/matriculas/12345");

    // O resultado da ferramenta voltou para o modelo na 2ª chamada
    expect(chatRequests).toHaveLength(2);
    const toolMessage = chatRequests[1]!.messages.find((message) => message.role === "tool");
    expect(toolMessage?.content).toContain("Maria Silva");

    // Status da ferramenta, resposta em texto e fim da mensagem
    const statuses = events
      .filter((event) => event.type === "data-status")
      .map((event) => (event.data as { message: string }).message);
    expect(statuses).toEqual(["Pensando…", "Consultando sistema de matrículas…", "Escrevendo a resposta…"]);
    expect(textOf(events)).toBe("A matrícula está ativa.");
    expect(events.at(-1)?.type).toBe("finish");

    // Os dados crus da ferramenta não vão para a tela (nem para o histórico)
    expect(events.some((event) => event.type.startsWith("tool-"))).toBe(false);
    expect(JSON.stringify(events)).not.toContain("Maria Silva");
  }, 30_000);

  it("matrícula inexistente: o modelo recebe 'nao_encontrada' e não um dado inventado", async () => {
    requestedEnrollment = "00000";

    await readEvents(createChatResponse([userMessage("Matrícula 00000, qual meu curso?")], AbortSignal.timeout(20000)));

    expect(apiRequests.at(-1)).toBe("/matriculas/00000");
    const toolMessage = chatRequests[1]!.messages.find((message) => message.role === "tool");
    expect(toolMessage?.content).toContain("nao_encontrada");
  }, 30_000);

  it("sem número de matrícula: a ferramenta não é oferecida e o agente é avisado para pedir o número", async () => {
    const before = apiRequests.length;

    const events = await readEvents(
      createChatResponse([userMessage("Qual a situação da minha matrícula?")], AbortSignal.timeout(20000)),
    );

    expect(chatRequests).toHaveLength(1);
    const offered = (chatRequests[0]!.tools ?? []).map((tool) => tool.function.name);
    expect(offered).not.toContain("consultar_matricula");
    const system = chatRequests[0]!.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    expect(system).toContain("ainda não informou nenhum número de matrícula");
    expect(apiRequests.length).toBe(before);
    expect(events.some((event) => event.type === "data-status" && (event.data as { state: string }).state === "tool")).toBe(false);
  }, 30_000);

  it("matrícula que o usuário informou em mensagem anterior continua valendo", async () => {
    await readEvents(
      createChatResponse(
        [
          userMessage("Qual a situação da minha matrícula?"),
          { id: "a1", role: "assistant" as const, parts: [{ type: "text", text: "Qual o número da sua matrícula?" }] },
          userMessage("É 12345"),
        ],
        AbortSignal.timeout(20000),
      ),
    );

    expect(apiRequests.at(-1)).toBe("/matriculas/12345");
  }, 30_000);

  it("número inventado pelo modelo é recusado antes de chegar na API", async () => {
    requestedEnrollment = "77777";
    const before = apiRequests.length;

    await readEvents(createChatResponse([userMessage("Minha matrícula é 12345, qual meu curso?")], AbortSignal.timeout(20000)));

    expect(apiRequests.length).toBe(before);
    const toolMessage = chatRequests[1]!.messages.find((message) => message.role === "tool");
    expect(toolMessage?.content).toContain("O usuário não informou essa matrícula");
  }, 30_000);

  it("API Mock com erro: o modelo recebe o aviso de falha e o chat não quebra", async () => {
    requestedEnrollment = "50000";

    const events = await readEvents(
      createChatResponse([userMessage("Matrícula 50000, qual minha situação?")], AbortSignal.timeout(20000)),
    );

    const toolMessage = chatRequests[1]!.messages.find((message) => message.role === "tool");
    expect(toolMessage?.content).toContain("Não foi possível consultar a API de matrículas");
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.at(-1)?.type).toBe("finish");
  }, 30_000);
});
