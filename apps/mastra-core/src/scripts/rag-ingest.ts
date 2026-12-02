import { loadRagConfig, type RagConfig } from "../config/rag.config.js";
import { listDocumentSources } from "../rag/ingestion/collect.js";
import { createEmbedder } from "../rag/ingestion/embed.js";
import { IngestionError } from "../rag/ingestion/errors.js";
import { createPgKnowledgeStore } from "../rag/pg-store.js";
import { runIngestion } from "../rag/ingestion/pipeline.js";
import { siteSources, type Source } from "../rag/sources.js";

async function main() {
  const config = loadRagConfig();
  const documents = await loadDocuments(config.documentsDir);
  const sources = [...siteSources, ...documents];

  console.log(
    `[rag] iniciando ingestão: ${siteSources.length} páginas e ${documents.length} documentos`,
  );

  const store = createPgKnowledgeStore(config);
  let summary;
  try {
    summary = await runIngestion(config, { sources, embed: createEmbedder(config), store });
  } catch (error) {
    console.error(`[rag] ingestão interrompida: ${explain(error, config)}`);
    process.exitCode = 1;
    return;
  } finally {
    await store.close?.();
  }

  console.log(
    `[rag] ingestão concluída: ${summary.processed} de ${summary.sources} fontes, ${summary.chunks} chunks salvos no PostgreSQL (tabela ${config.databaseSchema}.${config.indexName})`,
  );

  if (summary.failures.length > 0) {
    console.warn(`[rag] ${summary.failures.length} fontes não foram processadas:`);
    for (const failure of summary.failures) {
      console.warn(`- ${failure.sourceId} (${failure.stage}): ${failure.message}`);
    }
  }

  if (summary.processed === 0) process.exit(1);
}

async function loadDocuments(dir: string): Promise<Source[]> {
  try {
    return await listDocumentSources(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    console.warn(`[rag] pasta de documentos ${dir} não encontrada; seguindo só com o site`);
    return [];
  }
}

function explain(error: unknown, config: RagConfig): string {
  if (!(error instanceof IngestionError)) return String(error);

  if (error.stage === "embeddings") {
    return `${error.message}. Verifique se o Ollama está rodando em ${config.ollamaBaseUrl} e se o modelo foi baixado (\`ollama pull ${config.embeddingModel}\`).`;
  }
  if (error.stage === "armazenamento") {
    return `${error.message}. Verifique se o PostgreSQL está no ar em ${databaseLocation(config.databaseUrl)} e se tem a extensão pgvector (\`docker compose up -d postgres\`).`;
  }
  return `${error.stage}: ${error.message}`;
}

// Endereço do banco sem usuário e senha, para mostrar no terminal
function databaseLocation(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    return `${url.host}${url.pathname}`;
  } catch {
    return "RAG_DATABASE_URL";
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
