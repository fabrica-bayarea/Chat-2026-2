# API do chat (mastra-core). Build a partir da raiz do monorepo:
#   docker compose build mastra-core
FROM node:24-alpine

WORKDIR /app
RUN corepack enable

# Dependências primeiro, para o cache do Docker não reinstalar tudo a cada mudança no código
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc* ./
COPY apps/mastra-core/package.json apps/mastra-core/
RUN COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --filter mastra-core

COPY apps/mastra-core apps/mastra-core

WORKDIR /app/apps/mastra-core
ENV NODE_ENV=production
USER node

EXPOSE 3000
# O projeto roda TypeScript direto pelo tsx (sem etapa de build), como em `pnpm start`.
# A configuração vem das variáveis de ambiente do container, não de um arquivo .env
CMD ["node", "--import", "tsx", "src/server.ts"]
