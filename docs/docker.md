# Ambiente completo com Docker

Um comando sobe o projeto inteiro para desenvolvimento local. Precisa só do [Docker Desktop](https://www.docker.com/products/docker-desktop/) ligado.

```bash
docker compose up --build
```

Depois abra **http://localhost:5173**. Para parar: `Ctrl+C` (ou `docker compose down` se subiu com `-d`).

## O que sobe

```text
navegador ──► web          :5173  interface (Nginx servindo o build do Vite)
          ──► mastra-core  :3000  agente de IA + RAG + ferramentas MCP (WebSocket /ws/chat)
          ──► backend      :3001  histórico de conversas

mastra-core ──► ollama     (só na rede do Docker)  modelo de linguagem e embeddings
backend     ──► postgres   :5433  banco do histórico

rodam uma vez e terminam:
  ollama-modelos  baixa os modelos no Ollama (só o que ainda não tem)
  rag-ingest      monta a base do RAG (só se ela ainda não existe)
```

| Serviço | Imagem | O que faz |
|---|---|---|
| `web` | `apps/web/Dockerfile` | Build do React/Vite servido pelo Nginx |
| `backend` | `apps/backend/Dockerfile` | NestJS; cria as tabelas sozinho ao subir (pasta `migrations/`) |
| `mastra-core` | `apps/mastra-core/Dockerfile` | Agente de IA com RAG |
| `rag-ingest` | mesma imagem do `mastra-core` | Ingestão do RAG (`--se-vazia`) |
| `ollama` | `ollama/ollama:0.40.17` | Roda os modelos |
| `ollama-modelos` | `ollama/ollama:0.40.17` | `ollama pull` do `LLM_MODEL` e do `RAG_EMBEDDING_MODEL` |
| `postgres` | `postgres:17.6-alpine` | Banco do histórico |

Todos ficam na rede `iesb-net` e se acham pelo nome (`ollama`, `postgres`). A ordem de subida é garantida pelo compose: o `mastra-core` só sobe depois que os modelos foram baixados e a ingestão terminou, e o `backend` só sobe com o banco pronto.

O `apps/mcp-server` não é um serviço separado: ele fala por stdio, então vai dentro da imagem do `mastra-core`, que o inicia como processo filho. Ele consulta a API Mock do `backend` pela rede interna (`http://backend:3001`). Detalhes em [`chat-websocket.md`](chat-websocket.md).

## A primeira vez

A primeira subida demora porque baixa e monta tudo:

1. Imagens: Ollama (~3,4 GB), Node e Nginx.
2. Modelos no Ollama: `qwen2.5:7b` (~4,7 GB) e `nomic-embed-text` (~270 MB).
3. Ingestão do RAG: baixa as páginas do site do IESB e gera os embeddings.

O `mastra-core` só aparece no log depois disso tudo. Para acompanhar:

```bash
docker compose logs -f ollama-modelos rag-ingest
```

Nas próximas vezes os modelos e a base já estão nos volumes: sobe em segundos.

## Variáveis

Todas têm padrão, então o `.env` é opcional. Para mudar, copie o exemplo da raiz:

```bash
cp .env.example .env
```

| Variável | Padrão | Para quê |
|---|---|---|
| `LLM_MODEL` | `qwen2.5:7b` | Modelo de linguagem. `llama3.2:3b` (~2 GB) é mais leve e mais rápido |
| `RAG_EMBEDDING_MODEL` | `nomic-embed-text` | Modelo de embeddings do RAG |
| `LLM_TIMEOUT_MS` | `120000` | Tempo máximo de uma resposta (na CPU, o modelo é lento) |
| `HISTORY_MAX_MB_PER_USER` | `100` | Espaço do histórico por usuário |
| `WEB_PORT` / `MASTRA_PORT` / `BACKEND_PORT` | `5173` / `3000` / `3001` | Portas no seu computador |

Trocou `LLM_MODEL`? Rode `docker compose up` de novo: o `ollama-modelos` baixa o novo modelo. Trocou alguma porta? Use `docker compose up --build`, porque os endereços entram no build do web.

O resto das configurações do agente (limites de tokens, RAG) usa os padrões do código. Para mudar, edite a seção `environment` do `mastra-core` no `docker-compose.yml` (lista completa em [`apps/mastra-core/.env.example`](../apps/mastra-core/.env.example)).

Os `.env` de cada app (`apps/*/.env`) **não** são usados no Docker: eles têm `localhost`, que dentro de um container aponta para o próprio container. São só para rodar com `pnpm`.

## Volumes (dados que ficam entre subidas)

| Volume | O que guarda |
|---|---|
| `postgres-data` | Histórico de conversas |
| `ollama-data` | Modelos baixados |
| `rag-data` | Base vetorial do RAG (`rag.db`) |

`docker compose down` mantém os volumes. `docker compose down -v` **apaga tudo** (conversas, modelos e base do RAG).

Documentos (PDF, DOC, DOCX) colocados em `apps/mastra-core/data/documentos/` na sua máquina entram na ingestão.

## Comandos do dia a dia

| Para… | Comando |
|---|---|
| Subir tudo em segundo plano | `docker compose up -d --build` |
| Ver os logs | `docker compose logs -f mastra-core backend` |
| Ver o estado dos serviços | `docker compose ps -a` |
| Parar (mantém os dados) | `docker compose down` |
| Refazer a base do RAG | `docker compose run --rm rag-ingest ./node_modules/.bin/tsx src/scripts/rag-ingest.ts` |
| Ver os modelos baixados | `docker exec iesb-chat-ollama ollama list` |
| Abrir o terminal SQL | `docker exec -it iesb-chat-postgres psql -U chat -d chat_historico` |
| Apagar **todos os dados** | `docker compose down -v` |

## GPU (opcional)

Sem configuração, o Ollama do Docker roda na CPU: funciona, mas um modelo de 7B pode levar perto de 1 minuto por resposta. Com placa NVIDIA (Linux ou Windows com WSL2 e o driver instalado), dá para liberar a GPU acrescentando no serviço `ollama` do `docker-compose.yml`:

```yaml
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
```

## Problemas comuns

| Sintoma | Causa e solução |
|---|---|
| `port is already allocated` | Outro programa (ou o projeto rodando com `pnpm`) usa a porta. Pare-o ou mude `WEB_PORT`/`MASTRA_PORT`/`BACKEND_PORT` no `.env` |
| `[rag] AVISO - ingestão falhou` no log | O site do IESB não respondeu. O chat sobe sem a base; rode o comando "Refazer a base do RAG" depois |
| Resposta com "tempo esgotado" | Modelo lento na CPU: aumente `LLM_TIMEOUT_MS`, use um modelo menor ou a GPU |
| Histórico não salva | Abra pelo endereço exato `http://localhost:5173` (o CORS e o cookie do usuário anônimo dependem dele) |
