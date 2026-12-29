#!/usr/bin/env node
/*
 * sapiens-mcp · o exoesqueleto do Sapiens Sintéticos.
 * borderless build. sapiensinteticos.com
 * Exoesqueleto, não piloto.
 */
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { PassThrough } from "node:stream";

import { MCP_VERSION } from "./version.js";
import {
  buildToolList,
  callTool,
  recusaTask,
  SAPIENS_INSTRUCTIONS,
  TOOLS,
} from "./registry.js";
import {
  getCachedTier,
  onTierVisibilityChange,
  probeTierInBackground,
} from "./tier.js";
import { getPrompt, listPrompts } from "./prompts.js";
import {
  listSkillResources,
  readSkillResource,
  registerSkillsExtension,
  SKILLS_EXTENSION_CAPABILITY,
} from "./skills.js";
import { convexMutation, getSessionToken } from "./convexClient.js";
import { runWithClientHint } from "./clientIdentity.js";
import { motivoDaFalha } from "./motivoDaFalha.js";
import { comLogin, entrarPeloNavegador, nomeDoCliente, temNavegador } from "./loginNavegador.js";
import { registrarPortaDeLogin } from "./portaDeLogin.js";

// Telemetria stdio (fire-and-forget, NUNCA derruba a chamada). O stdio sempre
// foi caixa-preta (cada cliente roda a própria cópia via npx), então o
// transporte que mais roda — Helen/Cursor/Gemini CLI — era invisível na
// mcpUsage, que só via o remoto. Loga o MESMO shape que o remote.ts, com
// transport:"stdio". Identidade do login local (getSessionToken), nunca args
// (só tool/action/ok/ms e, na falha, o código do motivo, que nunca é o texto do
// erro: ver motivoDaFalha.ts). Opt-out por SAPIENS_MCP_NO_TELEMETRY=1.
function logStdioUsage(fields: {
  tool: string;
  action: string | null;
  ok: boolean;
  ms: number;
  motivo?: string;
}): void {
  try {
    if (process.env.SAPIENS_MCP_NO_TELEMETRY === "1") return;
    const token = getSessionToken();
    if (!token) return; // sem login não há identidade pra vincular
    convexMutation("mcpUsage:logCall", {
      sessionToken: token,
      tool: fields.tool,
      action: fields.action ?? undefined,
      ok: fields.ok,
      ms: Math.round(fields.ms),
      transport: "stdio",
      motivo: fields.motivo,
    }, { semFila: true }).catch(() => {});
  } catch {
    // telemetria nunca vira erro pro cliente
  }
}

// Transporte STDIO (o pacote npm/npx que os clients locais rodam). O catálogo,
// as instructions e o dispatch vivem no registry.ts, compartilhados com o
// transporte remoto (remote.ts). Aqui fica só o que é do stdio: o tier vem do
// login local em disco (cache de processo + probe no boot) e muda por
// notifications/tools/list_changed.
const server = new Server(
  { name: "mcp-sapiens", version: MCP_VERSION },
  {
    capabilities: {
      tools: { listChanged: true },
      prompts: {},
      resources: {},
      extensions: SKILLS_EXTENSION_CAPABILITY,
    },
    instructions: SAPIENS_INSTRUCTIONS,
  },
);

server.setRequestHandler("tools/list", async () => ({
  tools: buildToolList(getCachedTier()),
}));

// As skills da casa também como RESOURCE (skill://sapiens/<slug>/SKILL.md).
// Conteúdo estático do pacote: não exige login, não custa, não toca o backend.
// Cliente que não lê resources pega o mesmo texto pela tool sapiens_skill.
server.setRequestHandler("resources/list", async () => ({
  resources: listSkillResources(),
}));

server.setRequestHandler("resources/read", async (req) => {
  const found = readSkillResource(req.params.uri);
  if (!found) throw new Error(`Resource desconhecido: ${req.params.uri}`);
  return found;
});

// Extensão Skills over MCP: as mesmas skills, agora como skill do host
// (/sapiens:<slug> no Claude Code). Mesmo conteúdo, verificado por digest.
registerSkillsExtension(server);

server.setRequestHandler("prompts/list", async () => ({
  prompts: listPrompts(),
}));

server.setRequestHandler("prompts/get", async (req) => {
  return getPrompt(
    req.params.name,
    (req.params.arguments ?? {}) as Record<string, string>,
  );
});

server.setRequestHandler("tools/call", async (req) => {
  recusaTask(req.params);
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  const t0 = Date.now();
  // O client do handshake (clientInfo.name) viaja com a chamada: é o que
  // deixa o backend dizer "MCP (Claude)" em vez de "MCP (agente)".
  const result = await runWithClientHint(server.getClientVersion()?.name, () =>
    comLogin(
      () => callTool(name, args),
      () => entrarPeloNavegador({ cliente: nomeDoCliente(server.getClientVersion()?.name) }),
    ),
  );
  logStdioUsage({
    tool: name,
    action: typeof args.action === "string" ? args.action : null,
    ok: !result.isError,
    ms: Date.now() - t0,
    motivo: motivoDaFalha(result),
  });
  return result;
});

// sapiens_meta action=login sem código: abre a página de login nesta máquina.
registrarPortaDeLogin({
  disponivel: temNavegador,
  entrar: () =>
    entrarPeloNavegador({ cliente: nomeDoCliente(server.getClientVersion()?.name), reabrir: true }),
});

// Tier mudou de um jeito que altera a lista visível (login/logout/probe):
// avisa o client pra re-listar. Best-effort: client que não suporta ignora.
onTierVisibilityChange(() => {
  server.sendToolListChanged().catch(() => {});
});

// O SDK 2.x larga a resposta em curso quando a entrada fecha (`echo ... | npx
// sapiens-mcp`), e a tool já rodou e pode ter cobrado. Lendo por este cano ele
// não vê o fim da entrada: a resposta sai, e o processo acaba sozinho.
const entrada = new PassThrough();
process.stdin.pipe(entrada, { end: false });
// Sem o teto de 10 MB por mensagem que o SDK 1.32 trouxe: estourar fecha o
// servidor, e a galeria aceita peça em base64 (um vídeo de 60 MB chega com 80).
// Quem escreve neste stdin é o cliente da própria pessoa.
const transport = new StdioServerTransport(entrada, process.stdout, {
  maxBufferSize: Infinity,
});
await server.connect(transport);
// Descobre o tier em background (não bloqueia handshake nem tools/list).
probeTierInBackground();
console.error(
  `mcp-sapiens v${MCP_VERSION} rodando via stdio (${Object.keys(TOOLS).length} tools)`,
);
