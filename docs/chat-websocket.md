# Chat por WebSocket e orquestração do agente (EP-01, US-04)

O front conversa com o agente por **WebSocket** no `apps/mastra-core`. O mastra-core é o orquestrador: recebe a pergunta, busca na base do RAG, entrega ao agente as ferramentas do `apps/mcp-server` e devolve a resposta em streaming.

```text
web ──WebSocket /ws/chat──► mastra-core ──► RAG (base institucional)
                               │
                               ├──► agente (Ollama) ◄── decide se chama ferramenta
                               │
                               └──► mcp-server (stdio) ──HTTP──► API Mock (backend)
                                     consultar_matricula         /api/mock/academico/matricula/:id
```

| Responsabilidade | Onde |
|---|---|
| WebSocket (conexão, eventos, cancelamento) | `apps/mastra-core/src/api/chat.ws.ts` |
| Fluxo da resposta (RAG, agente, filtros, status) | `apps/mastra-core/src/api/chat.stream.ts` |
| Agente e regras (quando usar a ferramenta, pedir matrícula) | `apps/mastra-core/src/agent.ts` |
| Cliente MCP (descobre e chama as ferramentas) | `apps/mastra-core/src/mcp/client.ts` |
| Ferramenta `consultar_matricula` | `apps/mcp-server/src/server.ts` |
| Transporte do front (WebSocket → `useChat`) | `apps/web/src/lib/ws-chat-transport.ts` |

O `POST /api/chat` (SSE) continua existindo, com o mesmo fluxo, para testes com `curl` e scripts.

## Conexão

```text
ws://localhost:3000/ws/chat
```

- A origem do navegador precisa estar em `CORS_ORIGIN` (senão: 403). O navegador não aplica CORS em WebSocket, então o servidor confere sozinho.
- Uma mensagem tem no máximo `CHAT_MAX_BODY_BYTES` (100 KB). Acima disso o servidor fecha a conexão.
- Uma pergunta por vez em cada conexão.
- Se a conexão cair, a geração para (não gasta o modelo à toa). O front reconecta sozinho na próxima pergunta.

## Mensagens do cliente

Uma mensagem JSON por envio.

```json
{
  "type": "USER_MESSAGE",
  "requestId": "6f1c…",
  "id": "id-da-conversa",
  "messages": [{ "id": "u1", "role": "user", "parts": [{ "type": "text", "text": "Minha matrícula é 12345. Qual minha situação?" }] }]
}
```

`messages` segue as mesmas regras do `POST /api/chat` (até 50 mensagens, 4000 caracteres por mensagem do usuário). O front manda só as últimas 10 e os anexos sem o conteúdo.

```json
{ "type": "CANCEL", "requestId": "6f1c…" }
```

Para a resposta em andamento (botão "parar"). Depois do `CANCEL` o servidor não manda mais nada para esse pedido.

## Eventos do servidor

Todo evento traz o `requestId` do pedido.

| Evento | Campos | Quando |
|---|---|---|
| `STATUS_UPDATE` | `state`, `message` | O que o agente está fazendo (veja abaixo) |
| `TEXT_CHUNK` | `delta` | Cada pedaço da resposta (streaming) |
| `SOURCE` | `source` | Fonte do RAG usada na resposta (`sourceType` `url` ou `document`) |
| `ERROR` | `code`, `message` | Falha. **Encerra o pedido** |
| `MESSAGE_COMPLETE` | | Resposta terminou |

Cada pedido termina com `MESSAGE_COMPLETE` **ou** `ERROR` (ou sem nada, se o cliente mandou `CANCEL`).

### STATUS_UPDATE

| `state` | `message` |
|---|---|
| `thinking` | `Pensando…` |
| `tool` | `Consultando sistema de matrículas…` |
| `generating` | `Escrevendo a resposta…` |

O front mostra o `message` no lugar do "digitando…" até a resposta começar.

### ERROR

| `code` | Quando |
|---|---|
| `INVALID_REQUEST` | Mensagem que não é JSON, tipo desconhecido ou `messages` inválido |
| `BUSY` | Pergunta enviada antes da anterior terminar |
| `LLM_UNAVAILABLE` | Ollama fora do ar |
| `MODEL_NOT_FOUND` | Modelo não baixado |
| `TIMEOUT` | Passou de `LLM_TIMEOUT_MS` |
| `INTERNAL_ERROR` | Qualquer outra falha |

O `message` já vem em português, pronto para mostrar ao usuário, sem detalhe técnico.

### Exemplo: pergunta acadêmica

```text
→ USER_MESSAGE  "Minha matrícula é 12345. Qual minha situação?"
← STATUS_UPDATE thinking   "Pensando…"
← STATUS_UPDATE tool       "Consultando sistema de matrículas…"
← STATUS_UPDATE generating "Escrevendo a resposta…"
← TEXT_CHUNK    "Sua matrícula 12345 está "
← TEXT_CHUNK    "ATIVA, no curso de Engenharia de Software…"
← MESSAGE_COMPLETE
```

## Como o agente decide

1. Toda pergunta passa pela base do RAG (como antes). Os trechos vão para o agente como contexto.
2. O agente recebe as ferramentas descobertas no `mcp-server` (hoje: `consultar_matricula`, parâmetro `matricula`).
3. Pergunta institucional ou conversa: responde direto, sem ferramenta.
4. Pergunta sobre dados de um aluno (situação, curso, semestre, CR):
   - **sem** número de matrícula na conversa → o agente pede a matrícula e não chama a ferramenta;
   - **com** o número → chama `consultar_matricula` com o número exato.
5. O resultado da ferramenta volta para o agente, que responde só com esses dados:
   - `nao_encontrada` → diz que não encontrou e pede para conferir o número;
   - erro da API → diz que não foi possível consultar agora.
6. Até 3 chamadas ao modelo por resposta (`AGENT_MAX_STEPS`): decidir/chamar a ferramenta, responder com o resultado e uma de folga.

Os dados crus da ferramenta **não** vão para o front nem para o histórico: só o texto da resposta. Resposta com dados da matrícula não ganha os links do site no fim.

As regras estão nas instruções do agente (`agent.ts`). Quem decide chamar a ferramenta é o modelo: modelos pequenos (como o `llama3.2:3b`) erram mais que o `qwen2.5:7b` recomendado.

## Configuração

No `apps/mastra-core/.env` (veja o `.env.example`):

| Variável | Para quê |
|---|---|
| `MCP_COMMAND`, `MCP_ARGS`, `MCP_CWD` | Como iniciar o `mcp-server` (sem `MCP_COMMAND`, o chat funciona sem ferramentas) |
| `MCP_ENV` | Ambiente do `mcp-server`: `API_MOCK_URL` (API Mock do backend) e `API_MOCK_TIMEOUT_MS` |
| `MCP_TIMEOUT_MS` | Tempo máximo de cada chamada ao MCP |

No `apps/web/.env`: `VITE_CHAT_WS_URL=ws://localhost:3000/ws/chat`.

Credenciais nunca ficam no código: tudo vem do `.env` (fora do git) ou do `docker-compose.yml`. O modelo roda no Ollama local, sem chave de API.

No Docker (`docker compose up`) tudo isso já vem configurado: o `mcp-server` vai dentro da imagem do mastra-core e chama a API Mock em `http://backend:3001`.

## Testes

| Arquivo | O que cobre |
|---|---|
| `apps/mastra-core/src/api/chat.ws.test.ts` | Protocolo: origem recusada, eventos em ordem, `ERROR` com código, mensagem inválida, `CANCEL`, uma pergunta por vez, conexão fechada |
| `apps/mastra-core/src/api/chat-mcp.test.ts` | Agente de verdade + `mcp-server` de verdade + Ollama falso: ferramenta oferecida com o schema, chamada com a matrícula certa, resultado devolvido ao modelo, status, dados crus fora da tela, matrícula inexistente e erro da API |
| `apps/mastra-core/src/mcp/client.test.ts` | Cliente MCP: descoberta, chamada, schema, timeout, reconexão |
| `apps/web/src/lib/ws-chat-transport.test.ts` | Transporte do front: eventos → `useChat`, erro, queda de conexão, servidor fora, `CANCEL`, reconexão |
