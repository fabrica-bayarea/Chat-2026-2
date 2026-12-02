import { PgVector } from "@mastra/pg";
import type { RagConfig } from "../config/rag.config.js";
import type { KnowledgeStore, StoredMatch } from "./knowledge-store.js";

type PgStoreConfig = Pick<RagConfig, "databaseUrl" | "databaseSchema" | "indexName">;

// Poucas conexões bastam: a ingestão grava uma fonte por vez e o chat faz poucas buscas por
// pergunta. O mesmo banco atende o backend, então o RAG não deve ocupar o pool inteiro
const POOL_MAX_CONNECTIONS = 5;

type QueryResult = { id: string; score: number; metadata?: Record<string, unknown> };

function toStoredMatch(result: QueryResult): StoredMatch {
  return { id: result.id, score: result.score, metadata: result.metadata ?? {} };
}

// Implementação do KnowledgeStore com PostgreSQL + pgvector (@mastra/pg). Tudo fica no schema
// do RAG (RAG_DATABASE_SCHEMA): o PgVector cria o schema, a extensão vector e a tabela do índice
// sozinho, sem tocar nas tabelas do backend
export function createPgKnowledgeStore(config: PgStoreConfig): KnowledgeStore {
  const vector = new PgVector({
    id: "rag-vector",
    connectionString: config.databaseUrl,
    schemaName: config.databaseSchema,
    max: POOL_MAX_CONNECTIONS,
  });
  const { indexName } = config;
  let indexReady = false;

  async function indexExists(): Promise<boolean> {
    return (await vector.listIndexes()).includes(indexName);
  }

  return {
    // A ingestão recria a tabela do índice do zero a cada execução, como antes com a LibSQL
    async reset() {
      await vector.deleteIndex({ indexName });
      indexReady = false;
    },

    async saveSource(sourceId, chunks, vectors) {
      if (chunks.length !== vectors.length) {
        throw new Error(`Quantidade de chunks e embeddings diferente para ${sourceId}`);
      }
      if (chunks.length === 0) return;

      // A dimensão só é conhecida depois do primeiro embedding gerado
      if (!indexReady) {
        await vector.createIndex({
          indexName,
          dimension: vectors[0]!.length,
          metric: "cosine",
          // Busca exata, sem índice aproximado (ivfflat/hnsw): a base tem poucas centenas de
          // trechos e um índice aproximado deixaria trechos relevantes de fora
          indexConfig: { type: "flat" },
        });
        indexReady = true;
      }

      await vector.upsert({
        indexName,
        ids: chunks.map((chunk) => chunk.id),
        vectors,
        metadata: chunks.map((chunk) => chunk.metadata),
      });
    },

    async search(queryVector, topK) {
      // Sem a tabela a ingestão ainda não foi executada: não há o que encontrar
      if (!(await indexExists())) return [];

      const results = await vector.query({ indexName, queryVector, topK });
      return results.map(toStoredMatch);
    },

    async searchInSource(queryVector, sourceId, topK) {
      if (!(await indexExists())) return [];

      const results = await vector.query({ indexName, queryVector, topK, filter: { sourceId } });
      return results.map(toStoredMatch);
    },

    async close() {
      await vector.disconnect();
    },
  };
}
