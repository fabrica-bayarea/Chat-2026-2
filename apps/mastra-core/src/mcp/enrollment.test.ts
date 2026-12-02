import { RequestContext } from "@mastra/core/request-context";
import { describe, expect, it } from "vitest";
import { checkToolInput, findEnrollmentNumbers, INFORMED_ENROLLMENTS_KEY, isEnrollmentReply } from "./enrollment.js";

describe("findEnrollmentNumbers", () => {
  it("acha números de 4 a 15 dígitos, sem repetir", () => {
    expect(findEnrollmentNumbers("Minha matrícula é 12345, não 2023001. Repito: 12345")).toEqual(["12345", "2023001"]);
  });

  it("ignora números curtos (semestre, ano curto, nota)", () => {
    expect(findEnrollmentNumbers("Estou no 4º semestre, CR 8.5, turma 12")).toEqual([]);
  });
});

describe("checkToolInput", () => {
  const context = (informed: string[]) => {
    const requestContext = new RequestContext();
    requestContext.set(INFORMED_ENROLLMENTS_KEY, informed);
    return requestContext;
  };

  it("aceita matrícula que o usuário escreveu", () => {
    expect(checkToolInput("consultar_matricula", { matricula: " 12345 " }, context(["12345"]))).toBeUndefined();
  });

  it("recusa matrícula que o usuário não escreveu", () => {
    expect(checkToolInput("consultar_matricula", { matricula: "99999" }, context(["12345"]))).toMatch(/não informou/);
    expect(checkToolInput("consultar_matricula", {}, context(["12345"]))).toMatch(/não informou/);
  });

  it("não mexe em outras ferramentas nem em chamadas fora do chat", () => {
    expect(checkToolInput("outra_ferramenta", { x: 1 }, context([]))).toBeUndefined();
    expect(checkToolInput("consultar_matricula", { matricula: "99999" }, undefined)).toBeUndefined();
  });
});

describe("isEnrollmentReply", () => {
  it("mensagem que é só a matrícula", () => {
    expect(isEnrollmentReply("2023001")).toBe(true);
    expect(isEnrollmentReply("É 12345")).toBe(true);
    expect(isEnrollmentReply("minha matrícula é 12345")).toBe(true);
  });

  it("pergunta com a matrícula ou sem número não é só a matrícula", () => {
    expect(isEnrollmentReply("Minha matrícula é 12345, qual meu curso?")).toBe(false);
    expect(isEnrollmentReply("Qual a situação da minha matrícula?")).toBe(false);
    expect(isEnrollmentReply("ok")).toBe(false);
  });
});
