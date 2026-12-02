# Chatbot IESB - Monorepo

Sistema de atendimento inteligente para o IESB, estruturado com arquitetura híbrida de IA (LLM On-Premise + Nuvem), controle de ações via RAG e integração segura com sistemas acadêmicos externos via **MCP (Model Context Protocol)**.

## 🏗️ Arquitetura do Monorepo

O projeto utiliza **Turborepo** e **pnpm workspaces**:

- `docs/`: Documentação do projeto, incluindo visão do produto (`visao.md`), requisitos e épicos (`epicos/`).
- `apps/`
- `apps/web`: Interface de chat para o aluno (React + Vite).
- `apps/backend`: API principal e retaguarda institucional (NestJS).
- `apps/mastra-core`: Cérebro de orquestração de agentes, RAG e conexões MCP (**Mastra**).

## 🚀 Como Executar o Projeto

### Pré-requisitos
- Node.js (versão 24+)
- pnpm instalado globalmente
- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (para o banco PostgreSQL do histórico de conversas)

### 1. Instalação das Dependências
Na raiz do projeto, execute:
```bash
pnpm install
```

### 2. Configuração do Ambiente
Copie o arquivo de exemplo de variáveis de ambiente e preencha com suas chaves e URLs:
```bash
cp .env.example .env
```

### 3. Rodando em Desenvolvimento
Para iniciar todos os aplicativos do monorepo simultaneamente:
```bash
pnpm dev
```

## 🐳 Ambiente completo com Docker (um comando)

Sobe tudo junto: interface web, backend, banco, agente de IA (Mastra Core), Ollama e a base do RAG. Só precisa do [Docker Desktop](https://www.docker.com/products/docker-desktop/) ligado. Não precisa de Node, pnpm nem Ollama instalados.

```bash
docker compose up --build
```

Quando terminar de subir, abra **http://localhost:5173**.

A **primeira vez demora** (dezenas de minutos): o Docker baixa as imagens e o modelo de IA (~4,7 GB com o padrão `qwen2.5:7b`), e depois a ingestão do RAG lê o site do IESB. Nas próximas vezes, tudo já está nos volumes e sobe em segundos. Para usar um modelo mais leve, crie um `.env` na raiz a partir do [`.env.example`](.env.example) e troque `LLM_MODEL`.

Passo a passo, portas, volumes, GPU e problemas comuns: [`docs/docker.md`](docs/docker.md).

## 🐳 Banco de dados com Docker (PostgreSQL)

Esta seção é para quem roda os apps com `pnpm` (fora do Docker) e só o banco no Docker.

O histórico de conversas fica num PostgreSQL. Para desenvolvimento, ele roda no Docker pelo `docker-compose.yml` da raiz (serviço `postgres`). Detalhes da modelagem e da API em [`docs/historico-conversas.md`](docs/historico-conversas.md).

### 1. Abrir o Docker
Abra o **Docker Desktop** e espere ele terminar de iniciar. Para conferir:
```bash
docker ps
```
Se aparecer `failed to connect to the docker API`, o Docker ainda não está ligado.

### 2. Montar e subir o banco
Na raiz do projeto:
```bash
docker compose up -d postgres
```
Na primeira vez, o Docker baixa a imagem `postgres:17.6-alpine` e cria o banco `chat_historico`. O `-d` deixa o banco rodando em segundo plano.

| Item | Valor (só desenvolvimento) |
|---|---|
| Container | `iesb-chat-postgres` |
| Porta no seu computador | `5433` (não briga com um PostgreSQL instalado na 5432) |
| Banco | `chat_historico` |
| Usuário / senha | `chat` / `chat_dev` |
| Dados | volume `postgres-data` (continuam lá depois de parar o container) |

Para conferir se o banco está pronto:
```bash
docker compose ps
docker exec iesb-chat-postgres pg_isready -U chat -d chat_historico
```

### 3. Ligar o backend no banco
```bash
cp apps/backend/.env.example apps/backend/.env
```
O `.env.example` já aponta para o banco do Docker (`DATABASE_URL=postgres://chat:chat_dev@localhost:5433/chat_historico`). Ao subir, o backend **cria as tabelas sozinho** (migrations da pasta [`migrations/`](migrations/)):
```bash
pnpm --filter backend dev
```
No log aparece `[db] migrations aplicadas: ...` na primeira vez.

### Comandos do dia a dia
| Para… | Comando |
|---|---|
| Parar o banco (mantém os dados) | `docker compose stop postgres` |
| Subir de novo | `docker compose up -d postgres` |
| Ver o log do banco | `docker compose logs -f postgres` |
| Abrir o terminal SQL | `docker exec -it iesb-chat-postgres psql -U chat -d chat_historico` |
| Apagar o banco e **todos os dados** | `docker compose down -v` |

### Testes do backend
Os testes de integração do backend usam esse mesmo PostgreSQL (num banco separado, `chat_historico_test`, criado sozinho):
```bash
docker compose up -d postgres
pnpm --filter backend test:e2e
```

Atenção: com o ambiente completo do Docker ligado, as portas 3000, 3001 e 5173 já estão em uso. Para rodar os apps com `pnpm`, pare os outros serviços antes (`docker compose stop web backend mastra-core`).

## Agente de IA (apps/mastra-core)

O Agent Core é a camada base do agente de IA, construída com **Mastra** e, em ambiente de desenvolvimento, servida por um modelo local via **Ollama**. Nesta fase o agente ainda não depende de ferramentas MCP.

### Pré-requisitos
- [Ollama](https://ollama.com/download) instalado e em execução
- Um modelo baixado no Ollama. O recomendado é o `qwen2.5:7b`, mais fiel à base de conhecimento; o `llama3.2:3b` é mais rápido, mas inventa detalhes:
```bash
ollama pull qwen2.5:7b
```

### Instalação
As dependências do `mastra-core` já são instaladas junto com o `pnpm install` da raiz (workspaces). Para instalar isoladamente:
```bash
pnpm --filter mastra-core install
```

### Configuração
O `mastra-core` usa seu próprio `.env`, separado do `.env` da raiz:
```bash
cp apps/mastra-core/.env.example apps/mastra-core/.env
```
Preencha `LLM_MODEL` com o nome exato do modelo baixado no Ollama (confira com `ollama list`). 

### Rodando a API de chat
O `mastra-core` expõe a API de chat (HTTP + SSE) usada pelo front. Com o Ollama em execução e o `apps/mastra-core/.env` configurado:
```bash
pnpm --filter mastra-core dev
```
O servidor sobe em `http://localhost:3000` (variável `PORT`). O front conversa pelo **WebSocket** `ws://localhost:3000/ws/chat`, com os eventos `STATUS_UPDATE`, `TEXT_CHUNK`, `ERROR` e `MESSAGE_COMPLETE`; o `POST /api/chat` (SSE) continua para testes. O agente usa a ferramenta MCP `consultar_matricula` (do `apps/mcp-server`) para dados de matrícula e pede o número quando ele não foi informado. Contrato e fluxo de decisão em [`docs/chat-websocket.md`](docs/chat-websocket.md).

Para testar o agente isoladamente, sem HTTP, use o script `chat:test` descrito acima.

Limites de tokens, janela de contexto de cada conversa e espaço do histórico por usuário: [`docs/limites-do-agente.md`](docs/limites-do-agente.md).

### Testando o agente
```bash
pnpm --filter mastra-core chat:test
```
O script roda uma bateria de mensagens de teste — conversação simples, perguntas fora do domínio da faculdade, tentativas de jailbreak e verificação de contexto entre mensagens de uma mesma sessão — e imprime as respostas do agente no terminal.

### Ingestão da base institucional (RAG)
Coleta as páginas públicas do iesb.br e os documentos de `apps/mastra-core/data/documentos/` (PDF, DOC e DOCX), gera os embeddings e grava tudo em uma base vetorial local. Requer um modelo de embeddings no Ollama:
```bash
ollama pull nomic-embed-text
pnpm --filter mastra-core rag:ingest
```
Fontes, metadados, variáveis e tratamento de falhas estão em [`docs/rag-ingestao.md`](docs/rag-ingestao.md).

Para testar a busca na base pelo terminal:
```bash
pnpm --filter mastra-core rag:search "Onde fica o campus de Ceilândia?"
```
O formato do resultado, o filtro de relevância e a identificação das fontes estão em [`docs/rag-recuperacao.md`](docs/rag-recuperacao.md).

O chat (`POST /api/chat`) já usa a base: os trechos encontrados vão para o agente como contexto e ele cita na resposta a fonte que usou. Detalhes em [`docs/rag-agente.md`](docs/rag-agente.md).

### Rodando
Por enquanto o `mastra-core` não expõe uma API própria; ele funciona como camada de orquestração do agente, consumida pelo `apps/backend`. Para desenvolvimento e testes isolados do agente, use o script `chat:test` acima.

## 📂 Estrutura do Workspace (Turborepo)

O monorepo está dividido nos seguintes pacotes e aplicações. Cada uma possui sua própria documentação detalhada:

- **[`docs/`](docs/README.md):** Documentação do projeto, incluindo visão do produto (`docs/visao.md`), requisitos e épicos (`docs/epicos/`).
- **[`apps/web`](apps/web/README.md):** Interface de chat para o aluno desenvolvida com React e Vite.
- **[`apps/backend`](apps/backend/README.md):** API de retaguarda institucional construída em NestJS.
- **[`apps/mastra-core`](apps/mastra-core/README.md):** Cérebro de orquestração de IA, agentes, políticas de RAG e integração com MCPs.
- **[`apps/mcp-server`](apps/mcp-server/README.md):** Servidor customizado de Model Context Protocol.