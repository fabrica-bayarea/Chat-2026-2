import type { KnowledgeStore, StoredMatch } from "../knowledge-store.js";

// Base vetorial só em memória, com busca exata por similaridade de cosseno, para os testes
// não dependerem de um PostgreSQL rodando
export function createMemoryStore(): KnowledgeStore {
  let items: { vector: number[]; match: Omit<StoredMatch, "score"> }[] = [];

  const cosine = (a: number[], b: number[]) => {
    const dot = a.reduce((sum, value, i) => sum + value * b[i]!, 0);
    const norm = (v: number[]) => Math.sqrt(v.reduce((sum, value) => sum + value * value, 0));
    return dot / (norm(a) * norm(b));
  };

  const rank = (vector: number[], selected: typeof items, topK: number) =>
    selected
      .map((item) => ({ ...item.match, score: cosine(vector, item.vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

  return {
    async reset() {
      items = [];
    },
    async saveSource(sourceId, chunks, vectors) {
      if (chunks.length !== vectors.length) {
        throw new Error(`Quantidade de chunks e embeddings diferente para ${sourceId}`);
      }
      chunks.forEach((chunk, i) => {
        items.push({ vector: vectors[i]!, match: { id: chunk.id, metadata: chunk.metadata } });
      });
    },
    async search(vector, topK) {
      return rank(vector, items, topK);
    },
    async searchInSource(vector, sourceId, topK) {
      return rank(
        vector,
        items.filter((item) => item.match.metadata.sourceId === sourceId),
        topK,
      );
    },
  };
}
