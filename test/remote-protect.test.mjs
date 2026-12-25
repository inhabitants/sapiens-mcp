// Testes da PROTEÇÃO do transporte remoto: gate de sessão válida + saldo,
// rate limit por IP/token/401 e telemetria. Sobe um Convex FAKE (node:http
// imitando POST /api/query|/api/mutation do ConvexHttpClient) pra exercitar os
// caminhos válido/inválido/sem-saldo sem tocar o backend real.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

// Cenários por sessionToken (o fake acha o token no corpo da request).
const ACCOUNTS = {
  "tok-admin-123456": { user: { _id: "u-admin", isAdmin: true }, balance: { total: 9999 } },
  "tok-user-rico-12": { user: { _id: "u-rico", isAdmin: false }, balance: { total: 500 } },
  "tok-user-zero-12": { user: { _id: "u-zero", isAdmin: false }, balance: { total: 0 }, apiLivreUsd: 0 },
  // Zero Sinapse e saldo em dólar na API: a outra carteira da mesma conta abre o gate.
  "tok-user-dolar-1": { user: { _id: "u-dolar", isAdmin: false }, balance: { total: 0 }, apiLivreUsd: 3.75 },
  // Backend antes do deploy (sem o campo): conta como zero, igual ao gate antigo.
  "tok-user-velho-1": { user: { _id: "u-velho", isAdmin: false }, balance: { total: 0 } },
};

const telemetry = [];

const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const send = (obj) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const token = (body.match(/"sessionToken":\s*"([^"]+)"/) || [])[1];
    const path = (body.match(/"path":\s*"([^"]+)"/) || [])[1] || "";
    if (path === "mcpUsage:logCall") {
      telemetry.push({ token, body });
      return send({ status: "success", value: null });
    }
    if (path === "mcpExtras:mcpGetMySubscription") {
      const acct = ACCOUNTS[token];
      if (!acct) {
        return send({
          status: "error",
          errorMessage: "MCP: sessionToken inválido.",
          errorData: "MCP: sessionToken inválido.",
        });
      }
      return send({ status: "success", value: acct });
    }
    // Qualquer outra função: erro distinto, prova que o dispatch ACONTECEU.
    return send({
      status: "error",
      errorMessage: "fake: função não implementada",
      errorData: `fake: ${path} não implementada`,
    });
  });
});

let handler;
let handlerLimited;

before(async () => {
  await new Promise((ok) => fake.listen(0, "127.0.0.1", ok));
  process.env.CONVEX_URL = `http://127.0.0.1:${fake.address().port}`;
  process.env.SAPIENS_CONVEX_TIMEOUT_MS = "3000";
  const { createSapiensRemoteHandler } = await import("../dist/remote.js");
  handler = createSapiensRemoteHandler({ basePath: "/api/mcp" });
  handlerLimited = createSapiensRemoteHandler({
    basePath: "/api/mcp",
    limits: { perIpPerMin: 3, authFailPerMin: 2, perTokenPerMin: 100 },
  });
});

after(() => fake.close());

const URL_MCP = "http://sapiens.test/api/mcp/mcp";

function rpc(body, { token, ip } = {}) {
  return new Request(URL_MCP, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(ip ? { "x-forwarded-for": ip } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function readRpcResponse(res, id) {
  const ctype = res.headers.get("content-type") || "";
  const text = await res.text();
  if (ctype.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        const msg = JSON.parse(line.slice(5).trim());
        if (msg.id === id) return msg;
      } catch {}
    }
    throw new Error(`sem mensagem id=${id}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

const call = (id, name, args, opts) =>
  rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, opts);
const list = (id, opts) => rpc({ jsonrpc: "2.0", id, method: "tools/list", params: {} }, opts);

test("gate: tools/list por tier vale no remoto (admin 42, user 30)", async () => {
  const admin = await readRpcResponse(await handler(list(1, { token: "tok-admin-123456" })), 1);
  assert.equal(admin.result.tools.length, 42);
  const user = await readRpcResponse(await handler(list(2, { token: "tok-user-rico-12" })), 2);
  assert.equal(user.result.tools.length, 30, "user não vê admin-only");
});

test("gate: token inválido não leva catálogo nem dispatch", async () => {
  const lst = await readRpcResponse(await handler(list(3, { token: "tok-podre-12345" })), 3);
  assert.ok(lst.error, "tools/list com token inválido vira erro");
  assert.match(String(lst.error.message), /sessão remota recusada/);
  const c = await readRpcResponse(
    await handler(call(4, "sapiens_gallery", { action: "list" }, { token: "tok-podre-12345" })),
    4,
  );
  assert.equal(c.result?.isError, true);
  assert.match(c.result.content[0].text, /sessão remota recusada/);
});

test("telemetria: a barrada por saldo registra o motivo, e frase no lugar da action não sai", async () => {
  const antes = telemetry.length;
  await readRpcResponse(
    await handler(call(50, "sapiens_gallery", { action: "acha a foto da Maria" }, { token: "tok-user-zero-12" })),
    50,
  );
  const novas = telemetry.slice(antes).map((t) => t.body);
  assert.equal(novas.length, 1, "o registro chega antes da resposta");
  assert.match(novas[0], /"motivo":\s*"sem_saldo"/);
  assert.match(novas[0], /"action":\s*"invalida"/);
  assert.ok(!novas[0].includes("Maria"));
});

test("telemetria: o registro de uma conta não segura a chamada de outra", async () => {
  const lento = fake.listeners("request")[0];
  fake.removeAllListeners("request");
  let presas = 0;
  fake.on("request", (req, res) => {
    const segura = req.url.includes("/api/mutation") && presas < 20;
    if (segura) presas++;
    setTimeout(() => lento(req, res), segura ? 100 : 0);
  });
  try {
    const lote = Array.from({ length: 20 }, (_, i) =>
      handler(call(60 + i, "sapiens_gallery", { action: "list" }, { token: "tok-user-zero-12" })),
    );
    const t0 = Date.now();
    await Promise.all(lote);
    assert.ok(Date.now() - t0 < 1500, "em fila seriam pelo menos 2 s");
  } finally {
    fake.removeAllListeners("request");
    fake.on("request", lento);
  }
});

test("gate: zero nos dois bloqueia tool, mas sapiens_meta fica pra diagnóstico", async () => {
  const blocked = await readRpcResponse(
    await handler(call(5, "sapiens_gallery", { action: "list" }, { token: "tok-user-zero-12" })),
    5,
  );
  assert.equal(blocked.result?.isError, true);
  assert.match(blocked.result.content[0].text, /sem saldo nas duas carteiras/);
  assert.match(blocked.result.content[0].text, /Sinapses/);
  assert.match(blocked.result.content[0].text, /stablecoin/);
  assert.doesNotMatch(blocked.result.content[0].text, /cripto/i);

  const meta = await readRpcResponse(
    await handler(call(6, "sapiens_meta", { action: "app_url" }, { token: "tok-user-zero-12" })),
    6,
  );
  assert.ok(!meta.result?.isError, "meta liberada mesmo com saldo 0");
  assert.match(meta.result.content[0].text, /conectar-claude/);
});

test("gate: com saldo o dispatch acontece (erro vem do backend, não do gate)", async () => {
  const c = await readRpcResponse(
    await handler(call(7, "sapiens_gallery", { action: "list" }, { token: "tok-user-rico-12" })),
    7,
  );
  assert.equal(c.result?.isError, true, "fake não implementa gallery");
  assert.match(c.result.content[0].text, /não implementada/, "passou do gate e chegou no backend");
  assert.ok(!/sem saldo/.test(c.result.content[0].text));
});

test("gate: zero Sinapse, saldo em dólar na API passa", async () => {
  const c = await readRpcResponse(
    await handler(call(30, "sapiens_gallery", { action: "list" }, { token: "tok-user-dolar-1" })),
    30,
  );
  assert.equal(c.result?.isError, true, "fake não implementa gallery");
  assert.match(c.result.content[0].text, /não implementada/, "o dólar da API abriu o gate");
  assert.ok(!/sem saldo/.test(c.result.content[0].text));
});

test("gate: backend sem o campo apiLivreUsd conta como zero (deploy atrás do pacote)", async () => {
  const c = await readRpcResponse(
    await handler(call(31, "sapiens_gallery", { action: "list" }, { token: "tok-user-velho-1" })),
    31,
  );
  assert.equal(c.result?.isError, true);
  assert.match(c.result.content[0].text, /sem saldo nas duas carteiras/);
});

test("telemetria: tools/call de sessão válida loga no Convex", async () => {
  const beforeCount = telemetry.length;
  await handler(call(8, "sapiens_meta", { action: "app_url" }, { token: "tok-admin-123456" }));
  await new Promise((r) => setTimeout(r, 300)); // fire-and-forget assenta
  assert.ok(telemetry.length > beforeCount, "logCall chegou no fake");
  const last = telemetry[telemetry.length - 1];
  assert.equal(last.token, "tok-admin-123456");
  assert.match(last.body, /"sapiens_meta"/);
});

test("rate limit: teto por IP devolve 429", async () => {
  const ip = "10.9.9.9"; // header controla a chave; handlerLimited: 3/min
  let last;
  for (let i = 0; i < 4; i++) {
    last = await handlerLimited(list(10 + i, { token: "tok-admin-123456", ip }));
  }
  assert.equal(last.status, 429, "4ª request do mesmo IP estoura o teto de 3/min");
  assert.equal((await last.json()).error, "rate_limited");
});

test("rate limit: rajada de 401 vira 429 (freio de brute-force)", async () => {
  const ip = "10.8.8.8"; // authFailPerMin: 2
  const r1 = await handlerLimited(list(20, { ip }));
  assert.equal(r1.status, 401);
  const r2 = await handlerLimited(list(21, { ip }));
  assert.equal(r2.status, 401);
  const r3 = await handlerLimited(list(22, { ip }));
  assert.equal(r3.status, 429, "depois de 2 falhas de auth, o IP espera a janela");
});

// A biblioteca aberta no REMOTO: mesma leitura do stdio (GET /api/biblioteca do
// site), e fora do gate de saldo, porque é sapiens_meta. O fetch falso responde
// só o endereço da biblioteca e deixa o Convex fake seguir pela rede.
test("biblioteca: no remoto responde a lista mesmo com saldo zero", async () => {
  const { BIBLIOTECA_URL } = await import("../dist/tools/biblioteca.js");
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) =>
    String(url) === BIBLIOTECA_URL
      ? new Response(
          JSON.stringify({
            versao: 1,
            itens: [
              {
                slug: "stickers",
                nome: { pt: "Figurinhas", en: "Stickers" },
                tipo: { pt: "Kit", en: "Kit" },
                linha: { pt: "Faz o pack do seu personagem.", en: "Make your character's pack." },
                licenca: "CC BY 4.0",
                repo: "https://github.com/inhabitants/stickers",
                pagina: { pt: "https://www.sapiensinteticos.com/figurinhas/faca-a-sua", en: "https://www.sapiensinteticos.com/en/stickers/make-your-own" },
                instalar: { onde: { pt: "Cola no seu agente", en: "Paste into your agent" }, texto: { pt: "Usa github.com/inhabitants/stickers.", en: "Use github.com/inhabitants/stickers." } },
                porta: "free",
              },
            ],
            modelos: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      : original(url, init);
  try {
    const res = await readRpcResponse(
      await handler(call(40, "sapiens_meta", { action: "biblioteca" }, { token: "tok-user-zero-12" })),
      40,
    );
    assert.notEqual(res.result?.isError, true, res.result?.content?.[0]?.text);
    const out = res.result.structuredContent;
    assert.equal(out.ok, true);
    assert.equal(out.projetos[0].nome, "Figurinhas");
    assert.equal(out.projetos[0].licenca, "CC BY 4.0");
    assert.equal(out.projetos[0].instalar.texto, "Usa github.com/inhabitants/stickers.");
  } finally {
    globalThis.fetch = original;
  }
});

// Quem usa o remoto não tem versão pra atualizar: ela sobe com o site. O start
// comparava com o npm e avisava todo mundo de que o cliente estava velho.
test("versão: no remoto o start não manda atualizar, nem com npm mais novo", async () => {
  const original = globalThis.fetch;
  const npm = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://registry.npmjs.org/")) return original(url, init);
    npm.push(String(url));
    return Response.json({ version: "999.0.0" });
  };
  try {
    const chama = async (id, action) => {
      const res = await readRpcResponse(
        await handler(call(id, "sapiens_meta", { action }, { token: "tok-user-rico-12" })),
        id,
      );
      assert.notEqual(res.result?.isError, true, res.result?.content?.[0]?.text);
      return res.result.structuredContent;
    };
    const start = await chama(50, "start");
    assert.equal(start.connected, true);
    assert.equal(start.clientOutdated, undefined);

    const version = await chama(51, "version");
    assert.match(version.version, /^\d+\.\d+\.\d+$/);
    assert.equal(version.canal, "remoto");
    assert.notEqual(version.upToDate, false);
    assert.doesNotMatch(version.note, /ATRASADO|npx/);
    assert.deepEqual(npm, [], "o remoto nem pergunta ao npm");
  } finally {
    globalThis.fetch = original;
  }
});
