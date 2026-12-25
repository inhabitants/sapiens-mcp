// O login pelo navegador (src/loginNavegador.ts) contra um site de mentira que
// confere o que o de verdade confere: redirect registrado, code de uso único e
// PKCE S256. O "navegador" é uma função: nenhuma aba abre. A sessão cai numa
// pasta temporária, nunca no ~/.sapiens-mcp de quem roda o teste.

import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "login-test-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.SAPIENS_TIER_OVERRIDE = "admin"; // desliga a sondagem de rede do tier
const SESSAO = path.join(HOME, ".sapiens-mcp", "session.json");

const clientes = new Map();
const codes = new Map();
let registroForaDoAr = false;
const site = http.createServer(async (req, res) => {
  let corpo = "";
  for await (const c of req) corpo += c;
  const json = (status, o) => {
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify(o));
  };
  if (req.url === "/api/mcp/oauth/register") {
    if (registroForaDoAr) return json(503, { error_description: "site fora do ar" });
    const { redirect_uris, client_name } = JSON.parse(corpo);
    const client_id = randomUUID();
    clientes.set(client_id, { redirect_uris, client_name });
    return json(201, { client_id });
  }
  if (req.url === "/api/mcp/oauth/token") {
    const f = new URLSearchParams(corpo);
    const linha = codes.get(f.get("code"));
    codes.delete(f.get("code"));
    const ok =
      linha &&
      f.get("grant_type") === "authorization_code" &&
      linha.client_id === f.get("client_id") &&
      linha.redirect_uri === f.get("redirect_uri") &&
      linha.code_challenge === createHash("sha256").update(f.get("code_verifier")).digest("base64url");
    return ok
      ? json(200, { access_token: "chave-de-teste-123", expires_in: 7776000 })
      : json(400, { error: "invalid_grant", error_description: "code inválido" });
  }
  json(404, {});
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
process.env.SAPIENS_MCP_SITE = `http://127.0.0.1:${site.address().port}`;

const { comLogin, entrarPeloNavegador, nomeDoCliente, temNavegador } = await import("../dist/loginNavegador.js");
const { registrarPortaDeLogin } = await import("../dist/portaDeLogin.js");
const { SemContaError } = await import("../dist/convexClient.js");
const { classificarErro, falha } = await import("../dist/motivoDaFalha.js");
const { callTool } = await import("../dist/registry.js");

after(() => {
  site.close();
  fs.rmSync(HOME, { recursive: true, force: true });
});
beforeEach(() => fs.rmSync(SESSAO, { force: true }));

/** O que a tela de consentimento faz: confere o par e volta com code + state. */
async function autorizar(link, { state, negar } = {}) {
  const q = new URL(link).searchParams;
  const cliente = clientes.get(q.get("client_id"));
  assert.ok(cliente?.redirect_uris.includes(q.get("redirect_uri")), "redirect registrado no cliente");
  assert.equal(q.get("code_challenge_method"), "S256");
  const volta = new URL(q.get("redirect_uri"));
  assert.equal(volta.hostname, "127.0.0.1", "a volta só existe nesta máquina");
  volta.searchParams.set("state", state ?? q.get("state"));
  if (negar) volta.searchParams.set("error", "access_denied");
  else {
    const code = randomUUID();
    codes.set(code, {
      client_id: q.get("client_id"),
      redirect_uri: q.get("redirect_uri"),
      code_challenge: q.get("code_challenge"),
    });
    volta.searchParams.set("code", code);
  }
  const res = await fetch(volta);
  return { status: res.status, html: await res.text() };
}

test("autorizou na página: a chave fica salva e a página manda voltar", async () => {
  let pagina;
  const r = await entrarPeloNavegador({
    cliente: "Claude Desktop",
    abrir: (link) => void (pagina = autorizar(link)),
  });
  assert.equal(r.ok, true);
  assert.equal(r.token, "chave-de-teste-123");
  const { status, html } = await pagina;
  assert.equal(status, 200);
  assert.match(html, /Conta conectada/);
  assert.ok(!html.includes("chave-de-teste"), "a chave não aparece na página");
  const salvo = JSON.parse(fs.readFileSync(SESSAO, "utf8"));
  assert.equal(salvo.sessionToken, "chave-de-teste-123");
  assert.ok(Math.abs(salvo.expiresAt - Date.now() - 7776000_000) < 60_000, "a validade é a que o site disse");
});

test("negou na página: nada é salvo", async () => {
  const r = await entrarPeloNavegador({ cliente: "x", abrir: (l) => void autorizar(l, { negar: true }) });
  assert.equal(r.motivo, "recusado");
  assert.ok(!fs.existsSync(SESSAO));
});

test("volta com state de outra página é recusada, e o login de verdade segue vivo", async () => {
  let falsa;
  const r = await entrarPeloNavegador({
    cliente: "x",
    abrir: async (link) => {
      falsa = await autorizar(link, { state: "chutado" });
      await autorizar(link);
    },
  });
  assert.equal(falsa.status, 404);
  assert.equal(r.ok, true);
});

test("demorou: devolve o link, não abre outra aba, e a autorização tardia ainda conecta", async () => {
  const abertos = [];
  const pedir = () => entrarPeloNavegador({ cliente: "x", esperaMs: 50, abrir: (l) => abertos.push(l) });
  const [a, b] = await Promise.all([pedir(), pedir()]);
  assert.equal(a.motivo, "aguardando");
  assert.equal(b.link, a.link, "duas chamadas ao mesmo tempo dividem o mesmo login");
  assert.equal(abertos.length, 1);
  await autorizar(a.link);
  assert.ok(fs.existsSync(SESSAO), "conectou depois que a chamada já tinha voltado");
});

test("site fora do ar: a mensagem dá o caminho do código, e a próxima tentativa começa limpa", async () => {
  registroForaDoAr = true;
  const r = await entrarPeloNavegador({ cliente: "x", abrir: () => assert.fail("não abre página sem registro") });
  registroForaDoAr = false;
  assert.equal(r.motivo, "falhou");
  assert.match(r.mensagem, /site fora do ar.*conectar-claude/s);
  const de_novo = await entrarPeloNavegador({ cliente: "x", abrir: (l) => void autorizar(l) });
  assert.equal(de_novo.ok, true);
});

test("comLogin: tool sem conta abre o login uma vez e refaz; erro de outro tipo passa direto", async () => {
  assert.equal(classificarErro(new SemContaError()), "sem_conta");
  const outro = falha("Erro: saldo", "sem_saldo");
  const naoAbre = () => assert.fail("não era pra abrir login");
  assert.equal(await comLogin(async () => outro, naoAbre, () => true), outro);

  const semConta = falha("Erro: conta", "sem_conta");
  assert.equal(await comLogin(async () => semConta, naoAbre, () => false), semConta, "sem navegador, só o erro");

  let chamadas = 0;
  const feito = { content: [] };
  const r = await comLogin(async () => (++chamadas === 1 ? semConta : feito), async () => ({ ok: true }), () => true);
  assert.equal(r, feito);
  assert.equal(chamadas, 2);
  assert.equal(await comLogin(async () => semConta, naoAbre, () => true), semConta, "a página abre sozinha uma vez por processo");
});

test("sapiens_meta action=login sem código: sem navegador ensina o código, esperando devolve o link", async () => {
  registrarPortaDeLogin(null);
  const sem = await callTool("sapiens_meta", { action: "login" });
  assert.equal(sem.isError, true);
  assert.match(sem.content[0].text, /conectar-claude/);

  const link = "https://exemplo.test/oauth";
  registrarPortaDeLogin({
    disponivel: () => true,
    entrar: async () => ({ ok: false, motivo: "aguardando", link, mensagem: "aberta" }),
  });
  const r = await callTool("sapiens_meta", { action: "login" });
  assert.ok(!r.isError);
  assert.deepEqual(r.structuredContent, { ok: false, aguardando: true, link, message: "aberta" });
  registrarPortaDeLogin(null);
});

test("temNavegador: servidor, SSH, CI e container não; máquina de pessoa sim", () => {
  assert.equal(temNavegador({}, "win32"), true);
  assert.equal(temNavegador({}, "darwin"), true);
  assert.equal(temNavegador({}, "linux"), false);
  assert.equal(temNavegador({ SSH_CONNECTION: "1" }, "darwin"), false);
  assert.equal(temNavegador({ CI: "true" }, "win32"), false);
  assert.equal(temNavegador({ SAPIENS_MCP_SEM_NAVEGADOR: "1" }, "win32"), false);
  assert.equal(nomeDoCliente("claude-code"), "Claude Code");
  assert.equal(nomeDoCliente(undefined), "MCP instalado");
});
