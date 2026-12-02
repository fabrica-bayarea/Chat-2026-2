import { randomUUID } from "node:crypto";
import { toAISdkStream } from "@mastra/ai-sdk";
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { loadContextConfig } from "../config/context.config.js";
import { loadLlmConfig, ollamaProviderOptions } from "../config/llm.config.js";
import { buildContextWindow, type IncomingMessage } from "../context/context-window.js";
import { AGENT_MAX_STEPS } from "../agent.js";
import { mastra } from "../mastra.config.js";
import { RequestContext } from "@mastra/core/request-context";
import {
  ENROLLMENT_TOOL,
  INFORMED_ENROLLMENTS_KEY,
  enrollmentSystemNote,
  findEnrollmentNumbers,
  isEnrollmentReply,
} from "../mcp/enrollment.js";
import { contactKeys } from "../rag/contacts.js";
import { findKnowledgeForQuestion } from "../rag/knowledge-context.js";
import type { Citation } from "../rag/retrieval/citation.js";
import { createContactGuard } from "./contact-guard.js";
import { classifyStreamError, STREAM_ERROR_MESSAGES } from "./error.js";
import { getSearchQuestion } from "./search-question.js";
import { buildSiteLinks, stripSiteLinks } from "./site-links.js";

// Texto de todas as mensagens do usuário: contato que ele mesmo escreveu pode voltar na resposta
function userTexts(messages: IncomingMessage[]): string {
  return messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.parts)
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

// Texto da última mensagem do usuário (a pergunta atual)
function lastUserText(messages: IncomingMessage[]): string {
  const last = messages.filter((message) => message.role === "user").at(-1);
  return userTexts(last ? [last] : []);
}

const DOCUMENT_MEDIA_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
};

// Fonte do RAG no formato de parte de mensagem do AI SDK, para a interface mostrar
function citationToStreamPart(citation: Citation, index: number): UIMessageChunk {
  const sourceId = `rag-${index + 1}`;

  if (citation.url) {
    return { type: "source-url", sourceId, url: citation.url, title: citation.label };
  }

  const document = citation.document ?? "";
  const extension = document.split(".").pop()?.toLowerCase() ?? "";
  return {
    type: "source-document",
    sourceId,
    mediaType: DOCUMENT_MEDIA_TYPES[extension] ?? "application/octet-stream",
    title: citation.label,
    filename: document,
  };
}

// STATUS_UPDATE: texto mostrado na interface enquanto a resposta não fica pronta
export const STATUS_MESSAGES = {
  thinking: "Pensando…",
  tool: "Consultando sistema…",
  generating: "Escrevendo a resposta…",
} as const;

export type ChatStatusState = keyof typeof STATUS_MESSAGES;

// Texto do status de cada ferramenta MCP (as que não estão aqui usam STATUS_MESSAGES.tool)
const TOOL_STATUS_MESSAGES: Record<string, string> = {
  consultar_matricula: "Consultando sistema de matrículas…",
};

function statusChunk(state: ChatStatusState, message: string = STATUS_MESSAGES[state]): UIMessageChunk {
  return { type: "data-status", data: { state, message }, transient: true };
}

// Resposta HTTP (SSE) do POST /api/chat
export function createChatResponse(
  messages: IncomingMessage[],
  clientSignal: AbortSignal,
): Response {
  return createUIMessageStreamResponse({ stream: createChatStream(messages, clientSignal) });
}

// Fluxo de uma resposta: RAG → agente (com as ferramentas MCP) → filtros → eventos.
// Usado pelo POST /api/chat (SSE) e pelo WebSocket (/ws/chat).
export function createChatStream(
  messages: IncomingMessage[],
  clientSignal: AbortSignal,
): ReadableStream<UIMessageChunk> {
  const llm = loadLlmConfig();
  const agent = mastra.getAgent("collegeAgent");

  // Timeout de geração (LLM_TIMEOUT_MS)
  const timeoutSignal = AbortSignal.timeout(llm.timeoutMs);

  // A geração é interrompida se o cliente cancelar (botão "parar", aba fechada) ou se o tempo estourar
  const abortSignal = AbortSignal.any([clientSignal, timeoutSignal]);

  let finished = false;
  clientSignal.addEventListener(
    "abort",
    () => {
      if (!finished) console.log("[chat] cliente cancelou a requisição; geração interrompida.");
    },
    { once: true },
  );

  // O useChat sempre envia id, mas o schema o aceita como opcional; garantimos um aqui
  const uiMessages = messages.map((message) => ({
    ...message,
    id: message.id ?? randomUUID(),
  })) as UIMessage[];

  // Para o modelo vai só a janela de contexto (últimas mensagens, só texto, até o limite
  // de caracteres), não a conversa inteira
  const contextMessages = buildContextWindow(
    stripSiteLinks(uiMessages as IncomingMessage[]),
    loadContextConfig(),
  );

  // Detalhe técnico e código só no log; o usuário recebe o texto em pt-BR
  const reportError = (error: unknown): string => {
    // Cliente já foi embora: o cancelamento costuma gerar um erro, mas ninguém está ouvindo
    if (clientSignal.aborted) return STREAM_ERROR_MESSAGES.INTERNAL_ERROR;

    const code = classifyStreamError(error, timeoutSignal);
    console.error(`[chat] ${code}:`, error);
    return STREAM_ERROR_MESSAGES[code];
  };

  const stream = createUIMessageStream({
    originalMessages: uiMessages,
    execute: async ({ writer }) => {
      try {
        // STATUS_UPDATE: logo que o processamento começa
        writer.write(statusChunk("thinking"));

        // RAG: busca trechos da base institucional para a pergunta do usuário (com a anterior,
        // se for uma continuação curta). O resultado vai para o agente como mensagem de
        // sistema (com os trechos ou com o aviso de que nada foi encontrado). Falha na base
        // não impede a resposta. Mensagem que é só o número da matrícula não busca nada.
        const searchQuestion = isEnrollmentReply(lastUserText(messages)) ? "" : getSearchQuestion(messages);
        const knowledge = await findKnowledgeForQuestion(searchQuestion, abortSignal);
        if (clientSignal.aborted) return;

        // Consulta de matrícula: só com número que o usuário escreveu na conversa. Sem número,
        // a ferramenta não é oferecida ao modelo e ele é avisado para pedir a matrícula.
        const enrollments = findEnrollmentNumbers(userTexts(messages));
        const requestContext = new RequestContext();
        requestContext.set(INFORMED_ENROLLMENTS_KEY, enrollments);
        const toolNames = Object.keys(await agent.listTools({ requestContext }));
        const activeTools =
          enrollments.length > 0 ? toolNames : toolNames.filter((name) => name !== ENROLLMENT_TOOL);
        if (clientSignal.aborted) return;

        const agentStream = await agent.stream(contextMessages as UIMessage[], {
          modelSettings: { temperature: llm.temperature, maxOutputTokens: llm.maxTokens },
          providerOptions: ollamaProviderOptions(llm),
          // Ferramentas MCP: chamar a ferramenta e depois responder com o resultado
          maxSteps: AGENT_MAX_STEPS,
          activeTools,
          requestContext,
          abortSignal,
          system: `${knowledge.systemMessage}\n\n${enrollmentSystemNote(enrollments)}`,
        });

        let generating = false;
        let failed = false;
        // Ferramentas chamadas nesta resposta (para o status e para não pôr links do site)
        const toolCalls = new Set<string>();

        // Contatos na resposta só se estiverem nos trechos enviados ou no que o usuário escreveu
        const contactGuard = createContactGuard(
          new Set([...knowledge.allowedContacts, ...contactKeys(userTexts(messages))]),
          knowledge.topics,
        );

        // Resposta como foi para a tela, para decidir os links do fim
        let answer = "";

        for await (const part of toAISdkStream(agentStream, { from: "agent", version: "v7" })) {
          if (clientSignal.aborted) break; // ninguém está ouvindo: para de processar

          // Erros reportados dentro do stream
          if (part.type === "error") {
            failed = true;
            writer.write({ type: "error", errorText: reportError(part.errorText) });
            continue;
          }

          // Ferramenta MCP: vira só STATUS_UPDATE. Os dados dela não vão para a tela nem para o
          // histórico; o agente usa o resultado para escrever a resposta.
          if (part.type.startsWith("tool-")) {
            if (part.type === "tool-input-start" && !toolCalls.has(part.toolCallId)) {
              toolCalls.add(part.toolCallId);
              console.info(`[chat] ferramenta ${part.toolName} chamada`);
              writer.write(statusChunk("tool", TOOL_STATUS_MESSAGES[part.toolName]));
              generating = false; // a resposta com o resultado ganha um novo "escrevendo"
            }
            continue;
          }

          // STATUS_UPDATE: no primeiro token
          if (part.type === "text-delta" && !generating) {
            generating = true;
            writer.write(statusChunk("generating"));
          }

          // O texto passa pelo filtro de contatos antes de ir para a tela
          if (part.type === "text-delta") {
            const safe = contactGuard.push(part.id, part.delta);
            answer += safe;
            if (safe) writer.write({ type: "text-delta", id: part.id, delta: safe });
            continue;
          }
          if (part.type === "text-end") {
            const rest = contactGuard.flush(part.id);
            answer += rest;
            if (rest) writer.write({ type: "text-delta", id: part.id, delta: rest });

            // Resposta com dados da matrícula não ganha links do site
            const links = toolCalls.size === 0 ? buildSiteLinks({ answer, sources: knowledge.sources }) : "";
            if (links) writer.write({ type: "text-delta", id: part.id, delta: links });
          }

          // TEXT_CHUNK (text-delta), start, text-start, text-end, finish...
          // O adaptador v7 usa o mesmo protocolo, mas declara JSON de metadata como readonly.
          // O writer apenas encaminha o evento; não modifica esses objetos.
          writer.write(part as UIMessageChunk);

          // Fontes do RAG logo depois do início da mensagem do assistente
          if (part.type === "start") {
            knowledge.sources.forEach((citation, index) => {
              writer.write(citationToStreamPart(citation, index));
            });
          }
        }

        // Stream encerrado sem text-end (timeout, erro): o texto segurado ainda vai para a tela
        for (const [id, rest] of contactGuard.flushAll()) {
          writer.write({ type: "text-delta", id, delta: rest });
        }
        if (contactGuard.redacted > 0) {
          console.warn(`[rag] ${contactGuard.redacted} contato(s) fora da base retirado(s) da resposta.`);
        }

        // Estourar o timeout pode encerrar o stream sem erro algum; nesse caso avisamos aqui
        if (!failed && timeoutSignal.aborted && !clientSignal.aborted) {
          writer.write({ type: "error", errorText: reportError(timeoutSignal.reason) });
        }
      } finally {
        finished = true;
      }
    },
    // Erros lançados (em vez de reportados no stream)
    onError: reportError,
  });

  return stream;
}