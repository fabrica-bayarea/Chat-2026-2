import type { RequestContext } from "@mastra/core/request-context";

// Orquestração da consulta de matrícula: o modelo decide QUANDO consultar, mas o orquestrador
// garante as regras que um modelo pequeno costuma quebrar:
// - sem número de matrícula na conversa, a ferramenta nem é oferecida (o agente pede o número);
// - a ferramenta só aceita uma matrícula que o usuário escreveu (nada de número inventado).

export const ENROLLMENT_TOOL = "consultar_matricula";

// Chave do RequestContext com os números que o usuário escreveu na conversa
export const INFORMED_ENROLLMENTS_KEY = "matriculasInformadas";

// Números com 4 a 15 dígitos no texto do usuário: candidatos a matrícula
export function findEnrollmentNumbers(text: string): string[] {
  return [...new Set(text.match(/\b\d{4,15}\b/g) ?? [])];
}

// A mensagem é só o número da matrícula ("12345", "É 12345", "minha matrícula é 12345")?
// Normalmente é a resposta ao "qual o número da sua matrícula?". Ela não tem pergunta
// institucional, então não vale buscar no RAG: os trechos que viriam (pela pergunta anterior)
// só confundem o modelo, que mistura com os dados da matrícula.
const ENROLLMENT_REPLY_MAX_WORDS = 6;

export function isEnrollmentReply(text: string): boolean {
  if (findEnrollmentNumbers(text).length === 0 || text.includes("?")) return false;
  return text.trim().split(/\s+/).length <= ENROLLMENT_REPLY_MAX_WORDS;
}

// Aviso para o agente sobre a consulta de matrícula nesta resposta
export function enrollmentSystemNote(enrollments: string[]): string {
  if (enrollments.length === 0) {
    return [
      "CONSULTA DE MATRÍCULA",
      "O usuário ainda não informou nenhum número de matrícula nesta conversa, então a ferramenta consultar_matricula não está disponível agora.",
      "Se ele pedir dados de um aluno (situação da matrícula, curso, semestre, CR), peça o número da matrícula. Não diga que consultou nada.",
    ].join("\n");
  }
  return [
    "CONSULTA DE MATRÍCULA",
    `Números de matrícula informados pelo usuário: ${enrollments.join(", ")}.`,
    "Use a ferramenta consultar_matricula só se o usuário pedir dados de um aluno, e só com um desses números.",
    "Ao responder com o resultado da ferramenta, use só os campos que ela devolveu. Não misture com os trechos da base institucional nem tire conclusões sobre o aluno (formatura, colação, ENADE, notas) que não estejam no resultado.",
  ].join("\n");
}

// Confere a entrada da ferramenta antes de chamar o MCP. Devolve o motivo da recusa (que vai
// para o modelo como erro da ferramenta) ou undefined se pode chamar.
export function checkToolInput(
  toolName: string,
  input: unknown,
  requestContext: RequestContext | undefined,
): string | undefined {
  if (toolName !== ENROLLMENT_TOOL) return undefined;
  const informed = requestContext?.get(INFORMED_ENROLLMENTS_KEY) as string[] | undefined;
  // Fora do chat (scripts, testes do cliente) não há conversa para conferir
  if (!informed) return undefined;

  const matricula = (input as { matricula?: unknown } | undefined)?.matricula;
  if (typeof matricula === "string" && informed.includes(matricula.trim())) return undefined;
  return "O usuário não informou essa matrícula. Não consulte números que o usuário não escreveu: peça o número da matrícula ao usuário.";
}
