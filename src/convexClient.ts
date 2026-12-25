import { ConvexHttpClient } from "convex/browser";
import { ZodError } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { COMO_GERAR_CODIGO } from "./portaDeLogin.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve a raiz do monorepo a partir do diretório do MCP build (dist).
 * dist/convexClient.js está em tools/mcp-sapiens/dist, então 3 níveis acima
 * dá no root do monorepo.
 */
function repoRoot(): string {
  return path.resolve(__dirname, "..", "..", "..");
}

/**
 * Carrega .env.local de vários lugares conhecidos sem sobrescrever vars já
 * setadas (.mcp.json env tem prioridade). Ordem é importante: variáveis do
 * primeiro arquivo encontrado ganham, próximos arquivos só adicionam keys
 * que ainda não existem.
 */
function loadLocalEnv() {
  const candidates = [
    // 1. .env.local do MCP (legado, ainda primário)
    path.resolve(__dirname, "..", ".env.local"),
    // 2. .env.local global do monorepo
    path.resolve(repoRoot(), ".env.local"),
    // 3. .env do monorepo
    path.resolve(repoRoot(), ".env"),
    // 4. apps/sapiens .env.local (compartilha NEXT_PUBLIC_CONVEX_URL)
    path.resolve(repoRoot(), "apps", "sapiens", ".env.local"),
    path.resolve(repoRoot(), "apps", "sapiens", ".env"),
  ];
  // turbopackIgnore: o remoto (/api/mcp no site) importa este arquivo, e sem o
  // comentário o Turbopack empacota o apps/sapiens inteiro naquela função. Na
  // Vercel nenhum desses .env existe; o env vem do projeto.
  for (const p of candidates) {
    if (fs.existsSync(/*turbopackIgnore: true*/ p)) {
      const content = fs.readFileSync(/*turbopackIgnore: true*/ p, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (m && !process.env[m[1]]) {
          let val = m[2];
          if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
          process.env[m[1]] = val;
        }
      }
    }
  }
}
// Override de identidade INJETADO pelo processo pai (ex: o house-hermes spawna o
// MCP com SAPIENS_SESSION_TOKEN = o token da daemon daquela conversa). Capturado
// AQUI, ANTES do loadLocalEnv, de propósito: só vale um token vindo do env REAL
// do spawn, não um que caísse de um .env.local (que reviveria o bug do token
// velho sombrando login). Ver getSessionToken.
const INJECTED_SESSION_TOKEN = process.env.SAPIENS_SESSION_TOKEN;

loadLocalEnv();

/**
 * Lê session token do plugin Claude Code (state local). Esse arquivo é criado
 * pela skill `/sapiens:login` e é fonte alternativa pro token. MCP env.local
 * continua tendo prioridade pra retrocompat com setups antigos.
 */
function readPluginSessionToken(): string | null {
  const candidates = [
    path.resolve(repoRoot(), ".claude-plugin", ".local", "session.json"),
    path.resolve(repoRoot(), ".claude-plugin", "session.local.json"),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(/*turbopackIgnore: true*/ p)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ p, "utf8")) as {
        sessionToken?: string;
        expiresAt?: number;
      };
      if (raw?.sessionToken && raw.sessionToken.length > 8) {
        if (raw.expiresAt && Date.now() > raw.expiresAt) {
          continue;
        }
        return raw.sessionToken;
      }
    } catch {
      // arquivo corrompido, ignora
    }
  }
  return null;
}

// URL do Convex de produção do Sapiens. É valor público (NEXT_PUBLIC_*), então
// vem embutido como default pra instalação via npm funcionar sem configurar nada.
// Override por env (CONVEX_URL) continua valendo pra dev/staging.
//
// CONVEX-URL-MIGRATION: artefato DISTRIBUÍDO (pacote npm `sapiens-mcp`, já
// publicado). Trocado no corte EU->US de 2026-09-03 (kindred-ptarmigan-184, US
// East). Quem instalou precisa atualizar. Ver docs/infra/migracao-convex-eu-us.md
const DEFAULT_CONVEX_URL = "https://kindred-ptarmigan-184.convex.cloud";

let _client: ConvexHttpClient | null = null;

export function getConvex(): ConvexHttpClient {
  if (_client) return _client;
  const url =
    process.env.CONVEX_URL ||
    process.env.NEXT_PUBLIC_CONVEX_URL ||
    DEFAULT_CONVEX_URL;
  _client = new ConvexHttpClient(url);
  return _client;
}

// ============================================
// Sessão salva pelo login do próprio MCP (sapiens_meta action=login).
// Caminho canônico pra instalação via npm: ~/.sapiens-mcp/session.json.
// ============================================
function sessionStorePath(): string {
  return path.resolve(os.homedir(), ".sapiens-mcp", "session.json");
}

// Espelho local da validade do servidor (shared/sessionTtl.ts): 90 dias em
// janela deslizante. Só serve pra não mandar um token obviamente morto pro
// backend; a validade REAL é sempre a da row no Convex, e cada uso empurra ela
// pra frente (ver touchSession abaixo, que regrava este arquivo com o novo
// expiresAt quando o servidor renova).
const LOCAL_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export function saveSessionToken(
  token: string,
  expiresAtOverride?: number,
): { path: string; expiresAt: number } {
  const file = sessionStorePath();
  // mode 0700/0600: o arquivo guarda um bearer de 90 dias. Sem isto, em POSIX o
  // dir sai 0755 e o arquivo 0644 (world-readable) — num host compartilhado (a
  // VPS da Helen) outro usuário local leria o token e assumiria a conta. mode só
  // aplica na CRIAÇÃO, então o chmod explícito cobre o caso de reescrever um
  // arquivo já existente 0644. No Windows chmod é no-op benigno (try/catch).
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const expiresAt = expiresAtOverride ?? Date.now() + LOCAL_SESSION_TTL_MS;
  fs.writeFileSync(
    file,
    JSON.stringify({ sessionToken: token, expiresAt }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows/ACL: chmod pode não aplicar; o alvo real é o POSIX da VPS.
  }
  return { path: file, expiresAt };
}

export function clearSessionToken(): boolean {
  try {
    const file = sessionStorePath();
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      return true;
    }
  } catch {
    // ignora
  }
  return false;
}

function readStoredSessionToken(): string | null {
  try {
    const file = sessionStorePath();
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
      sessionToken?: string;
      expiresAt?: number;
    };
    if (raw?.sessionToken && raw.sessionToken.length > 8) {
      if (raw.expiresAt && Date.now() > raw.expiresAt) return null;
      return raw.sessionToken;
    }
  } catch {
    // arquivo corrompido, ignora
  }
  return null;
}

// Token POR REQUEST (transporte remoto): o handler HTTP embrulha cada chamada
// em runWithSessionToken(bearer, ...) e o getSessionToken resolve DESTE
// contexto antes de qualquer fonte global. É o que torna o processo remoto
// multi-tenant seguro: duas requests concorrentes nunca enxergam o token uma
// da outra (AsyncLocalStorage isola por cadeia async), e nenhuma request cai
// no login em disco do host. No stdio o contexto nunca é setado: zero mudança.
const requestTokenContext = new AsyncLocalStorage<string>();

export function runWithSessionToken<T>(token: string, fn: () => T): T {
  return requestTokenContext.run(token, fn);
}

/**
 * True quando a chamada corre dentro do transporte REMOTO (streamable HTTP):
 * cada request remota roda embrulhada em runWithSessionToken, então o
 * AsyncLocalStorage tem valor. No stdio (processo local, na máquina do dono do
 * token) o contexto NUNCA é setado. É o sinal confiável pra recusar operações
 * que tocam o disco do HOST (ex: ler um arquivo local pra usar como frame de
 * vídeo): no servidor multi-tenant da Vercel, um caminho arbitrário seria
 * leitura de arquivo do próprio servidor, nunca do PC do usuário.
 */
export function isRemoteContext(): boolean {
  return requestTokenContext.getStore() !== undefined;
}

/**
 * Falta conta neste MCP. Classe própria porque quem está na máquina da pessoa
 * responde abrindo o login (loginNavegador.ts, comLogin), e isso não pode
 * depender do texto da frase.
 */
export class SemContaError extends Error {
  override name = "SemContaError";
  constructor(antes = "Conta Sapiens não conectada.") {
    super(
      `${antes} Rode sapiens_meta action=login: a página de login abre no navegador, a pessoa autoriza e ` +
        `pronto, sem código. Máquina sem navegador: ${COMO_GERAR_CODIGO}.`,
    );
  }
}

export function getSessionToken(): string {
  // Prioridade -1: token da REQUEST (transporte remoto, ver acima). Vence tudo:
  // identidade no remoto é sempre do bearer, nunca do estado do host.
  const fromRequest = requestTokenContext.getStore();
  if (fromRequest && fromRequest.length > 8) {
    return fromRequest;
  }
  // Prioridade 0: token INJETADO pelo processo pai (SAPIENS_SESSION_TOKEN no env
  // do spawn). É o mecanismo do house-hermes pra rodar o MCP na conta de UMA
  // daemon específica por conversa, sem depender do login em disco da máquina.
  // Capturado antes do loadLocalEnv (ver topo do arquivo), então só um env real
  // conta, nunca um .env.local. Vence tudo de propósito: é escolha explícita.
  if (INJECTED_SESSION_TOKEN && INJECTED_SESSION_TOKEN.length > 8) {
    return INJECTED_SESSION_TOKEN;
  }
  // Ordem de prioridade (mudou em v1.9.1 — ver POR QUE abaixo):
  //   1. store local do login do MCP (~/.sapiens-mcp/session.json) — o que
  //      `sapiens_meta action=login` acabou de salvar. Fonte canônica.
  //   2. state do plugin Claude Code (monorepo, /sapiens:login).
  //   3. env var SAPIENS_DESKTOP_SESSION_TOKEN (.env.local / config do MCP) —
  //      fallback pra setups headless/CI que nunca rodaram login interativo.
  //
  // POR QUE login (disco) vem ANTES do env: até a v1.9.0 o env tinha prioridade
  // 1, então um token VELHO em .env.local sombreava um login fresco. O `/login`
  // dizia "conectado" (ele usa o token recém-redimido direto), mas todas as
  // outras chamadas pegavam o token velho do env e estouravam "sessionToken
  // inválido" — que, sem o fix do describeError, aparecia como "Server Error"
  // opaco. Resultado: login parecia funcionar e nada mais funcionava. Agora um
  // login fresco sempre vence. Pra forçar o env explicitamente (caso raro),
  // rode `sapiens_meta action=logout` (limpa o store em disco) e o fallback de
  // env volta a valer.
  const fromStore = readStoredSessionToken();
  if (fromStore) {
    return fromStore;
  }
  const fromPlugin = readPluginSessionToken();
  if (fromPlugin) {
    return fromPlugin;
  }
  const fromEnv = process.env.SAPIENS_DESKTOP_SESSION_TOKEN;
  if (fromEnv && fromEnv !== "PASTE_HERE_AFTER_RUNNING_auth.mjs") {
    return fromEnv;
  }
  throw new SemContaError();
}

/**
 * Extrai a mensagem ÚTIL de um erro do Convex.
 *
 * O ConvexHttpClient embrulha qualquer throw do servidor num Error cujo
 * `.message` é o opaco "[Request ID: xxx] Server Error". Pra um ConvexError
 * (os throws "de aplicação" — token inválido/expirado, rate limit, saldo
 * insuficiente, item não encontrado, etc.) a mensagem real fica em `.data`.
 *
 * Sem isso, TODO erro de aplicação virava "Server Error" e era impossível
 * diagnosticar (um token expirado parecia uma queda de backend). Preferimos
 * `.data` quando existe; senão caímos no `.message`. Fonte única usada tanto
 * pelo handler global (index.ts) quanto pelos catches locais (ex: meta health).
 */
export function describeConvexError(e: any): string {
  // Erro de validação de argumento (schema.parse no dispatch): sem isto o
  // ZodError caía cru (e.message = dump JSON das issues). Vira uma linha
  // legível e acionável pro modelo refazer a chamada com o campo certo.
  if (e instanceof ZodError) {
    const parts = e.issues.map((i) => {
      const at = i.path.length ? i.path.join(".") : "(raiz)";
      return `${at}: ${i.message}`;
    });
    return `Argumentos inválidos: ${parts.join("; ")}`;
  }
  const data = e?.data;
  if (typeof data === "string" && data.trim()) return data;
  if (data && typeof data === "object") {
    if (typeof data.message === "string" && data.message.trim()) {
      return data.message;
    }
    try {
      return JSON.stringify(data);
    } catch {
      /* cai no message abaixo */
    }
  }
  return e?.message ?? String(e);
}

// Teto de tempo por chamada ao Convex. O ConvexHttpClient não aceita
// AbortSignal em query/mutation/action, então o bound prático é um race contra
// um timer. Sem isto, um backend pendurado deixa a chamada MCP presa até o
// timeout do host, sem erro claro, ruim numa sessão que acabou de mandar
// debitar Sinapses e não sabe se caiu. NÃO há retry/backoff de propósito:
// chamadas não-idempotentes (cobrança) não podem re-disparar às cegas.
// Default 120s (era 30s): geração síncrona (imagem pesada, artigo, mega-gráfico,
// carrossel) leva de 30 a 90s e estourava o teto de 30s, voltando 'Timeout' pro
// cliente MESMO tendo gerado e COBRADO. 120s cobre esses casos; render de vídeo
// (minutos) ainda precisa do fluxo assíncrono. Override por env pra outro teto.
const CONVEX_TIMEOUT_MS = Number(process.env.SAPIENS_CONVEX_TIMEOUT_MS) || 120000;

/** O fim da mensagem quando quem chama não diz onde o resultado cai. */
const ONDE_CONFERIR_GENERICO =
  "Espere alguns minutos e leia o estado real por uma leitura (o `get`/`list`/`status` do mesmo tool) antes de decidir.";

/**
 * A mensagem do Timeout. `ondeConferir` troca a frase genérica pela leitura
 * certa daquele tool: o "status do mesmo tool" não existe em todo tool, e o
 * agente que seguia a frase genérica no sapiens_image caía na galeria, que não
 * mostra peça ainda gerando, e repetia a cobrança.
 */
export function mensagemDeTimeout(label: string, ondeConferir?: string): string {
  return (
    `Timeout: o backend Sapiens não respondeu em ${Math.round(
      CONVEX_TIMEOUT_MS / 1000,
    )}s (${label}). Isto é o CLIENTE desistindo de esperar, não a ` +
    `operação morrendo: ela segue rodando no servidor e, se cobra ` +
    `Sinapses, JÁ cobrou. NÃO repita a chamada: repetir gera e cobra ` +
    `de novo. ${ondeConferir ?? ONDE_CONFERIR_GENERICO}`
  );
}

function withTimeout<T>(p: Promise<T>, label: string, ondeConferir?: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(mensagemDeTimeout(label, ondeConferir)));
    }, CONVEX_TIMEOUT_MS);
  });
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    timeout,
  ]) as Promise<T>;
}

export async function convexQuery<T = any>(
  fnPath: string,
  args: Record<string, any>,
): Promise<T> {
  const client = getConvex();
  return (await withTimeout(client.query(fnPath as any, args), `query ${fnPath}`)) as T;
}

export async function convexMutation<T = any>(
  fnPath: string,
  args: Record<string, any>,
  // O cliente é um por processo e enfileira mutation em série. `semFila` tira a
  // telemetria dessa fila: sem ela, o lote de uma conta segura a chamada de outra.
  opts: { semFila?: boolean } = {},
): Promise<T> {
  const client = getConvex();
  const pedido = opts.semFila
    ? client.mutation(fnPath as any, args, { skipQueue: true })
    : client.mutation(fnPath as any, args);
  return (await withTimeout(pedido, `mutation ${fnPath}`)) as T;
}

// ============================================
// Renovação da chave por USO (janela deslizante do servidor).
//
// A validade da conexão são 90 dias que andam pra frente a cada uso, mas quem
// empurra é o backend, e ele só sabe que a conexão está viva se alguém bater na
// porta. Este é o batidor: uma chamada barata por hora por token, best-effort
// (falhou, não atrapalha nada), e é ela que também alimenta o "último uso" da
// tela de conexões em /conectar-claude. Sem isso, quem opera todo dia era
// deslogado no aniversário do login.
//
// No stdio, quando o servidor renova, o store em disco é regravado com o novo
// expiresAt (senão o espelho local venceria antes da chave de verdade). No
// remoto não se toca em disco: o token é do request, não do host.
// ============================================
const TOUCH_EVERY_MS = 60 * 60 * 1000;
const touchedAt = new Map<string, number>();

export async function touchSession(token: string): Promise<void> {
  if (!token || token.length < 8) return;
  const now = Date.now();
  if (now - (touchedAt.get(token) ?? 0) < TOUCH_EVERY_MS) return;
  if (touchedAt.size > 2000) touchedAt.clear(); // processo remoto de vida longa
  touchedAt.set(token, now);
  try {
    const r: any = await convexMutation("desktopAuth:touchDesktopSession", {
      sessionToken: token,
    });
    if (
      r?.renewed &&
      typeof r.expiresAt === "number" &&
      !isRemoteContext() &&
      readStoredSessionToken() === token
    ) {
      saveSessionToken(token, r.expiresAt);
    }
  } catch {
    // best-effort: renovar é conforto, não pré-requisito da chamada em curso
  }
}

export async function convexAction<T = any>(
  fnPath: string,
  args: Record<string, any>,
  // Onde o agente confere o resultado se o cliente desistir de esperar: a
  // leitura daquele tool, no lugar da frase genérica da mensagem de Timeout.
  opts: { ondeConferir?: string } = {},
): Promise<T> {
  const client = getConvex();
  return (await withTimeout(
    client.action(fnPath as any, args),
    `action ${fnPath}`,
    opts.ondeConferir,
  )) as T;
}
