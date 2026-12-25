import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { CANAL } from "./canal.js";
import { saveSessionToken } from "./convexClient.js";
import { falha, motivoDaFalha } from "./motivoDaFalha.js";
import { COMO_GERAR_CODIGO, type ResultadoDoLogin } from "./portaDeLogin.js";
import { probeTierInBackground } from "./tier.js";

/**
 * LOGIN PELO NAVEGADOR no MCP instalado (25/12/2026).
 *
 * O conector remoto sempre logou pela página (OAuth do próprio Claude); o
 * instalado pedia um código copiado do site. Aqui ele faz o mesmo que o Claude
 * faz: abre /oauth/authorize, a pessoa entra e autoriza, e o acesso volta por um
 * endereço que só existe nesta máquina (RFC 8252: loopback, porta sorteada,
 * PKCE S256). O servidor é o mesmo do conector remoto (apps/sapiens,
 * convex/mcpOAuth.ts) e a chave que sai é a mesma de 90 dias do código.
 *
 * O código continua valendo: máquina sem navegador (VPS, container, SSH) não
 * tem como receber a volta.
 */

const SITE = (process.env.SAPIENS_MCP_SITE || "https://www.sapiensinteticos.com").replace(/\/$/, "");
/** O cliente MCP costuma desistir da chamada em 60 s: a gente responde antes. */
const ESPERA_MS = 50_000;
/** Quanto a página pode ficar aberta esperando a pessoa (cadastro, 2FA). */
const VALIDADE_MS = 10 * 60_000;
/** Pedir o login de novo antes disso é o agente repetindo, não aba fechada. */
const REABRIR_DEPOIS_MS = 5_000;
const REDE_MS = 20_000;

type Fim = Exclude<ResultadoDoLogin, { motivo: "aguardando" }>;
type Andamento = { link: string; abertoEm: number; fim: Promise<Fim> };

let andamento: Promise<Andamento> | null = null;

// ---------- navegador ----------

/** Há navegador NESTA máquina? Fora dela a volta pra 127.0.0.1 não chega. */
export function temNavegador(
  env: NodeJS.ProcessEnv = process.env,
  plataforma: NodeJS.Platform = process.platform,
): boolean {
  if (env.SAPIENS_MCP_SEM_NAVEGADOR === "1" || env.CI) return false;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (plataforma === "win32" || plataforma === "darwin") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY) && !existsSync("/.dockerenv");
}

function abrirNoNavegador(link: string): void {
  // rundll32 e não `cmd /c start`: o cmd corta o endereço no primeiro `&`.
  const [comando, args] =
    process.platform === "win32"
      ? [`${process.env.SystemRoot || "C:\\Windows"}\\System32\\rundll32.exe`, ["url.dll,FileProtocolHandler", link]]
      : process.platform === "darwin"
        ? ["open", [link]]
        : ["xdg-open", [link]];
  const filho = spawn(comando, args, { stdio: "ignore", detached: true });
  // Não abriu: o link vai na resposta, e a pessoa abre na mão.
  filho.on("error", () => {});
  filho.unref();
}

// ---------- a página de volta ----------

function pagina(res: ServerResponse, status: number, titulo: string, texto: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
  });
  res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${titulo}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#a1a1aa;font:16px/1.6 system-ui,sans-serif}
main{max-width:26rem;padding:2rem;text-align:center}p{margin:.5rem 0}h1{color:#fff;font-size:1.4rem;margin:0}small{color:#71717a}</style></head>
<body><main><small>Sapiens Sintéticos</small><h1>${titulo}</h1><p>${texto}</p></main></body></html>`);
}

function igual(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------- OAuth ----------

async function pedir(caminho: string, init: RequestInit): Promise<any> {
  const res = await fetch(`${SITE}${caminho}`, { ...init, signal: AbortSignal.timeout(REDE_MS) });
  const corpo: any = await res.json().catch(() => null);
  if (!res.ok) throw new Error(corpo?.error_description || `o site respondeu HTTP ${res.status}`);
  return corpo;
}

/** O nome que a tela de autorização e a lista de conexões mostram. */
export function nomeDoCliente(handshake: string | undefined): string {
  if (CANAL === "mcpb") return "Claude Desktop";
  if (CANAL === "plugin" || /claude[-_ ]?code/i.test(handshake ?? "")) return "Claude Code";
  if (/claude/i.test(handshake ?? "")) return "Claude";
  return handshake?.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 60) || "MCP instalado";
}

const base64url = (b: Buffer) => b.toString("base64url");

async function comecar(cliente: string, abrir: (link: string) => void): Promise<Andamento> {
  const verificador = base64url(randomBytes(32));
  const estado = base64url(randomBytes(24));

  let encerrar!: (fim: Fim) => void;
  const fim = new Promise<Fim>((resolve) => (encerrar = resolve));
  let clientId = "";
  let volta = "";
  let usado = false;

  const servidor: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // Outra página aberta no navegador pode bater nesta porta: sem o `state`
    // que só foi pro authorize, o pedido não conta e o login segue esperando.
    if (url.pathname !== "/callback" || !igual(url.searchParams.get("state") ?? "", estado) || usado) {
      return pagina(res, 404, "Nada por aqui", "Este endereço só recebe a volta do login.");
    }
    usado = true;
    const code = url.searchParams.get("code");
    if (!code) {
      pagina(res, 200, "Conexão recusada", "Nada foi autorizado. Pode fechar esta aba.");
      return encerrar({ ok: false, motivo: "recusado", mensagem: "A pessoa não autorizou a conexão. Nada mudou na conta." });
    }
    try {
      const r = await pedir("/api/mcp/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verificador,
          client_id: clientId,
          redirect_uri: volta,
        }),
      });
      if (typeof r?.access_token !== "string" || r.access_token.length < 8) throw new Error("o site não devolveu a chave");
      const salvo = saveSessionToken(
        r.access_token,
        typeof r.expires_in === "number" ? Date.now() + r.expires_in * 1000 : undefined,
      );
      probeTierInBackground();
      pagina(res, 200, "Conta conectada", "Pode fechar esta aba e voltar pra conversa.");
      encerrar({ ok: true, token: r.access_token, ...salvo });
    } catch (e: any) {
      const porque = e?.message ?? String(e);
      pagina(res, 502, "Não conectou", "Volte pra conversa e peça pra conectar de novo.");
      encerrar({ ok: false, motivo: "falhou", mensagem: `A autorização veio, mas a troca pela chave falhou: ${porque}. Rode sapiens_meta action=login de novo.` });
    }
  });

  await new Promise<void>((resolve, reject) => {
    servidor.once("error", reject);
    servidor.listen(0, "127.0.0.1", resolve);
  });
  // Uma página esquecida aberta não segura o processo depois que o cliente sai.
  servidor.unref();
  const prazo = setTimeout(
    () => encerrar({ ok: false, motivo: "expirou", mensagem: "A página de login ficou 10 minutos sem resposta e venceu. Rode sapiens_meta action=login pra abrir outra." }),
    VALIDADE_MS,
  );
  prazo.unref();
  void fim.then(() => {
    clearTimeout(prazo);
    servidor.close();
    andamento = null;
  });

  try {
    volta = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/callback`;
    const registro = await pedir("/api/mcp/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: cliente, redirect_uris: [volta], token_endpoint_auth_method: "none" }),
    });
    clientId = String(registro.client_id);
  } catch (e) {
    encerrar({ ok: false, motivo: "falhou", mensagem: "O login não chegou a abrir." });
    throw e;
  }

  const link = `${SITE}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: volta,
    code_challenge: base64url(createHash("sha256").update(verificador).digest()),
    code_challenge_method: "S256",
    state: estado,
    scope: "mcp",
    resource: `${SITE}/api/mcp/mcp`,
  })}`;
  abrir(link);
  return { link, abertoEm: Date.now(), fim };
}

/**
 * Abre a página de login e espera a pessoa autorizar. Um login por vez: quem
 * chama durante um login aberto espera o MESMO, e só com `reabrir` a página
 * volta pra frente (a pessoa pode ter fechado a aba).
 */
export async function entrarPeloNavegador(opcoes: {
  cliente: string;
  reabrir?: boolean;
  esperaMs?: number;
  abrir?: (link: string) => void;
}): Promise<ResultadoDoLogin> {
  const abrir = opcoes.abrir ?? abrirNoNavegador;
  let atual: Andamento;
  try {
    andamento ??= comecar(opcoes.cliente, abrir);
    atual = await andamento;
  } catch (e: any) {
    andamento = null;
    return {
      ok: false,
      motivo: "falhou",
      mensagem: `Não consegui abrir o login pelo navegador (${e?.message ?? e}). Pelo código: ${COMO_GERAR_CODIGO}.`,
    };
  }
  if (opcoes.reabrir && Date.now() - atual.abertoEm > REABRIR_DEPOIS_MS) {
    atual.abertoEm = Date.now();
    abrir(atual.link);
  }

  let relogio: ReturnType<typeof setTimeout>;
  const cansou = new Promise<ResultadoDoLogin>((resolve) => {
    relogio = setTimeout(
      () =>
        resolve({
          ok: false,
          motivo: "aguardando",
          link: atual.link,
          mensagem:
            "A página de login do Sapiens está aberta no navegador, esperando a pessoa entrar e clicar em Autorizar. " +
            "Avise, e repita a chamada quando ela disser que autorizou: a conta entra sozinha, sem código. " +
            `Se a página não abriu, o link é ${atual.link}`,
        }),
      opcoes.esperaMs ?? ESPERA_MS,
    );
  });
  return Promise.race([atual.fim, cansou]).finally(() => clearTimeout(relogio));
}

// ---------- a tool que esbarrou na conta desconectada ----------

let jaAbriuSozinho = false;

/**
 * Roda a tool e, se ela parou por falta de conta, abre o login e roda de novo.
 * Refazer é seguro: quem acusa `sem_conta` é o getSessionToken, antes de
 * qualquer pedido com a conta. A página abre sozinha uma vez por processo; depois
 * disso só quando pedem (action=login), pra tarefa agendada não encher o
 * navegador de aba.
 */
export async function comLogin<T extends object>(
  chamar: () => Promise<T>,
  entrar: () => Promise<ResultadoDoLogin>,
  disponivel: () => boolean = temNavegador,
): Promise<T | ReturnType<typeof falha>> {
  const primeira = await chamar();
  if (motivoDaFalha(primeira) !== "sem_conta" || !disponivel()) return primeira;
  if (jaAbriuSozinho && !andamento) return primeira;
  jaAbriuSozinho = true;
  const login = await entrar();
  return login.ok ? chamar() : falha(login.mensagem, "sem_conta");
}
