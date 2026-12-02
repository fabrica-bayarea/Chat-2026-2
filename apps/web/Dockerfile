# Web (React + Vite): build estático servido pelo Nginx.
# Build a partir da RAIZ do repositório: docker build -f apps/web/Dockerfile .

# 1. Build: gera os arquivos estáticos (pasta dist)
FROM node:24-slim AS build
RUN npm install -g pnpm@11.25.0
WORKDIR /app

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter web

COPY apps/web apps/web

# O Vite grava as variáveis VITE_ dentro do JavaScript na hora do build (não dá para mudar
# depois, com o container rodando). São os endereços que o NAVEGADOR usa, por isso localhost.
ARG VITE_BACKEND_URL=http://localhost:3001
ARG VITE_CHAT_WS_URL=ws://localhost:3000/ws/chat
ENV VITE_BACKEND_URL=$VITE_BACKEND_URL VITE_CHAT_WS_URL=$VITE_CHAT_WS_URL
RUN pnpm --filter web build

# 2. Execução: Nginx servindo o dist
FROM nginx:1.29-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
