# Mastra Core: agente de IA + RAG + ferramentas MCP (chat por WebSocket em /ws/chat).
# Build a partir da RAIZ do repositório: docker build -f apps/mastra-core/Dockerfile .
# A mesma imagem roda a API (padrão) e a ingestão do RAG (serviço rag-ingest do compose).
# O apps/mcp-server vai junto: o agente inicia ele como processo filho (MCP por stdio).
FROM node:24-slim
RUN npm install -g pnpm@11.25.0
WORKDIR /app

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/mastra-core/package.json apps/mastra-core/
COPY apps/mcp-server/package.json apps/mcp-server/
# Os apps rodam o TypeScript direto com o tsx (não têm etapa de build), por isso instala tudo
RUN pnpm install --frozen-lockfile --filter mastra-core --filter mcp-server

COPY apps/mastra-core apps/mastra-core
COPY apps/mcp-server apps/mcp-server

# Pasta da base vetorial (volume no compose); precisa ser do usuário node para gravar
RUN mkdir -p /dados && chown node:node /dados

USER node
WORKDIR /app/apps/mastra-core
EXPOSE 3000
# Sem --env-file: no Docker as variáveis vêm do compose
CMD ["./node_modules/.bin/tsx", "src/server.ts"]
