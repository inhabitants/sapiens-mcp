// Testes do transporte REMOTO (streamable HTTP): o handler é
// um fetch handler puro (Request -> Response), então dá pra exercitar em
// processo, sem Next e sem rede. CONVEX_URL aponta pra uma porta morta ANTES
// do import: qualquer lookup (tier) falha na hora -> tier desconhecido ->
// lista cheia, e nenhum teste toca o backend real.

process.env.CONVEX_URL = "http://127.0.0.1:9";
process.env.SAPIENS_CONVEX_TIMEOUT_MS = "1500";

import { test } from "node:test";
import assert from "node:assert/strict";

const { createSapiensRemoteHandler } = await import("../dist/remote.js");

const handler = createSapiensRemoteHandler({ basePath: "/api/mcp" });
const URL_MCP = "http://sapiens.test/api/mcp/mcp";
const BEARER = "token-de-teste-123456";

function rpc(body, { auth = true } = {}) {
  return new Request(URL_MCP, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(auth ? { authorization: `Bearer ${BEARER}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

/** Streamable HTTP responde JSON puro ou SSE; normaliza pros dois casos. */
async function readRpcResponse(res, id) {
  const ctype = res.headers.get("content-type") || "";
  const text = await res.text();
  if (ctype.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        const msg = JSON.parse(line.slice(5).trim());
        if (msg.id === id) return msg;
      } catch {
        // linha de keepalive/parcial, segue
      }
    }
    throw new Error(`resposta SSE sem mensagem id=${id}: ${text.slice(0, 400)}`);
  }
  return JSON.parse(text);
}

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "remote-test", version: "0" },
  },
};

test("remoto: sem bearer é 401 com WWW-Authenticate", async () => {
  const res = await handler(rpc(INIT, { auth: false }));
  assert.equal(res.status, 401);
  assert.ok(res.headers.get("www-authenticate"), "aponta o esquema de auth");
});

test("remoto: initialize com bearer devolve serverInfo + instructions", async () => {
  const res = await handler(rpc(INIT));
  assert.equal(res.status, 200);
  const msg = await readRpcResponse(res, 1);
  assert.equal(msg.result?.serverInfo?.name, "mcp-sapiens");
  assert.ok(
    typeof msg.result?.instructions === "string" &&
      msg.result.instructions.length > 100,
    "instructions viajam no handshake remoto",
  );
  assert.deepEqual(
    msg.result?.capabilities,
    { tools: {}, prompts: {}, resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } },
    "sem listChanged: sem sessão não há por onde notificar",
  );
});

test("remoto: pedido torto com token inventado recebe resposta em vez de ficar preso", async () => {
  const manda = (method, body) => handler(new Request(URL_MCP, { method, headers: rpc(INIT).headers, body }));
  for (const corpo of ["{", ""]) {
    const res = await manda("POST", corpo);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, -32700);
  }
  for (const metodo of ["GET", "HEAD", "PUT", "DELETE"]) {
    const res = await manda(metodo);
    assert.equal(res.status, 405, metodo);
    assert.equal(res.headers.get("allow"), "POST");
  }
  const ping = { jsonrpc: "2.0", id: 9, method: "ping" };
  const cancela = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } };
  const lote = await readRpcResponse(await handler(rpc([ping, cancela])), 9);
  assert.deepEqual(lote.result, {}, "o lote que cancela o próprio pedido ainda responde");
});

test("remoto: corpo até 4,5 MB passa, acima volta 413 sem ler o resto", async () => {
  const MB = 1024 * 1024;
  const manda = (body, tamanho) => {
    const headers = new Headers(rpc(INIT).headers);
    if (tamanho) headers.set("content-length", String(tamanho));
    return handler(new Request(URL_MCP, { method: "POST", headers, body, duplex: "half" }));
  };
  const cheio = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { a: "x".repeat(4.4 * MB) } });
  const cabe = await manda(cheio, cheio.length);
  assert.equal(cabe.status, 200, "o teto do SDK é 4 MB, o nosso é o da Vercel");
  await cabe.text();
  assert.equal((await manda("{}", 5 * MB)).status, 413, "tamanho declarado");

  let lido = 0;
  const semTamanho = new ReadableStream({
    pull(c) {
      if (lido >= 8 * MB) return c.close();
      lido += 65_536;
      c.enqueue(new Uint8Array(65_536));
    },
  });
  assert.equal((await manda(semTamanho)).status, 413);
  assert.ok(lido < 5 * MB, `leu ${lido} bytes`);
});

// As skills da casa no remoto: paridade com o stdio. Não passam pelo gate de
// sessão de propósito (documentação estática do produto, sem dado de usuário),
// então respondem mesmo com o backend fora — que é o caso deste arquivo. É o
// ponto: quem está sem saldo ou com sessão vencida ainda lê como a casa funciona.
test("remoto: resources servem as skills mesmo com o backend fora", async () => {
  const listed = await readRpcResponse(
    await handler(
      rpc({ jsonrpc: "2.0", id: 20, method: "resources/list", params: {} }),
    ),
    20,
  );
  const resources = listed.result?.resources;
  assert.ok(Array.isArray(resources) && resources.length >= 10, "catálogo de skills");
  assert.ok(
    resources.every((r) => r.uri.startsWith("skill://sapiens/")),
    "todas as URIs no namespace da casa",
  );

  const read = await readRpcResponse(
    await handler(
      rpc({
        jsonrpc: "2.0",
        id: 21,
        method: "resources/read",
        params: { uri: "skill://sapiens/voz-da-casa/SKILL.md" },
      }),
    ),
    21,
  );
  const text = read.result?.contents?.[0]?.text ?? "";
  assert.match(text, /name: voz-da-casa/, "frontmatter da skill pedida");
  assert.match(text, /travessão/, "a régua editorial está no corpo");
});

// Extensão Skills over MCP no remoto: capability no initialize e skills/list
// com digest que bate com o resources/read (o host recusa a skill se não bater).
test("remoto: extensão de skills declarada e skills/list verificável", async () => {
  const init = await readRpcResponse(await handler(rpc(INIT)), 1);
  assert.deepEqual(
    init.result?.capabilities?.extensions?.["io.modelcontextprotocol/skills"],
    {},
    "capability da extensão no initialize",
  );

  const listed = await readRpcResponse(
    await handler(rpc({ jsonrpc: "2.0", id: 30, method: "skills/list", params: {} })),
    30,
  );
  const skill = listed.result?.skills?.find((s) => s.frontmatter?.name === "voz-da-casa");
  assert.ok(skill, "voz-da-casa no skills/list");
  const read = await readRpcResponse(
    await handler(
      rpc({ jsonrpc: "2.0", id: 31, method: "resources/read", params: { uri: skill.uri } }),
    ),
    31,
  );
  const bytes = Buffer.from(read.result.contents[0].text, "utf8");
  const { createHash } = await import("node:crypto");
  assert.equal(skill.resources[0].size, bytes.length, "size bate com o read");
  assert.equal(
    skill.resources[0].digest,
    `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    "digest bate com o read",
  );
});

test("remoto: tools/list com token não-verificável = lista cheia (fail-open)", async () => {
  const res = await handler(
    rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  );
  assert.equal(res.status, 200);
  const msg = await readRpcResponse(res, 2);
  const tools = msg.result?.tools;
  assert.ok(Array.isArray(tools), "tools/list responde");
  assert.equal(tools.length, 42, "tier desconhecido lista o catálogo cheio (menos as locais)");
  assert.ok(
    !tools.some((t) => t.name === "sapiens_pontes"),
    "sapiens_pontes só existe no stdio: a chave de provedor não sobe pro remoto",
  );
  const meta = tools.find((t) => t.name === "sapiens_meta");
  assert.ok(meta?.description?.length > 0, "descriptions presentes");
});

test("remoto: com backend fora, tools/call é FAIL-CLOSED (erro claro, sem dispatch)", async () => {
  // CONVEX_URL aponta pra porta morta: a sessão não valida (transiente) e o
  // gate segura a chamada em vez de despachar no escuro. O caminho feliz do
  // dispatch (sessão válida) é coberto em remote-protect.test.mjs com o
  // Convex fake.
  const res = await handler(
    rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "sapiens_meta", arguments: { action: "app_url" } },
    }),
  );
  const msg = await readRpcResponse(res, 3);
  assert.equal(msg.result?.isError, true);
  assert.match(
    msg.result?.content?.[0]?.text ?? "",
    /não consegui validar a sessão/,
    "erro pede retry em vez de fingir sucesso",
  );
});

test("remoto: tool pedida como task é recusada sem rodar", async () => {
  const res = await handler(
    rpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "sapiens_skill", arguments: { action: "list" }, task: { ttl: 1000 } },
    }),
  );
  const msg = await readRpcResponse(res, 9);
  assert.equal(msg.result, undefined);
  assert.match(msg.error.message, /does not support task creation/);
});

test("remoto: login/logout são bloqueados (sessão vem do bearer)", async () => {
  for (const action of ["login", "logout"]) {
    const res = await handler(
      rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "sapiens_meta", arguments: { action } },
      }),
    );
    const msg = await readRpcResponse(res, 4);
    assert.equal(msg.result?.isError, true, `${action} bloqueado no remoto`);
    assert.match(
      msg.result?.content?.[0]?.text ?? "",
      /Authorization/,
      "erro explica de onde vem a sessão remota",
    );
  }
});

test("remoto: prompts/list responde no transporte HTTP", async () => {
  const res = await handler(
    rpc({ jsonrpc: "2.0", id: 5, method: "prompts/list", params: {} }),
  );
  const msg = await readRpcResponse(res, 5);
  assert.ok(
    Array.isArray(msg.result?.prompts) && msg.result.prompts.length >= 5,
    "prompts disponíveis no remoto",
  );
});

// Descoberta anônima (anonymousDiscovery): initialize e as listas sem bearer,
// tools/call ainda no 401 com WWW-Authenticate (é ele que puxa o OAuth).
const anonHandler = createSapiensRemoteHandler({
  basePath: "/api/mcp",
  resourceMetadataPath: "/.well-known/oauth-protected-resource",
  resourceUrl: "http://sapiens.test",
  anonymousDiscovery: true,
});

test("anônimo: initialize e tools/list sem bearer respondem, com o catálogo de membro", async () => {
  const init = await anonHandler(rpc(INIT, { auth: false }));
  assert.equal(init.status, 200);
  assert.equal((await readRpcResponse(init, 1)).result?.serverInfo?.name, "mcp-sapiens");

  const res = await anonHandler(
    rpc({ jsonrpc: "2.0", id: 6, method: "tools/list", params: {} }, { auth: false }),
  );
  assert.equal(res.status, 200);
  const tools = (await readRpcResponse(res, 6)).result?.tools;
  assert.equal(tools.length, 30, "sem sessão lista o tier user, nunca as de admin");
});

test("lote: acima de 10 mensagens volta 400 sem responder nenhuma, com e sem bearer", async () => {
  // 300 tools/list num POST anônimo de 15 KB devolviam 69 MB, e o teto por minuto conta request.
  const lote = (n) => Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/list" }));
  for (const auth of [false, true]) {
    const res = await anonHandler(rpc(lote(11), { auth }));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, -32600);
  }
  const cabe = await anonHandler(rpc(lote(10), { auth: false }));
  assert.equal(cabe.status, 200);
  await cabe.text();
});

test("itens: lista ou registro gigante volta 400 antes da biblioteca, com token inventado ou sem", async () => {
  // Até a 1.31 a biblioteca guardava um erro por item antes da nossa checagem de sessão: 3 MB pediam 2,7 GB de memória.
  const icones = (n) => ({ ...INIT, params: { ...INIT.params, clientInfo: { name: "x", version: "0", icons: Array(n).fill(0) } } });
  const registro = {
    jsonrpc: "2.0",
    id: 1,
    method: "prompts/get",
    params: { name: "x", arguments: Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [`a${i}`, 0])) },
  };
  for (const corpo of [icones(10_001), registro, [icones(10_001)]]) {
    for (const auth of [false, true]) {
      const res = await anonHandler(rpc(corpo, { auth }));
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, -32600);
    }
  }
  const cabe = await anonHandler(rpc(icones(9_000)));
  assert.equal(cabe.status, 200, "abaixo do teto quem responde é a biblioteca");
  assert.ok((await cabe.text()).length < 10_000, "e ela para em 10 erros: eram 2 MB de resposta");
});

test("anônimo: corpo acima de 64 KB não é lido como descoberta, e com bearer passa", async () => {
  const gordo = { ...INIT, params: { ...INIT.params, clientInfo: { name: "x".repeat(70_000), version: "0" } } };
  assert.equal((await anonHandler(rpc(gordo, { auth: false }))).status, 401);
  assert.equal((await anonHandler(rpc(gordo))).status, 200);
});

test("anônimo: tools/call sem bearer segue 401 apontando o PRM", async () => {
  const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "sapiens_meta", arguments: { action: "whoami" } } };
  for (const body of [call, [{ jsonrpc: "2.0", id: 8, method: "tools/list" }, call]]) {
    const res = await anonHandler(rpc(body, { auth: false }));
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata=.*oauth-protected-resource/);
  }
});
