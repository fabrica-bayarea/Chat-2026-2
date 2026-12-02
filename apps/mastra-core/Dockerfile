# Mastra Core: agente de IA + RAG (API de chat em POST /api/chat).
# Build a partir da RAIZ do repositório: docker build -f apps/mastra-core/Dockerfile .
# A mesma imagem roda a API (padrão) e a ingestão do RAG (serviço rag-ingest do compose).
FROM node:24-slim
RUN npm install -g pnpm@11.25.0
WORKDIR /app

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/mastra-core/package.json apps/mastra-core/
# O app roda o TypeScript direto com o tsx (não tem etapa de build), por isso instala tudo
RUN pnpm install --frozen-lockfile --filter mastra-core

COPY apps/mastra-core apps/mastra-core

# Pasta da base vetorial (volume no compose); precisa ser do usuário node para gravar
RUN mkdir -p /dados && chown node:node /dados

USER node
WORKDIR /app/apps/mastra-core
EXPOSE 3000
# Sem --env-file: no Docker as variáveis vêm do compose
CMD ["./node_modules/.bin/tsx", "src/server.ts"]
