import { loadLlmConfig, ollamaProviderOptions } from "./config/llm.config.js";
import { mastra } from "./mastra.config.js";
import { AGENT_MAX_STEPS } from "./agent.js";
import { appendExchange, getHistory, type ConversationMessage } from "./context/conversation-store.js";

export class AgentError extends Error {
  constructor(
    message: string,
    readonly kind: "unavailable" | "model_not_found" | "timeout" | "empty" | "unknown",
  ) {
    super(message);
    this.name = "AgentError";
  }
}

export function describeError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let i = 0; i < 4 && current; i++) {
    if (current instanceof Error) {
      parts.push(current.name, current.message);
      const { code, cause } = current as { code?: string; cause?: unknown };
      if (code) parts.push(code);
      current = cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(" | ").toLowerCase();
}

function toAgentError(error: unknown, baseUrl: string, model: string): AgentError {
  if (error instanceof AgentError) return error;
  const text = describeError(error);

  if (text.includes("timeout") || text.includes("abort")) {
    return new AgentError("O modelo demorou demais para responder.", "timeout");
  }
  if (text.includes("econnrefused") || text.includes("fetch failed") || text.includes("cannot connect")) {
    return new AgentError(
      `Não foi possível conectar ao Ollama em ${baseUrl}. Ele está rodando? (tente \`ollama serve\`)`,
      "unavailable",
    );
  }
  if (text.includes("not found") || text.includes("404")) {
    return new AgentError(
      `O modelo "${model}" não foi encontrado no Ollama. Baixe com \`ollama pull ${model}\`.`,
      "model_not_found",
    );
  }
  return new AgentError("Erro inesperado ao gerar a resposta do modelo.", "unknown");
}

export async function askAgent(message: string, sessionId: string): Promise<string> {
  if (!sessionId?.trim()) {
    throw new AgentError("sessionId é obrigatório.", "unknown");
  }

  const llm = loadLlmConfig();
  const { baseUrl, model, temperature, maxTokens, timeoutMs } = llm;
  const agent = mastra.getAgent("collegeAgent");

  const history = getHistory(sessionId);
  const messages: ConversationMessage[] = [...history, { role: "user", content: message }];
  const agentMessages = messages.map((msg, index) => ({
    ...msg,
    id: `${sessionId}-${index}`,
    createdAt: new Date(Date.now() - (messages.length - index) * 1000).toISOString(),
    type: "text",
  })) as any;

  try {
    const result = await agent.generate(agentMessages, {
      modelSettings: { temperature, maxOutputTokens: maxTokens },
      providerOptions: ollamaProviderOptions(llm),
      maxSteps: AGENT_MAX_STEPS,
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    const text = result.text?.trim();
    if (!text) throw new AgentError("O modelo devolveu uma resposta vazia.", "empty");

    appendExchange(sessionId, message, text);
    return text;
  } catch (error) {
    throw toAgentError(error, baseUrl, model);
  }
}

