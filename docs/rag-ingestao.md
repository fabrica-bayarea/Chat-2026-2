# Ingestão da base institucional (RAG)

Pipeline que coleta conteúdos públicos do IESB e os prepara para a busca semântica do agente (EP-01, US-05). Nesta primeira versão a ingestão é executada manualmente, uma vez, para validar o fluxo. A busca desses chunks pelo agente fica para a próxima etapa.

O código fica em `apps/mastra-core/src/rag/`.

## Fluxo

```text
fontes ──► coleta ──► extração ──► limpeza ──► chunks ──► metadados ──► embeddings ──► base vetorial
(sources.ts) (collect)  (extract)   (normalize)  (chunk)    (metadata)     (embed)       (pg-store)
```

| Etapa | Arquivo | O que faz |
|---|---|---|
| Fontes | `rag/sources.ts` | Lista fixa de páginas públicas do iesb.br |
| Coleta | `rag/ingestion/collect.ts` | Baixa as páginas e lê os arquivos de `data/documentos/` |
| Extração | `rag/ingestion/extract.ts` | HTML (sem cabeçalho, menu e rodapé), PDF (uma parte por página), DOCX e DOC |
| Limpeza | `rag/ingestion/normalize.ts` | Unicode NFC, espaços, caracteres invisíveis, hifenização e quebras de linha do PDF, número de página, pontilhado de sumário |
| Chunks | `rag/ingestion/chunk.ts` | Divisão recursiva (`@mastra/rag`) por parágrafo, linha e frase; um chunk nunca mistura páginas |
| Metadados | `rag/ingestion/metadata.ts` | Monta os metadados de rastreabilidade e o id de cada chunk |
| Embeddings | `rag/ingestion/embed.ts` | Gera os vetores com um modelo de embeddings do Ollama |
| Armazenamento | `rag/pg-store.ts` | Grava no PostgreSQL com pgvector (`@mastra/pg`), no schema do RAG, seguindo o contrato de `rag/knowledge-store.ts` |
| Orquestração | `rag/ingestion/pipeline.ts` | Executa as etapas por fonte e consolida o resumo |

## Fontes

- **Site institucional:** as páginas em `SITE_PAGES` (`rag/sources.ts`). Para incluir uma página, adicione a URL na lista.
- **Documentos:** todo arquivo `.pdf`, `.docx` ou `.doc` dentro de `apps/mastra-core/data/documentos/` (subpastas incluídas). Outras extensões são ignoradas.

Páginas que dependem de JavaScript para montar o conteúdo (ex.: `/matricule-se/documentos/`) ou que redirecionam para outros domínios (ex.: `/vestibular/`) ficaram de fora, porque não têm o texto no HTML.

## Metadados de cada chunk

| Campo | Descrição |
|---|---|
| `text` | Texto do chunk, devolvido junto com o resultado da busca |
| `sourceId` | URL da página ou caminho do documento relativo a `data/documentos/` |
| `origin` | `site` ou `documento` |
| `type` | `html`, `pdf`, `docx` ou `doc` |
| `title` | Título da página ou do documento |
| `page` | Página do PDF (apenas PDF) |
| `chunkIndex` / `totalChunks` | Posição do chunk dentro da fonte |
| `collectedAt` | Data e hora da coleta (ISO 8601) |
| `contentHash` | SHA-256 do texto do chunk |

O id do chunk é o SHA-256 de `sourceId#chunkIndex`, então reprocessar a mesma fonte gera os mesmos ids.

## Como executar

Pré-requisitos: o PostgreSQL do `docker-compose.yml` no ar (já com o pgvector), o [Ollama](https://ollama.com/download) rodando e o modelo de embeddings baixado.

```bash
docker compose up -d --build postgres
ollama pull nomic-embed-text
cp apps/mastra-core/.env.example apps/mastra-core/.env   # se ainda não existir
pnpm --filter mastra-core rag:ingest
```

Variáveis (só `RAG_DATABASE_URL` é obrigatória; as demais têm os valores padrão do `.env.example`):

| Variável | Padrão | Descrição |
|---|---|---|
| `OLLAMA_BASE_URL` | `http://localhost:11434/api` | API do Ollama |
| `RAG_EMBEDDING_MODEL` | `nomic-embed-text` | Modelo de embeddings |
| `RAG_DATABASE_URL` | (obrigatória) | Conexão `postgres://` com o banco. No `.env.example`, o banco do Docker |
| `RAG_DATABASE_SCHEMA` | `rag` | Schema exclusivo do RAG. `public` e `pg_*` são recusados |
| `RAG_INDEX_NAME` | `base_institucional` | Nome da tabela de trechos dentro do schema |
| `RAG_DOCUMENTS_DIR` | `./data/documentos` | Pasta dos documentos |
| `RAG_CHUNK_SIZE` / `RAG_CHUNK_OVERLAP` | `1000` / `150` | Tamanho e sobreposição dos chunks, em caracteres |
| `RAG_FETCH_TIMEOUT_MS` | `15000` | Tempo máximo para baixar cada página |

## Onde os dados ficam

Tudo fica no banco `chat_historico` do Docker, no schema `rag`, na tabela `rag.base_institucional`: uma linha por trecho, com o vetor (`embedding`, tipo `vector` do pgvector), o id do trecho (`vector_id`) e os metadados acima em `metadata` (JSONB). Os dados ficam no volume `postgres-data` e continuam lá depois de reiniciar os containers.

Na primeira ingestão o `@mastra/pg` cria sozinho o schema, a extensão `vector` (no próprio schema `rag`) e a tabela. Não há migration na pasta `migrations/`: aquela pasta é do backend, e o RAG não cria nem altera nada fora do seu schema.

Para conferir pelo terminal SQL:

```sql
SELECT count(*) FROM rag.base_institucional;
SELECT metadata->>'title', metadata->>'sourceId' FROM rag.base_institucional LIMIT 5;
```

## Tratamento de falhas

- **Falha em uma fonte** (página fora do ar, timeout, arquivo corrompido, arquivo sem texto extraível, como PDF digitalizado): a fonte é registrada com a etapa e o motivo, e a ingestão segue com as demais. O resumo final lista todas as falhas.
- **Ollama indisponível ou modelo não baixado:** a ingestão é interrompida antes de apagar o índice, preservando a base anterior.
- **PostgreSQL fora do ar ou erro ao gravar na base:** a ingestão é interrompida, para não deixar a base pela metade. A mensagem mostra o endereço do banco sem usuário e senha.
- O processo termina com código 1 quando é interrompido ou quando nenhuma fonte é processada.

Exemplo de saída:

```text
[rag] iniciando ingestão: 18 páginas e 6 documentos
[rag] https://www.iesb.br/o-iesb/: 9 chunks
...
[rag] falha em corrompido.pdf (extracao): arquivo PDF inválido ou corrompido
[rag] ingestão concluída: 22 de 24 fontes, 126 chunks salvos no PostgreSQL (tabela rag.base_institucional)
[rag] 2 fontes não foram processadas:
- corrompido.pdf (extracao): arquivo PDF inválido ou corrompido
- digitalizado-sem-texto.pdf (extracao): nenhum texto extraível (o arquivo pode ser uma imagem ou um PDF digitalizado)
```

## Decisões

- **Índice recriado a cada execução:** a ingestão é completa, então a tabela do índice é apagada e recriada no início. Enquanto a ingestão roda, o chat encontra a base parcial ou vazia e responde sem os trechos que ainda não foram gravados.
- **Schema próprio no banco do backend:** o RAG usa o mesmo PostgreSQL do histórico de conversas, mas só o schema `rag`. Como a ingestão apaga a tabela do índice (`DROP TABLE ... CASCADE`), o schema `public` é recusado na configuração, para uma tabela do backend nunca ser apagada por ter o mesmo nome do índice.
- **Busca exata, sem índice aproximado:** a tabela é criada com `indexConfig: { type: "flat" }`, ou seja, sem índice `ivfflat`/`hnsw`. A base tem poucas centenas de trechos, então comparar a pergunta com todos leva milissegundos, e um índice aproximado deixaria trechos relevantes de fora (o `ivfflat` padrão, com 100 listas e 1 sonda, olha só uma fração da base). Se a base crescer para dezenas de milhares de trechos, vale avaliar um índice `hnsw`.
- **Imagem do PostgreSQL:** `docker/postgres/Dockerfile` parte da mesma `postgres:17.6-alpine` usada antes e compila o pgvector (versão e commit fixos). A imagem oficial `pgvector/pgvector` é Debian, com outra biblioteca de ordenação de texto, e exigiria recriar o volume com os dados do backend.
- **Base vetorial trocável:** a ingestão depende só do contrato `KnowledgeStore` (`rag/knowledge-store.ts`), implementado com PostgreSQL + pgvector em `rag/pg-store.ts`. A versão anterior usava um arquivo LibSQL local (`data/rag.db`); a troca mudou só essa implementação.
- **Prefixos do `nomic-embed-text`:** o modelo foi treinado com prefixos de tarefa (`search_document:` nos textos, `search_query:` nas perguntas) e a busca piora sem eles. O `createEmbedder` aplica o prefixo de documento na ingestão; a busca deve usar `createEmbedder(config, "query")` para manter os dois lados compatíveis. Em perguntas de teste, os acertos no top 3 subiram de 2 para 3 de 4 com os prefixos. Se o modelo for trocado, a base precisa ser regerada.
- **Sem OCR:** PDFs digitalizados são reportados como falha de extração; OCR pode ser avaliado depois.

## Testes

```bash
pnpm --filter mastra-core test
```

Os testes do `pg-store.ts` usam um PostgreSQL de verdade e só rodam com `RAG_TEST_DATABASE_URL` definida (sem ela aparecem como pulados). Cada execução cria schemas com nome aleatório e apaga os dois no fim, sem tocar nas tabelas do backend nem na tabela da base. Do schema `rag`, o teste só garante que ele e a extensão `vector` existam (como a primeira ingestão faria), para a extensão nunca ficar num schema que o teste apaga:

```bash
docker compose up -d postgres
RAG_TEST_DATABASE_URL=postgres://chat:chat_dev@localhost:5433/chat_historico pnpm --filter mastra-core test
```

No PowerShell: `$env:RAG_TEST_DATABASE_URL="postgres://chat:chat_dev@localhost:5433/chat_historico"; pnpm --filter mastra-core test`.
