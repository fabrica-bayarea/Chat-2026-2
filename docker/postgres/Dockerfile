# PostgreSQL do projeto com a extensão pgvector (base vetorial do RAG).
#
# Mantém a mesma imagem base usada antes (postgres:17.6-alpine): o volume postgres-data, com
# as tabelas do backend (usuários e histórico), continua sendo lido pelo mesmo Postgres, com
# a mesma biblioteca de ordenação de texto. Trocar para uma imagem Debian (pgvector/pgvector)
# exigiria recriar o volume ou reindexar as tabelas de texto.
FROM postgres:17.6-alpine

# Versão do pgvector e commit da tag, conferido no build
ARG PGVECTOR_VERSION=0.8.7
ARG PGVECTOR_COMMIT=f37c13f68b57d2c3472b2214fbcff699d6d34876

# with_llvm=no: sem o bitcode de JIT, que exigiria a mesma versão de clang/llvm usada no build
# do Postgres. OPTFLAGS vazio: o binário não fica preso às instruções da CPU de quem gerou a imagem
RUN apk add --no-cache --virtual .build-deps build-base git \
  && git clone --branch "v${PGVECTOR_VERSION}" --depth 1 https://github.com/pgvector/pgvector.git /tmp/pgvector \
  && test "$(git -C /tmp/pgvector rev-parse HEAD)" = "${PGVECTOR_COMMIT}" \
  && make -C /tmp/pgvector OPTFLAGS="" with_llvm=no \
  && make -C /tmp/pgvector install with_llvm=no \
  && rm -rf /tmp/pgvector \
  && apk del .build-deps
