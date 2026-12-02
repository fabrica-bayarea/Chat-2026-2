import { describe, expect, it } from "vitest";
import { loadRagConfig } from "./rag.config.js";

const DATABASE_URL = "postgres://chat:senha@localhost:5433/chat_historico";
const env = (extra: Record<string, string> = {}) => ({ RAG_DATABASE_URL: DATABASE_URL, ...extra });

describe("loadRagConfig", () => {
  it("usa os valores padrão quando só a conexão é definida", () => {
    expect(loadRagConfig(env())).toEqual({
      ollamaBaseUrl: "http://localhost:11434/api",
      embeddingModel: "nomic-embed-text",
      databaseUrl: DATABASE_URL,
      databaseSchema: "rag",
      indexName: "base_institucional",
      documentsDir: "./data/documentos",
      chunkSize: 1000,
      chunkOverlap: 150,
      fetchTimeoutMs: 15_000,
      queryMaxChars: 1000,
      topK: 5,
      minScore: 0.69,
      expandSourceChunks: 3,
      lexicalWeight: 0.15,
    });
  });

  it("exige a conexão com o PostgreSQL", () => {
    expect(() => loadRagConfig({})).toThrow(/RAG_DATABASE_URL é obrigatória/);
  });

  it("rejeita conexão que não seja PostgreSQL", () => {
    expect(() => loadRagConfig({ RAG_DATABASE_URL: "file:./data/rag.db" })).toThrow(
      /RAG_DATABASE_URL: use uma URL postgres/,
    );
  });

  it("não mostra a senha da conexão na mensagem de erro", () => {
    expect(() => loadRagConfig(env({ RAG_CHUNK_SIZE: "abc" }))).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("senha") }),
    );
  });

  it.each(["public", "pg_catalog"])("não aceita o schema %s, que é do banco", (schema) => {
    expect(() => loadRagConfig(env({ RAG_DATABASE_SCHEMA: schema }))).toThrow(
      /RAG_DATABASE_SCHEMA: use um schema próprio do RAG/,
    );
  });

  it("rejeita schema com caracteres que iriam direto para o SQL", () => {
    expect(() => loadRagConfig(env({ RAG_DATABASE_SCHEMA: 'rag"; drop table x; --' }))).toThrow(
      /RAG_DATABASE_SCHEMA/,
    );
  });

  it("trata variável vazia como ausente", () => {
    expect(loadRagConfig(env({ RAG_CHUNK_SIZE: "" })).chunkSize).toBe(1000);
  });

  it("rejeita sobreposição maior ou igual ao tamanho do chunk", () => {
    expect(() => loadRagConfig(env({ RAG_CHUNK_SIZE: "100", RAG_CHUNK_OVERLAP: "100" }))).toThrow(
      /RAG_CHUNK_OVERLAP: deve ser menor que RAG_CHUNK_SIZE/,
    );
  });

  it("rejeita nome de índice inválido", () => {
    expect(() => loadRagConfig(env({ RAG_INDEX_NAME: "base-institucional" }))).toThrow(
      /RAG_INDEX_NAME/,
    );
  });
});
