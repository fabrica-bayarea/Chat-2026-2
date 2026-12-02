# Backend (NestJS): API do histórico de conversas.
# Build a partir da RAIZ do repositório: docker build -f apps/backend/Dockerfile .

# 1. Build: instala as dependências do backend e compila o TypeScript
FROM node:24-slim AS build
RUN npm install -g pnpm@11.25.0
WORKDIR /app

# Primeiro só os manifestos: o Docker reaproveita a instalação enquanto eles não mudam
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/backend/package.json apps/backend/
RUN pnpm install --frozen-lockfile --filter backend

COPY apps/backend apps/backend
RUN pnpm --filter backend build

# 2. Execução: só dependências de produção, o código compilado e as migrations
FROM node:24-slim
RUN npm install -g pnpm@11.25.0
WORKDIR /app
ENV NODE_ENV=production

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/backend/package.json apps/backend/
RUN pnpm install --frozen-lockfile --prod --filter backend

COPY --from=build /app/apps/backend/dist apps/backend/dist
# O backend aplica as migrations ao subir e procura a pasta na raiz (/app/migrations)
COPY migrations migrations

USER node
WORKDIR /app/apps/backend
EXPOSE 3001
CMD ["node", "dist/main.js"]
