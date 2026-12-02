import { describe, expect, it } from "vitest";
import type { Embedder } from "./ingestion/embed.js";
import { createRetriever } from "./retrieval/retrieve.js";
import { createMemoryStore } from "./testing/memory-store.js";

// Outra implementação do contrato (em memória) garante que a recuperação não depende do
// PostgreSQL
describe("KnowledgeStore", () => {
  it("permite trocar a base vetorial sem mudar a recuperação", async () => {
    const store = createMemoryStore();
    await store.saveSource(
      "https://www.iesb.br/biblioteca/",
      [
        {
          id: "1",
          metadata: {
            text: "A biblioteca abre às 7h.",
            sourceId: "https://www.iesb.br/biblioteca/",
            origin: "site",
            type: "html",
            title: "Biblioteca",
            chunkIndex: 0,
            totalChunks: 1,
            collectedAt: "2026-11-07T00:00:00.000Z",
            contentHash: "x",
          },
        },
      ],
      [[1, 0]],
    );

    const embed: Embedder = async () => [[1, 0]];
    const retrieve = createRetriever({ embed, store, topK: 4, minScore: 0.69, queryMaxChars: 200 });

    const result = await retrieve("que horas abre a biblioteca?");

    expect(result.found).toBe(true);
    expect(result.chunks[0]?.text).toBe("A biblioteca abre às 7h.");
    expect(result.sources[0]?.url).toBe("https://www.iesb.br/biblioteca/");
  });
});
