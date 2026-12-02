import type { PreparedChunk } from "./ingestion/metadata.js";

export type StoredMatch = {
  id: string;
  // Similaridade de cosseno com a consulta (quanto maior, mais parecido)
  score: number;
  metadata: Record<string, unknown>;
};

// Contrato da base vetorial. A ingestão e a recuperação dependem só dele; a implementação
// (PostgreSQL com pgvector, em pg-store.ts) é escolhida nos scripts e no chat
export type KnowledgeStore = {
  // Apaga o conteúdo atual antes de uma nova ingestão completa
  reset(): Promise<void>;
  saveSource(sourceId: string, chunks: PreparedChunk[], vectors: number[][]): Promise<void>;
  // Devolve até topK trechos mais próximos; base vazia devolve lista vazia
  search(vector: number[], topK: number): Promise<StoredMatch[]>;
  // Opcional: até topK trechos de uma única fonte, os mais próximos do vetor primeiro.
  // Usado para trazer a página inteira quando ela é pequena
  searchInSource?(vector: number[], sourceId: string, topK: number): Promise<StoredMatch[]>;
  // Opcional: fecha as conexões. Os scripts chamam no fim para o processo poder terminar
  close?(): Promise<void>;
};
