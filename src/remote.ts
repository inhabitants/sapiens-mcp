import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { runWithClientHint } from "./clientIdentity.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import {
  buildToolList,
  callTool,
  SAPIENS_INSTRUCTIONS,
} from "./registry.js";
import { getPrompt, listPrompts } from "./prompts.js";
import {
  buildCarrosselToolList,
  callCarrosselTool,
  CARROSSEL_INSTRUCTIONS,
  CARROSSEL_SERVER_NAME,
} from "./carrosselConnector.js";
import { motivoDaFalha } from "./motivoDaFalha.js";
import {
  listSkillResources,
  readSkillResource,
  registerSkillsExtension,
  SKILLS_EXTENSION_CAPABILITY,
} from "./skills.js";
import {
  convexMutation,
  convexQuery,
  getSessionToken,
  runWithSessionToken,
} from "./convexClient.js";
import { MCP_VERSION } from "./version.js";

/**
 * Transporte REMOTO do sapiens-mcp: streamable HTTP pelo transporte web do SDK
 * oficial, pensado pra rota /api/mcp do Next na Vercel (mas é um fetch handler
 * puro, Request -> Response, então roda e TESTA fora do Next).
 *
 * PROTEÇÃO (o endpoint fica exposto na internet; regra do dono: obrigatório
 * login VÁLIDO e saldo na conta pra usar, Sinapses ou o dólar da API):
 *   1. Rate limit in-memory por IP (todas as requests) + penalidade dedicada
 *      pra rajada de 401 (brute-force de bearer) + teto por token autenticado.
 *      Por instância serverless, sem Redis: é a primeira camada, não a única
 *      (custo/limite fino continua server-side no Convex por função).
 *   2. Sessão validada DE VERDADE contra o Convex (mcpGetMySubscription) com
 *      cache por token: inválida = erro claro, sem catálogo e sem dispatch
 *      (fail-closed). Transiente (backend fora) = erro pedindo retry.
 *   3. Saldo: conta sem saldo nas DUAS carteiras (Sinapses e o livre da API em
 *      dólar) não executa tool nenhuma exceto sapiens_meta (diagnóstico:
 *      whoami/credits/subscription/api pra pessoa entender o porquê)
 *      e sapiens_skill (as skills da casa, conteúdo estático do pacote).
 *      Admin (dono) passa sempre.
 *
 * Identidade: SEMPRE o bearer do header Authorization (o sessionToken do
 * Sapiens, que vale 90 dias e renova a cada uso, até o teto de 1 ano:
 * convex/shared/sessionTtl.ts). Cada request roda embrulhada em runWithSessionToken
 * (AsyncLocalStorage), então o getSessionToken de TODO handler resolve o token
 * daquela request (multi-tenant seguro, nunca cai no login em disco do host).
 * login/logout são bloqueados aqui: sessão remota não tem estado local.
 *
 * TELEMETRIA: toda tools/call de sessão válida loga fire-and-forget no Convex
 * (mcpUsage:logCall, identidade do próprio token) + uma linha JSON no stdout
 * (logs da Vercel). Falha de log nunca derruba a chamada.
 */

// ---------- rate limit (janela fixa, in-memory, por instância) ----------

const LIMITER_MAX_KEYS = 5000;

class WindowLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}

  /** true = dentro do limite (e consome 1); false = estourou. */
  hit(key: string): boolean {
    const now = Date.now();
    const cur = this.hits.get(key);
    if (!cur || now >= cur.reset) {
      if (this.hits.size >= LIMITER_MAX_KEYS) {
        const oldest = this.hits.keys().next().value;
        if (oldest !== undefined) this.hits.delete(oldest);
      }
      this.hits.set(key, { n: 1, reset: now + this.windowMs });
      return true;
    }
    cur.n += 1;
    return cur.n <= this.max;
  }

  /** Consulta sem consumir (pra pré-checar a penalidade de 401). */
  blocked(key: string): boolean {
    const cur = this.hits.get(key);
    return !!cur && Date.now() < cur.reset && cur.n >= this.max;
  }
}

function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return req.headers.get("x-real-ip") || "local";
}

// Métodos que respondem sem bearer quando anonymousDiscovery está ligado: o
// handshake e as listas estáticas. Nenhum toca o backend nem gera nada.
const ANONYMOUS_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
  "prompts/list",
  "resources/list",
  "skills/list",
]);

/**
 * Mensagens por lote JSON-RPC. O rate limit conta request, e o tools/list
 * responde ~230 KB: sem este teto, um POST anônimo de 15 KB pedia 300 listas e
 * levava 69 MB (24/12/2026).
 */
const LOTE_MAX = 10;
/** Corpo de quem chega sem bearer: o handshake e as listas cabem folgados. */
const CORPO_ANONIMO_MAX = 64 * 1024;
/** O teto da Vercel. Fora dela, é a leitura que para aqui (GHSA-f897-62hf-6gxq). */
const CORPO_MAX = 4.5 * 1024 * 1024;

/**
 * Itens de lista mais chaves de objeto num corpo só. O SDK valida o pedido ANTES
 * da nossa checagem de sessão, e até a 1.31 guardava um erro por item
 * (GHSA-46jr-4wx8-v453): com token inventado, 3 MB de ícones no initialize
 * pediam 2,7 GB de memória (24/12/2026). A 1.32 para em 10 erros por lista; o
 * teto fica como segunda porta. A maior aula da casa tem uns 800.
 */
const ITENS_MAX = 10_000;

function passaDeItens(corpo: unknown): boolean {
  let itens = 0;
  const pilha = [corpo];
  while (pilha.length > 0) {
    const atual = pilha.pop();
    if (!atual || typeof atual !== "object") continue;
    const filhos: unknown[] = Array.isArray(atual) ? atual : Object.values(atual);
    itens += filhos.length;
    if (itens > ITENS_MAX) return true;
    for (const filho of filhos) if (filho && typeof filho === "object") pilha.push(filho);
  }
  return false;
}

/** O corpo de um POST. `json` fica undefined quando ele não é JSON ou a leitura caiu no meio. */
type Corpo = { bytes: number; json: unknown };

/** Lê uma vez só e para no teto (null). Sem cancelar o stream: cancelar derruba a conexão antes do 413 sair. */
async function leCorpo(req: Request): Promise<Corpo | null> {
  if (Number(req.headers.get("content-length")) > CORPO_MAX) return null;
  const pedacos: Uint8Array[] = [];
  let bytes = 0;
  try {
    for await (const pedaco of req.body?.values({ preventCancel: true }) ?? []) {
      bytes += pedaco.byteLength;
      if (bytes > CORPO_MAX) return null;
      pedacos.push(pedaco);
    }
    // TextDecoder e não Buffer.toString: ele tira o BOM, que o JSON.parse recusa.
    return { bytes, json: JSON.parse(new TextDecoder().decode(Buffer.concat(pedacos))) };
  } catch {
    return { bytes, json: undefined };
  }
}

/** Por que o corpo não chega à biblioteca, ou null. */
function motivoDaRecusa(corpo: unknown): string | null {
  if (Array.isArray(corpo) && corpo.length > LOTE_MAX) {
    return `Lote grande demais: no máximo ${LOTE_MAX} mensagens por request.`;
  }
  return passaDeItens(corpo) ? `Pedido grande demais: no máximo ${ITENS_MAX} itens por request.` : null;
}

function rpcErro(status: number, code: number, message: string, headers?: Record<string, string>): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers });
}

/** POST sem Authorization cujas mensagens JSON-RPC são todas de descoberta. */
function isAnonymousDiscovery(req: Request, { bytes, json }: Corpo): boolean {
  if (req.headers.has("authorization") || bytes > CORPO_ANONIMO_MAX) return false;
  const msgs: any[] = Array.isArray(json) ? json : [json];
  return (
    msgs.length > 0 &&
    msgs.every((m) => typeof m?.method === "string" && ANONYMOUS_METHODS.has(m.method))
  );
}

/**
 * O bearer da request. Aqui só a forma, sem rede: a validação de VERDADE
 * acontece por request contra o Convex (resolveRemoteSession) e por função
 * (requireMcpUser).
 */
function bearerDe(req: Request): string | undefined {
  const [tipo, token] = (req.headers.get("authorization") ?? "").split(" ");
  return tipo?.toLowerCase() === "bearer" && token && token.length >= 9 ? token : undefined;
}

function tooMany(msg: string): Response {
  return new Response(
    JSON.stringify({ error: "rate_limited", message: msg }),
    {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "60" },
    },
  );
}

// ---------- sessão remota (validação real + cache por token) ----------

type RemoteSession =
  | { status: "valid"; tier: "admin" | "user"; balance: number; apiLivreUsd: number }
  | { status: "invalid"; reason: string }
  | { status: "unknown" };

const SESSION_CACHE_MAX = 2000;
const TTL_VALID_MS = 5 * 60 * 1000; // saldo/tier podem mudar; 5 min de frescor
const TTL_INVALID_MS = 60 * 1000; // não martela o Convex com token podre
const TTL_UNKNOWN_MS = 15 * 1000; // transiente: tenta de novo logo

const sessionCache = new Map<string, { s: RemoteSession; exp: number }>();

function cacheSession(token: string, s: RemoteSession, ttl: number): RemoteSession {
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    const oldest = sessionCache.keys().next().value;
    if (oldest !== undefined) sessionCache.delete(oldest);
  }
  sessionCache.set(token, { s, exp: Date.now() + ttl });
  return s;
}

async function resolveRemoteSession(token: string): Promise<RemoteSession> {
  const hit = sessionCache.get(token);
  if (hit && hit.exp > Date.now()) return hit.s;
  try {
    const sub: any = await convexQuery("mcpExtras:mcpGetMySubscription", {
      sessionToken: token,
    });
    if (sub?.user) {
      return cacheSession(
        token,
        {
          status: "valid",
          tier: sub.user.isAdmin ? "admin" : "user",
          balance: typeof sub.balance?.total === "number" ? sub.balance.total : 0,
          // O livre da API em dólar (campo aditivo do backend; deploy velho não manda = 0).
          apiLivreUsd: typeof sub.apiLivreUsd === "number" ? sub.apiLivreUsd : 0,
        },
        TTL_VALID_MS,
      );
    }
    return cacheSession(token, { status: "unknown" }, TTL_UNKNOWN_MS);
  } catch (e: any) {
    // ConvexError de aplicação (token inválido/expirado) vem com .data; erro
    // de rede/timeout vem sem. Só o primeiro é veredito; o resto é transiente.
    if (e?.data) {
      return cacheSession(
        token,
        { status: "invalid", reason: String(e.data) },
        TTL_INVALID_MS,
      );
    }
    return cacheSession(token, { status: "unknown" }, TTL_UNKNOWN_MS);
  }
}

function isErrorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

const MSG_INVALID = (reason: string) =>
  `Erro: sessão remota recusada (${reason}). O header Authorization precisa de um sessionToken ` +
  "VÁLIDO do Sapiens. Gere um novo acesso em sapiensinteticos.com/conectar-claude e atualize a " +
  "config da conexão.";

const MSG_UNKNOWN =
  "Erro: não consegui validar a sessão agora (backend indisponível?). Tente de novo em instantes.";

const MSG_NO_BALANCE =
  "Erro: sua conta está sem saldo nas duas carteiras, e o acesso remoto pede saldo em uma delas. " +
  "Recarregue Sinapses em sapiensinteticos.com ou ponha saldo em dólar na API (cartão ou " +
  "stablecoin) em sapiensinteticos.com/dashboard/developers#api, e tente de novo. sapiens_meta " +
  "(whoami/credits/subscription/api) segue liberada pra você conferir a conta.";

function remoteSessionError(action: string) {
  return isErrorResult(
    `Erro: action=${action} não existe na conexão remota. A sessão aqui vem do header ` +
      "Authorization (Bearer <sessionToken>) configurado no seu cliente MCP, não de um " +
      "login local. Pra trocar de conta, troque o token na config da conexão " +
      "(gere acesso em sapiensinteticos.com/conectar-claude).",
  );
}

// ---------- telemetria (fire-and-forget, nunca derruba a chamada) ----------

/** Nome de tool ou de action. O que o agente inventou no lugar não vai pro log. */
const NOME = /^[\w-]{1,64}$/;

function logUsage(fields: {
  tool: string;
  action: string | null;
  ok: boolean;
  ms: number;
  tier: string;
  token: string;
  /** Código da falha (motivoDaFalha.ts); ausente quando deu certo. */
  motivo?: string;
}): Promise<void> {
  const tool = NOME.test(fields.tool) ? fields.tool : "desconhecida";
  const action = fields.action === null || NOME.test(fields.action) ? fields.action : "invalida";
  // Linha estruturada pros logs da Vercel (sem token, nunca).
  console.log(
    JSON.stringify({
      src: "sapiens-mcp-remote",
      v: MCP_VERSION,
      tool,
      action,
      ok: fields.ok,
      ms: fields.ms,
      tier: fields.tier,
      motivo: fields.motivo,
    }),
  );
  // Registro por usuário no Convex (identidade do próprio token; requireMcpUser
  // no servidor). Se a função ainda não existir no deploy, falha em silêncio.
  return convexMutation("mcpUsage:logCall", {
    sessionToken: fields.token,
    tool,
    action: action ?? undefined,
    ok: fields.ok,
    ms: Math.round(fields.ms),
    transport: "remote",
    motivo: fields.motivo,
  }, { semFila: true }).catch(() => {});
}

// ---------- o conector do carrossel (superfície enxuta do diretório) ----------

const MSG_CARROSSEL_INVALID =
  "Error: your Sint.fyi session is no longer valid. Disconnect and connect the Sint.fyi Carousel connector again in Claude's settings.";

/**
 * A superfície "carrossel" (carrosselConnector.ts): só as tools grátis do
 * carrossel, sem prompts e sem resources. Sessão válida continua obrigatória
 * (é a conta da pessoa que guarda o carrossel), mas o gate de SALDO não vale:
 * nada aqui cobra, e quem chega pelo diretório pode ter conta zerada.
 */
function carrosselServer(): Server {
  const s = new Server(
    { name: CARROSSEL_SERVER_NAME, version: MCP_VERSION },
    { capabilities: { tools: {} }, instructions: CARROSSEL_INSTRUCTIONS },
  );

  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: buildCarrosselToolList(),
  }));

  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const token = getSessionToken();
    const session = await resolveRemoteSession(token);
    if (session.status === "invalid") {
      return isErrorResult(MSG_CARROSSEL_INVALID);
    }
    if (session.status === "unknown") {
      return isErrorResult(
        "Error: could not check your session right now. Try again in a moment.",
      );
    }
    const t0 = Date.now();
    const result = await callCarrosselTool(name, args);
    logUsage({
      tool: name,
      action: null,
      ok: !result.isError,
      ms: Date.now() - t0,
      tier: session.tier,
      token,
      motivo: motivoDaFalha(result),
    });
    return result;
  });
  return s;
}

// ---------- o servidor MCP (registry compartilhado com o stdio) ----------

function sapiensServer(): Server {
  // O Server de baixo nível, como no stdio: paridade exata (mesmo registry, mesmo
  // dispatch), sem redeclarar tool a tool. O McpServer não serve: desde a 1.32 ele
  // registra por conta própria o que a capability declara, e o initialize mudaria.
  const s = new Server(
    { name: "mcp-sapiens", version: MCP_VERSION },
    {
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
        extensions: SKILLS_EXTENSION_CAPABILITY,
      },
      instructions: SAPIENS_INSTRUCTIONS,
    },
  );

  s.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
    // Descoberta anônima (ver anonymousDiscovery): sem bearer não há sessão a
    // resolver, e o getSessionToken cairia no login em disco do host. Quem
    // ainda não logou vê o catálogo de membro.
    if (!extra.authInfo?.token) {
      return { tools: buildToolList("user", "remote") };
    }
    const session = await resolveRemoteSession(getSessionToken());
    if (session.status === "invalid") {
      throw new Error(MSG_INVALID(session.reason));
    }
    // Transiente: serve o catálogo cheio (o gate de verdade é no tools/call).
    const tier = session.status === "valid" ? session.tier : null;
    return { tools: buildToolList(tier, "remote") };
  });

  s.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: listPrompts(),
  }));

  // Skills da casa como resource, em paridade com o stdio. Conteúdo estático do
  // pacote: sem backend, sem custo, e de propósito FORA do gate de saldo (quem
  // ficou sem Sinapse ainda consegue ler como a casa funciona).
  s.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: listSkillResources(),
  }));

  s.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const found = readSkillResource(req.params.uri);
    if (!found) throw new Error(`Resource desconhecido: ${req.params.uri}`);
    return found;
  });

  // Extensão Skills over MCP, em paridade com o stdio (ver index.ts).
  registerSkillsExtension(s);

  s.setRequestHandler(GetPromptRequestSchema, async (req) =>
    getPrompt(
      req.params.name,
      (req.params.arguments ?? {}) as Record<string, string>,
    ),
  );

  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const token = getSessionToken();
    const action = typeof args.action === "string" ? args.action : null;

    // login/logout mexem no store em disco do HOST: sem sentido (e errado) num
    // servidor multi-tenant. A identidade remota é o bearer, ponto.
    if (
      name === "sapiens_meta" &&
      (args.action === "login" || args.action === "logout")
    ) {
      return remoteSessionError(String(args.action));
    }

    // O gate do dono: login válido + saldo na conta pra executar qualquer
    // coisa, em Sinapses ou no livre da API em dólar (as duas carteiras são da
    // mesma conta, e a peça paga em dólar também sai daqui). Duas tools ficam
    // de fora do gate de saldo: sapiens_meta (é como a pessoa DESCOBRE que está
    // sem saldo) e sapiens_skill (documentação estática, não toca o backend nem
    // gera nada). Admin passa sempre.
    const session = await resolveRemoteSession(token);
    if (session.status === "invalid") {
      return isErrorResult(MSG_INVALID(session.reason));
    }
    if (session.status === "unknown") {
      return isErrorResult(MSG_UNKNOWN);
    }
    if (
      session.tier !== "admin" &&
      session.balance <= 0 &&
      session.apiLivreUsd <= 0 &&
      name !== "sapiens_meta" &&
      name !== "sapiens_skill"
    ) {
      // Barrada na porta também conta: é a falha que diz quem quis usar e não pôde.
      // Com await porque aqui a resposta sai na hora, e a Vercel pode congelar a
      // função antes de o registro chegar.
      await logUsage({ tool: name, action, ok: false, ms: 0, tier: session.tier, token, motivo: "sem_saldo" });
      return isErrorResult(MSG_NO_BALANCE);
    }

    const t0 = Date.now();
    const result = await callTool(name, args);
    logUsage({
      tool: name,
      action,
      ok: !result.isError,
      ms: Date.now() - t0,
      tier: session.tier,
      token,
      motivo: motivoDaFalha(result),
    });
    return result;
  });
  return s;
}

// ---------- o transporte (streamable HTTP, sem sessão) ----------

/**
 * Um Server e um transporte novos por POST: nada fica guardado entre um pedido e
 * outro. A resposta sai em SSE, sem o keep-alive que a 1.32 manda por padrão a
 * cada 15 s: é o que os clientes conectados já recebem.
 */
async function responde(
  req: Request,
  corpo: unknown,
  server: Server,
  token?: string,
): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    keepAliveMs: 0,
  });
  await server.connect(transport);
  return transport.handleRequest(req, {
    // Sem sessão, cancelar só alcança o próprio lote, e o SDK não responde o que
    // foi cancelado: a resposta nunca fecharia.
    parsedBody: Array.isArray(corpo)
      ? corpo.filter((m) => m?.method !== "notifications/cancelled")
      : corpo,
    authInfo: token ? { token, clientId: "sapiens-remote", scopes: [] } : undefined,
  });
}

export type SapiensRemoteOptions = {
  /** basePath da rota (ex: "/api/mcp" pra app/api/mcp/[transport]/route.js): o endpoint vira basePath + "/mcp". */
  basePath?: string;
  /**
   * Endpoint exato do streamable HTTP, no lugar do basePath (ex:
   * "/api/mcp/carrossel" pra uma rota estática). Um dos dois é obrigatório.
   */
  endpoint?: string;
  /**
   * Qual catálogo servir. "full" (default): o sapiens-mcp inteiro. "carrossel":
   * o conector enxuto do diretório (carrosselConnector.ts), sem gate de saldo.
   */
  surface?: "full" | "carrossel";
  /**
   * OAuth discovery (RFC 9728). Quando setados, o 401 sai com o header
   * WWW-Authenticate apontando pro Protected Resource Metadata, o que habilita
   * o "Adicionar ao Claude em 1 clique" (o claude.ai web e o Claude Desktop só
   * conectam a MCP remoto via OAuth). `resourceMetadataPath` = path do PRM;
   * `resourceUrl` = origin público (evita depender de proxy headers na Vercel).
   * Sem eles, o transporte segue só com bearer estático (Claude Code/Cursor).
   */
  resourceMetadataPath?: string;
  resourceUrl?: string;
  /**
   * Responde initialize, ping e as listas (tools, prompts, resources) sem
   * bearer, como a spec MCP permite: diretório e agente veem o que o servidor
   * faz antes do login. Qualquer outro método (tools/call em diante) segue no
   * 401 que puxa o OAuth. Default false: o claude.ai começa o OAuth pelo 401 do
   * initialize, e ligar isto depende de ele também começar pelo 401 do
   * tools/call.
   */
  anonymousDiscovery?: boolean;
  /** Tetos do rate limit por minuto (in-memory, por instância). */
  limits?: {
    /** Toda request, por IP. Default 120/min. */
    perIpPerMin?: number;
    /** Respostas 401 (bearer ruim), por IP: freia brute-force. Default 20/min. */
    authFailPerMin?: number;
    /** Requests autenticadas, por token. Default 240/min. */
    perTokenPerMin?: number;
  };
};

/**
 * Cria o fetch handler (Request -> Response) do MCP remoto. Exporte como
 * GET/POST/DELETE numa rota Next, ou sirva com qualquer runtime que fale
 * fetch. É streamable HTTP puro em <basePath>/mcp; o transporte SSE legado não
 * existe aqui.
 */
export function createSapiensRemoteHandler(
  opts: SapiensRemoteOptions,
): (req: Request) => Promise<Response> {
  const limits = {
    perIpPerMin: opts.limits?.perIpPerMin ?? 120,
    authFailPerMin: opts.limits?.authFailPerMin ?? 20,
    perTokenPerMin: opts.limits?.perTokenPerMin ?? 240,
  };
  const ipLimiter = new WindowLimiter(limits.perIpPerMin, 60_000);
  const authFailLimiter = new WindowLimiter(limits.authFailPerMin, 60_000);
  const tokenLimiter = new WindowLimiter(limits.perTokenPerMin, 60_000);

  if (!opts.basePath && !opts.endpoint) {
    throw new Error("createSapiensRemoteHandler: passe basePath ou endpoint.");
  }
  const endpoint = opts.endpoint || `${opts.basePath!.replace(/\/$/, "")}/mcp`;
  const criaServer = opts.surface === "carrossel" ? carrosselServer : sapiensServer;

  // O 401 que habilita o discovery OAuth (RFC 9728) quando o app configura o PRM.
  // O access_token é o mesmo sessionToken bearer (o OAuth só o emite).
  const semLogin = (req: Request): Response => {
    const prm =
      (opts.resourceUrl ?? new URL(req.url).origin) +
      (opts.resourceMetadataPath ?? "/.well-known/oauth-protected-resource");
    const erro = { error: "invalid_token", error_description: "No authorization provided" };
    return Response.json(erro, {
      status: 401,
      headers: {
        "www-authenticate": `Bearer error="${erro.error}", error_description="${erro.error_description}", resource_metadata="${prm}"`,
      },
    });
  };

  return async (req: Request): Promise<Response> => {
    const ip = clientIp(req);
    if (!ipLimiter.hit(ip)) {
      return tooMany("Muitas requisições desse IP num minuto.");
    }
    if (authFailLimiter.blocked(ip)) {
      return tooMany(
        "Muitas tentativas de autenticação inválidas desse IP. Espere um minuto.",
      );
    }

    const corpo = req.method === "POST" ? await leCorpo(req) : undefined;
    if (corpo === null) return rpcErro(413, -32600, "Corpo grande demais: no máximo 4,5 MB por request.");
    const motivo = motivoDaRecusa(corpo?.json);
    if (motivo) return rpcErro(400, -32600, motivo);

    const token = bearerDe(req);
    if (!token && !(opts.anonymousDiscovery && corpo && isAnonymousDiscovery(req, corpo))) {
      authFailLimiter.hit(ip);
      return semLogin(req);
    }
    if (token && !tokenLimiter.hit(token)) {
      return tooMany(
        "Muitas requisições dessa sessão num minuto. Espere um pouco e tente de novo.",
      );
    }

    if (new URL(req.url).pathname !== endpoint) return new Response("Not found", { status: 404 });
    if (!corpo) return rpcErro(405, -32000, "Method not allowed.", { allow: "POST" });
    if (corpo.json === undefined) return rpcErro(400, -32700, "Parse error: Invalid JSON");
    if (!token) return responde(req, corpo.json, criaServer());

    // TODO o processamento da request roda no contexto do token: é daí que o
    // getSessionToken de cada handler resolve. Stateless: o initialize não fica
    // entre requests, então a pista do client aqui é o User-Agent (prefixo "ua:"
    // avisa o backend que é pista, não nome).
    const ua = req.headers.get("user-agent") ?? undefined;
    return runWithSessionToken(token, () =>
      runWithClientHint(ua ? `ua:${ua}` : undefined, () =>
        responde(req, corpo.json, criaServer(), token),
      ),
    );
  };
}
