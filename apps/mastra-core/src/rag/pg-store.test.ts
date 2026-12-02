import { randomBytes } from "node:crypto";
import { PgVector } from "@mastra/pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PreparedChunk } from "./ingestion/metadata.js";
import type { KnowledgeStore } from "./knowledge-store.js";
import { createPgKnowledgeStore } from "./pg-store.js";

// Teste de integração com um PostgreSQL de verdade (com pgvector). Só roda com
// RAG_TEST_DATABASE_URL definida, por exemplo apontando para o banco do docker-compose:
//   RAG_TEST_DATABASE_URL=postgres://chat:chat_dev@localhost:5433/chat_historico
// Cada execução usa schemas próprios com nome aleatório e apaga os dois no fim.
const databaseUrl = process.env.RAG_TEST_DATABASE_URL;

function chunk(id: string, sourceId: string): PreparedChunk {
  return {
    id,
    metadata: {
      text: `Texto de ${id}`,
      sourceId,
      origin: "documento",
      type: "pdf",
      title: sourceId,
      chunkIndex: 0,
      totalChunks: 1,
      collectedAt: "2026-11-07T00:00:00.000Z",
      contentHash: id,
    },
  };
}

describe.skipIf(!databaseUrl)("createPgKnowledgeStore (PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const schema = `rag_teste_${suffix}`;
  // Simula as tabelas do backend em outro schema do mesmo banco
  const neighborSchema = `vizinho_teste_${suffix}`;
  const indexName = "base_teste";
  let admin: PgVector;
  let store: KnowledgeStore;

  beforeAll(async () => {
    admin = new PgVector({ id: "rag-teste-admin", connectionString: databaseUrl!, max: 1 });
    // Sem a extensão, o PgVector a instalaria no schema de teste, e o DROP SCHEMA ... CASCADE
    // do fim apagaria junto a coluna de vetores da base de verdade. Ela fica no schema do RAG,
    // onde a ingestão também a instala
    await admin.pool.query("CREATE SCHEMA IF NOT EXISTS rag");
    await admin.pool.query("CREATE EXTENSION IF NOT EXISTS vector SCHEMA rag");
    await admin.pool.query(`CREATE SCHEMA ${neighborSchema}`);
    await admin.pool.query(`CREATE TABLE ${neighborSchema}.${indexName} (id int)`);
    await admin.pool.query(`INSERT INTO ${neighborSchema}.${indexName} VALUES (1)`);
  });

  beforeEach(async () => {
    await store?.close?.();
    store = createPgKnowledgeStore({ databaseUrl: databaseUrl!, databaseSchema: schema, indexName });
    await store.reset();
  });

  afterAll(async () => {
    await store?.close?.();
    await admin.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.pool.query(`DROP SCHEMA IF EXISTS ${neighborSchema} CASCADE`);
    await admin.disconnect();
  });

  it("devolve lista vazia quando a ingestão ainda não foi feita", async () => {
    await expect(store.search([1, 0, 0], 4)).resolves.toEqual([]);
    await expect(store.searchInSource!([1, 0, 0], "a.pdf", 4)).resolves.toEqual([]);
  });

  it("salva os trechos e encontra o mais parecido primeiro, com os metadados", async () => {
    await store.saveSource("a.pdf", [chunk("a", "a.pdf")], [[1, 0, 0]]);
    await store.saveSource("b.pdf", [chunk("b", "b.pdf")], [[0, 1, 0]]);

    const [first, second] = await store.search([0.9, 0.1, 0], 2);

    expect(first).toMatchObject({ id: "a", metadata: { sourceId: "a.pdf", text: "Texto de a" } });
    expect(second?.id).toBe("b");
    expect(first!.score).toBeGreaterThan(second!.score);
    // Similaridade de cosseno, na mesma escala usada por RAG_MIN_SCORE
    expect(first!.score).toBeCloseTo(0.9 / Math.hypot(0.9, 0.1), 5);
  });

  it("começa do zero a cada nova ingestão", async () => {
    await store.saveSource("a.pdf", [chunk("a", "a.pdf")], [[1, 0, 0]]);

    await store.reset();
    await store.saveSource("b.pdf", [chunk("b", "b.pdf")], [[0, 1, 0]]);

    const results = await store.search([1, 0, 0], 10);
    expect(results.map((result) => result.id)).toEqual(["b"]);
  });

  it("busca dentro de uma única fonte, inclusive trechos pouco parecidos com a consulta", async () => {
    await store.saveSource(
      "a.pdf",
      [chunk("a1", "a.pdf"), chunk("a2", "a.pdf")],
      [
        [1, 0, 0],
        [0, 0, 1],
      ],
    );
    await store.saveSource("b.pdf", [chunk("b", "b.pdf")], [[0.9, 0.1, 0]]);

    const results = await store.searchInSource!([1, 0, 0], "a.pdf", 5);

    expect(results.map((result) => result.id)).toEqual(["a1", "a2"]);
  });

  it("grava só no schema do RAG e não mexe em tabela de mesmo nome em outro schema", async () => {
    await store.saveSource("a.pdf", [chunk("a", "a.pdf")], [[1, 0, 0]]);
    await store.reset();

    const neighbor = await admin.pool.query(`SELECT id FROM ${neighborSchema}.${indexName}`);
    expect(neighbor.rows).toEqual([{ id: 1 }]);

    const tables = await admin.pool.query(
      `SELECT table_schema FROM information_schema.tables
       WHERE table_name = $1 AND table_schema IN ($2, $3) ORDER BY 1`,
      [indexName, schema, neighborSchema],
    );
    expect(tables.rows.map((row) => row.table_schema)).toEqual([neighborSchema]);
  });
});
