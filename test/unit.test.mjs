// Unit tests dos helpers PUROS (sem backend, sem stdio): describeConvexError
// (a tradução de erro que todo handler usa) e httpUrl (o guard de URL de
// referência). Importam do dist (o pretest builda), igual ao server.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z, ZodError } from "zod";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describeConvexError, runWithSessionToken } from "../dist/convexClient.js";
import { fraseDoErro, httpUrl, inputSchemaDe } from "../dist/schema.js";
import { assertPublicHttpsUrl, fetchPublicHttps, isPrivateAddress } from "../dist/publicFetch.js";
import { detectImageMime, localFrameReferences } from "../dist/tools/video.js";
import { repertorioSchema } from "../dist/tools/repertorio.js";
import { profileSchema } from "../dist/tools/profile.js";
import { characterSchema } from "../dist/tools/character.js";
import { communitySchema } from "../dist/tools/community.js";
import { voiceJpSchema } from "../dist/tools/voiceJp.js";
import { gallerySchema, lerPecaLocal, mimeDosBytes } from "../dist/tools/gallery.js";
import { distribution, distributionSchema } from "../dist/tools/distribution.js";
import { julgaLegenda } from "../dist/legenda.js";
import { classificarErro, falha, motivoDaFalha } from "../dist/motivoDaFalha.js";
import { callTool } from "../dist/registry.js";

// ---------- describeConvexError ----------

test("describeConvexError: ZodError vira uma linha acionável", () => {
  let zerr;
  try {
    z.object({ action: z.enum(["a", "b"]), n: z.number() }).parse({
      action: "x",
    });
  } catch (e) {
    zerr = e;
  }
  assert.ok(zerr instanceof ZodError);
  const msg = describeConvexError(zerr);
  assert.match(msg, /^Argumentos inválidos: /);
  assert.match(msg, /action: /);
  assert.match(msg, /n: /);
  // Uma linha só, sem dump JSON das issues.
  assert.ok(!msg.includes("\n"), "mensagem em linha única");
});

test("describeConvexError: ConvexError com data string usa a data", () => {
  const e = new Error("[Request ID: abc123] Server Error");
  e.data = "sessionToken inválido ou expirado";
  assert.equal(describeConvexError(e), "sessionToken inválido ou expirado");
});

test("describeConvexError: data objeto com message usa a message", () => {
  const e = new Error("[Request ID: abc] Server Error");
  e.data = { message: "Saldo insuficiente: precisa de 400 Sinapses", code: "LOW_BALANCE" };
  assert.equal(
    describeConvexError(e),
    "Saldo insuficiente: precisa de 400 Sinapses",
  );
});

test("describeConvexError: data objeto sem message vira JSON legível", () => {
  const e = new Error("[Request ID: abc] Server Error");
  e.data = { code: "RATE_LIMIT", retryAfterMs: 20000 };
  assert.equal(
    describeConvexError(e),
    JSON.stringify({ code: "RATE_LIMIT", retryAfterMs: 20000 }),
  );
});

test("describeConvexError: Error comum cai no .message", () => {
  assert.equal(describeConvexError(new Error("boom")), "boom");
});

test("describeConvexError: data string vazia não engole o .message", () => {
  const e = new Error("mensagem real");
  e.data = "   ";
  assert.equal(describeConvexError(e), "mensagem real");
});

// ---------- httpUrl ----------

const url = httpUrl();
const ok = (u) => assert.ok(url.safeParse(u).success, `deveria aceitar ${u}`);
const bad = (u) => assert.ok(!url.safeParse(u).success, `deveria recusar ${u}`);

test("httpUrl: aceita http(s) público", () => {
  ok("https://sapiens-assets.b-cdn.net/img/foto.webp");
  ok("http://example.com/a.png");
  // 172.32.x está FORA da faixa privada 172.16-31: público, passa.
  ok("http://172.32.0.1/x.png");
});

test("httpUrl: recusa localhost e loopback", () => {
  bad("http://localhost:3000/x.png");
  bad("http://foo.localhost/x.png");
  bad("http://127.0.0.1/x.png");
  bad("http://[::1]/x.png");
  bad("http://0.0.0.0/x.png");
});

test("httpUrl: recusa faixas privadas e link-local", () => {
  bad("http://10.1.2.3/x.png");
  bad("http://192.168.1.10/x.png");
  bad("http://172.16.0.1/x.png");
  bad("http://172.31.255.255/x.png");
  bad("http://169.254.169.254/latest/meta-data"); // metadata endpoint clássico
  bad("http://[fc00::1]/x.png"); // IPv6 ULA
});

test("httpUrl: recusa protocolo não-http e lixo", () => {
  bad("ftp://example.com/a.png");
  bad("file:///etc/passwd");
  bad("javascript:alert(1)");
  bad("não é url");
  bad("");
});

// ---------- publicFetch (sourceUrl que o servidor baixa) ----------
// O lookup do socket julga cada endereço resolvido com isPrivateAddress; o IP
// literal não passa por DNS, então o assertPublicHttpsUrl julga pelo texto.

test("isPrivateAddress: IPv4 fora da internet pública", () => {
  for (const ip of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "100.127.255.255", "127.0.0.1",
    "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "198.18.0.1", "224.0.0.1", "255.255.255.255",
  ]) assert.ok(isPrivateAddress(ip), `deveria recusar ${ip}`);
});

test("isPrivateAddress: IPv6 privado, loopback e IPv4 embutido", () => {
  for (const ip of [
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe", "[::1]",
  ]) assert.ok(isPrivateAddress(ip), `deveria recusar ${ip}`);
});

test("isPrivateAddress: público passa, lixo não", () => {
  for (const ip of [
    "8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.32.0.1",
    "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808",
  ]) assert.ok(!isPrivateAddress(ip), `deveria aceitar ${ip}`);
  assert.ok(isPrivateAddress("não-é-ip"));
});

test("assertPublicHttpsUrl: recusa nome reservado, IP literal privado e http", () => {
  for (const u of [
    "https://localhost/x", "https://foo.localhost/x", "https://localhost./x",
    "https://printer.local/x", "https://metadata.google.internal/x",
    "https://127.0.0.1/x", "https://2130706433/x", "https://0x7f.1/x",
    "https://[::ffff:127.0.0.1]/x", "https://[fe80::1]/x",
    "https://100.64.0.1/x", "https://169.254.169.254/latest/meta-data",
    "http://example.com/x", "não é url",
  ]) assert.throws(() => assertPublicHttpsUrl(u), undefined, `deveria recusar ${u}`);
  assert.equal(assertPublicHttpsUrl("https://cdn.example.com/a.woff2").host, "cdn.example.com");
});

test("fetchPublicHttps: barra host privado antes de abrir conexão", async () => {
  await assert.rejects(
    fetchPublicHttps("https://127.0.0.1/x", { timeoutMs: 1000, maxBytes: 1024 }),
    /Host não permitido/,
  );
});

// ---------- frame local (sapiens_video startImagePath/endImagePath) ----------
// Cobre os guards que barram ANTES de qualquer rede/disco: detecção de mime por
// magic bytes, recusa no transporte remoto (leitura de arquivo do host) e o
// conflito path vs id/url. São os pontos que a paridade com o site não pode furar.

test("detectImageMime: reconhece PNG/JPEG/WebP por magic bytes", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const webp = Buffer.concat([
    Buffer.from("RIFF", "ascii"),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from("WEBP", "ascii"),
  ]);
  assert.equal(detectImageMime(png), "image/png");
  assert.equal(detectImageMime(jpeg), "image/jpeg");
  assert.equal(detectImageMime(webp), "image/webp");
});

test("detectImageMime: recusa o que não é PNG/JPEG/WebP", () => {
  assert.equal(detectImageMime(Buffer.from([0x00, 0x01, 0x02, 0x03])), null);
  assert.equal(detectImageMime(Buffer.from("GIF89a", "ascii")), null);
  assert.equal(detectImageMime(Buffer.from("%PDF-1.7", "ascii")), null);
  assert.equal(detectImageMime(Buffer.alloc(0)), null);
});

test("localFrameReferences: sem path devolve vazio (não toca disco)", async () => {
  assert.deepEqual(await localFrameReferences({ action: "create" }), []);
});

test("localFrameReferences: recusa arquivo local no transporte REMOTO", async () => {
  await runWithSessionToken("token-remoto-de-teste", async () => {
    await assert.rejects(
      () => localFrameReferences({ action: "create", startImagePath: "/qualquer/1.png" }),
      /só funciona no MCP instalado/i,
    );
  });
});

test("localFrameReferences: path + id juntos é conflito (barra antes do disco)", async () => {
  await assert.rejects(
    () =>
      localFrameReferences({
        action: "create",
        startImagePath: "/x/1.png",
        startImageId: "abc123",
      }),
    /escolha UMA via/i,
  );
  await assert.rejects(
    () =>
      localFrameReferences({
        action: "create",
        endImagePath: "/x/2.png",
        endImageUrl: "https://cdn.sapiensinteticos.com/x.png",
      }),
    /escolha UMA via/i,
  );
});

test("localFrameReferences: arquivo inexistente dá erro claro no stdio", async () => {
  await assert.rejects(
    () =>
      localFrameReferences({
        action: "create",
        startImagePath: "/caminho/que/nao/existe/zzz-9f3a.png",
      }),
    /Não achei\/li o arquivo/i,
  );
});

// ---------- paridade "operar a conta" (schemas) ----------
// action=lists foi removida (query repertorio:listLists não existe mais): o
// schema tem que RECUSAR, não deixar chamar a função morta.

test("repertorioSchema: recusa a action 'lists' removida", () => {
  assert.throws(() => repertorioSchema.parse({ action: "lists", userId: "x" }), ZodError);
  // as demais reads continuam válidas
  assert.doesNotThrow(() => repertorioSchema.parse({ action: "list", userId: "x" }));
});

test("profileSchema: aceita as escritas novas (follow/bio/@)", () => {
  assert.doesNotThrow(() => profileSchema.parse({ action: "follow", followingId: "u1" }));
  assert.doesNotThrow(() => profileSchema.parse({ action: "unfollow", followingId: "u1" }));
  assert.doesNotThrow(() => profileSchema.parse({ action: "update_bio", bio: "oi" }));
  assert.doesNotThrow(() => profileSchema.parse({ action: "update_username", newUsername: "luca_x" }));
  // action fora do enum é recusada
  assert.throws(() => profileSchema.parse({ action: "nuke_account" }), ZodError);
});

test("characterSchema: aceita a gestão de imagem nova", () => {
  assert.doesNotThrow(() => characterSchema.parse({ action: "remove_image", characterId: "c1", imageUrl: "https://cdn.x/a.png" }));
  assert.doesNotThrow(() => characterSchema.parse({ action: "set_main_image", characterId: "c1", imageUrl: "https://cdn.x/a.png" }));
  assert.doesNotThrow(() => characterSchema.parse({ action: "reorder_images", characterId: "c1", orderedUrls: ["https://cdn.x/a.png", "https://cdn.x/b.png"] }));
  assert.doesNotThrow(() => characterSchema.parse({ action: "delete", characterId: "c1" }));
});

// ---------- Leva B: aitag favoritos (profile) + chat anexo/Tese (community) ----------

test("profileSchema: aceita os favoritos de ferramentas (aitag)", () => {
  assert.doesNotThrow(() => profileSchema.parse({ action: "favorite_tool", toolId: "t1" }));
  assert.doesNotThrow(() => profileSchema.parse({ action: "favorite_lists" }));
  assert.doesNotThrow(() => profileSchema.parse({ action: "create_favorite_list", listName: "Design" }));
  assert.doesNotThrow(() => profileSchema.parse({ action: "add_to_favorite_list", toolId: "t1", listId: "l1" }));
  assert.doesNotThrow(() => profileSchema.parse({ action: "remove_from_favorite_list", toolId: "t1", listId: "l1" }));
  assert.doesNotThrow(() => profileSchema.parse({ action: "delete_favorite_list", listId: "l1" }));
});

test("gallerySchema: aceita o upload de peça de fora pelas três entradas", () => {
  assert.doesNotThrow(() =>
    gallerySchema.parse({
      action: "upload",
      sourceUrl: "https://cdn.magnific.ai/render.png",
      uploadedSource: "magnific",
      note: "seedance frame 12",
    }),
  );
  assert.doesNotThrow(() => gallerySchema.parse({ action: "upload", filePath: "C:/tmp/a.png" }));
  assert.doesNotThrow(() => gallerySchema.parse({ action: "upload", base64: "iVBORw0KGgo=", mimeType: "image/png" }));
  // as actions antigas seguem inteiras
  assert.doesNotThrow(() => gallerySchema.parse({ action: "publish", imageId: "img1" }));
  assert.throws(() => gallerySchema.parse({ action: "import" }), ZodError);
});

// Caixa ftyp mínima de ISO BMFF: tamanho, "ftyp", marca principal, versão e as compatíveis.
function ftyp(principal, ...compat) {
  const corpo = Buffer.concat([Buffer.from("ftyp"), Buffer.from(principal), Buffer.alloc(4), ...compat.map((c) => Buffer.from(c))]);
  const tam = Buffer.alloc(4);
  tam.writeUInt32BE(corpo.length + 4);
  return Buffer.concat([tam, corpo]);
}

test("mimeDosBytes: o tipo sai do conteúdo, nunca do nome", () => {
  assert.equal(mimeDosBytes(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")), "image/png");
  assert.equal(mimeDosBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), "image/jpeg");
  assert.equal(mimeDosBytes(Buffer.from("GIF89a\x01\x00", "latin1")), "image/gif");
  assert.equal(mimeDosBytes(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")])), "image/webp");
  assert.equal(mimeDosBytes(ftyp("avif", "mif1", "miaf")), "image/avif");
  assert.equal(mimeDosBytes(ftyp("mif1", "avif")), "image/avif");
  assert.equal(mimeDosBytes(ftyp("isom", "iso2", "avc1", "mp41")), "video/mp4");
  assert.equal(mimeDosBytes(ftyp("qt  ", "qt  ")), "video/quicktime");
  // HEIC tem o mesmo ftyp do mp4 e não é peça que a galeria hospeda
  assert.equal(mimeDosBytes(ftyp("heic", "mif1", "heic")), undefined);
  // texto não é peça: o .env.local, uma chave, um JSON
  assert.equal(mimeDosBytes(Buffer.from("CONVEX_DEPLOY_KEY=prod:abc\n")), undefined);
  assert.equal(mimeDosBytes(Buffer.from("-----BEGIN OPENSSH PRIVATE KEY-----\n")), undefined);
  assert.equal(mimeDosBytes(Buffer.from("{\"ok\":true}")), undefined);
  assert.equal(mimeDosBytes(Buffer.alloc(0)), undefined);
});

test("lerPecaLocal: extensão fora da lista nem abre o arquivo, e texto com nome de imagem não sobe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "galeria-peca-"));
  try {
    // arquivos que nem existem: se o helper os abrisse, o erro seria ENOENT
    await assert.rejects(lerPecaLocal(join(dir, ".env.local"), false), /não é peça\. Nada foi lido/);
    await assert.rejects(lerPecaLocal(join(dir, "id_ed25519"), true), /não é peça/);
    // vídeo entra pela ponte (ingest), não pelo upload
    await assert.rejects(lerPecaLocal(join(dir, "take.mp4"), false), /não é peça/);

    const disfarce = join(dir, "segredo.png");
    await writeFile(disfarce, "CONVEX_DEPLOY_KEY=prod:abc\n");
    await assert.rejects(lerPecaLocal(disfarce, false), /"segredo\.png" não é imagem que a galeria aceita/);
    await assert.rejects(lerPecaLocal(disfarce, true), /não é imagem nem vídeo/);

    // nome errado, conteúdo certo: passa com o mime dos bytes
    const jpgComNomeDePng = join(dir, "frame.png");
    await writeFile(jpgComNomeDePng, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    assert.equal((await lerPecaLocal(jpgComNomeDePng, false)).mimeType, "image/jpeg");

    const take = join(dir, "take.mp4");
    await writeFile(take, ftyp("isom", "mp41"));
    assert.equal((await lerPecaLocal(take, true)).mimeType, "video/mp4");
    // vídeo com nome de imagem não passa no upload
    const videoComNomeDePng = join(dir, "take.png");
    await writeFile(videoComNomeDePng, ftyp("isom", "mp41"));
    await assert.rejects(lerPecaLocal(videoComNomeDePng, false), /não é imagem que a galeria aceita/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("communitySchema: aceita anexo do acervo + asTese, valida kind", () => {
  assert.doesNotThrow(() =>
    communitySchema.parse({ action: "send", content: "ouçam essa", mediaAssetKind: "track", mediaAssetId: "trk1" }),
  );
  assert.doesNotThrow(() => communitySchema.parse({ action: "send", content: "minha tese", asTese: true }));
  // kind fora do union é recusado
  assert.throws(
    () => communitySchema.parse({ action: "send", content: "x", mediaAssetKind: "pdf", mediaAssetId: "y" }),
    ZodError,
  );
});

// Os três campos que o backend sempre aceitou e a tool não passava. Sem `lang`,
// canal de rede internacional reescreve a copy sozinho dois segundos depois de
// enfileirar (e devolveu português pedindo inglês, em 06/09/2026, na copy da
// Aria). Sem `assetPageAssetId`, a peça só acha a obra quando a assetUrl bate
// letra a letra, então a versão web de um master nasce órfã de ficha.
test("distributionSchema: queue aceita título público, legendas e localizações do YouTube", () => {
  assert.doesNotThrow(() =>
    distributionSchema.parse({
      action: "queue",
      title: "corte excellence",
      channel: "youtube-2",
      lang: "en",
      publicTitle: "DHH on why excellence needs no justification",
      assetUrl: "https://sapiensinteticos.b-cdn.net/cortes/dhh/excellence-sursum-1a2b3c4d.mp4",
      assetKind: "video",
      captionTracks: [
        { lang: "en", url: "https://sapiensinteticos.b-cdn.net/cortes/dhh/excellence.en-1a2b3c4d.srt" },
        { lang: "pt-BR", url: "https://sapiensinteticos.b-cdn.net/cortes/dhh/excellence.pt-BR-1a2b3c4d.srt", name: "Português" },
      ],
      localizations: [{ lang: "pt-BR", title: "DHH: excelência não precisa de justificativa", description: "Trecho de..." }],
    }),
  );
  // título do YouTube tem teto de 100; mais de 4 faixas é recusa já no cliente
  assert.throws(() =>
    distributionSchema.parse({ action: "queue", title: "t", channel: "youtube", publicTitle: "x".repeat(101) }),
  );
  assert.throws(() =>
    distributionSchema.parse({
      action: "queue",
      title: "t",
      channel: "youtube",
      captionTracks: Array.from({ length: 5 }, (_, i) => ({ lang: `l${i}`, url: "https://a.b-cdn.net/x.srt" })),
    }),
  );
});

test("distributionSchema: queue aceita lang, assetPagePath e assetPageAssetId", () => {
  assert.doesNotThrow(() =>
    distributionSchema.parse({
      action: "queue",
      title: "take-02",
      channel: "bluesky-4",
      copy: "I spend my nights putting other people together.",
      lang: "en",
      assetUrl: "https://sapiensinteticos.b-cdn.net/x/take-02-web.mp4",
      assetKind: "video",
      assetPageAssetId: "jd719afa3my34v9xt20w2ke3ys8dw0y7",
    }),
  );
  assert.doesNotThrow(() =>
    distributionSchema.parse({
      action: "queue",
      title: "take-02",
      channel: "bluesky-4",
      assetPagePath: "/video/jd719afa3my34v9xt20w2ke3ys8dw0y7",
    }),
  );
  // os três seguem opcionais: peça em pt no canal de pt não precisa de nenhum
  assert.doesNotThrow(() =>
    distributionSchema.parse({ action: "queue", title: "t", channel: "instagram" }),
  );
  // língua fora do par que o backend valida é recusada aqui, não lá
  assert.throws(
    () => distributionSchema.parse({ action: "queue", title: "t", channel: "bluesky", lang: "es" }),
    ZodError,
  );
});

// A capa de Reel e o colaborador do Instagram pela conversa (11/11/2026): a
// ação capa monta o molde no servidor, e o colaborador entra no queue e no edit.
test("distributionSchema: capa aceita as duas linhas e os ajustes do molde; colaborador entra no queue e no edit", () => {
  assert.doesNotThrow(() =>
    distributionSchema.parse({
      action: "capa",
      itemId: "jd719afa3my34v9xt20w2ke3ys8dw0y7",
      capaDestaque: "She keeps",
      capaTitulo: "The voice",
      capaFrameAt: 3.5,
      capaAssinatura: "borderless",
      capaPatina: "forte",
      capaEncaixe: "inteira",
      capaFoco: "50% 35%",
    }),
  );
  // sem peça: só monta, a partir de uma imagem ou de um vídeo
  assert.doesNotThrow(() =>
    distributionSchema.parse({ action: "capa", capaTitulo: "The voice", capaBaseUrl: "https://sapiensinteticos.b-cdn.net/a.jpg" }),
  );
  // linha de parágrafo, pátina inventada e segundo negativo param aqui
  assert.throws(() => distributionSchema.parse({ action: "capa", capaDestaque: "x".repeat(41) }), ZodError);
  assert.throws(() => distributionSchema.parse({ action: "capa", capaTitulo: "x", capaPatina: "suave" }), ZodError);
  assert.throws(() => distributionSchema.parse({ action: "capa", capaTitulo: "x", capaFrameAt: -1 }), ZodError);

  assert.doesNotThrow(() =>
    distributionSchema.parse({ action: "queue", title: "t", channel: "instagram", igCollaborators: ["helenai.wtf", "@borderle2s"] }),
  );
  assert.doesNotThrow(() => distributionSchema.parse({ action: "edit", itemId: "x", igCollaborators: [] }));
  // a Meta para em 3
  assert.throws(
    () => distributionSchema.parse({ action: "queue", title: "t", channel: "instagram", igCollaborators: ["a", "b", "c", "d"] }),
    ZodError,
  );
});

// A assinatura do vídeo (23/09/2026): a chave da ficha pela conversa, e o
// queue que já nasce assinado. signed é boolean de verdade, não string.
const O_CARRO = `O guarda colou a multa no para-brisa e o carro de pele resolveu o recurso num espirro só.

O melhor nem é o papel voando na cara dele, é a plateia atrás levantando os braços como se fosse gol. Vídeo gerado, caso alguém duvide do seguro desse veículo.`;

test("legenda de obra: título passa, narração da cena é recusada nas contas da casa e do dono", () => {
  const no = (channel, copy, resto = {}) => julgaLegenda({ channel, copy, categoria: "arte", temMidia: true, ...resto });
  for (const t of ["Appeal filed.", "Nada a esconder", "Ele só levantou pra achar um lugar maior pra deitar."]) {
    assert.equal(no("instagram-pro", t), null, t);
  }
  assert.match(no("instagram-pro", O_CARRO).recusa, /NÃO entrou na fila/);
  assert.match(no("threads", "Uma linha.\nOutra linha.").recusa, /mais de uma linha/);
  assert.match(no("instagram", "Vídeo gerado").recusa, /gerada/);
  assert.match(no("threads-pro", "The AI sorted my cables").recusa, /IA/);
  assert.match(no("threads", O_CARRO, { categoria: "personagem" }).recusa, /recusada/);
  // Link e hashtag não contam, e "ia" minúsculo é verbo.
  assert.equal(no("threads", `Eu ia embora https://www.sapiensinteticos.com/video/${"x".repeat(90)} #arte`), null);
});

test("legenda de obra: no X e no TikTok a saudação com marcação passa, a cena narrada não (R123)", () => {
  const no = (channel, copy) => julgaLegenda({ channel, copy, categoria: "arte", temMidia: true });
  const RAPOSA = "A raposa abriu a caixa e achou a própria sala lá dentro. Aí alguém abriu o teto dela.\n\nFeliz Natal! 🎄\n\nSegundo presente, feito no HappyWan, da @Alibaba_Wan, no @HelloCivitai.";
  for (const canal of ["x", "x-buffer", "tiktok", "tiktok-buffer"]) {
    assert.equal(no(canal, "Feliz Natal! 🎄\n\n@Alibaba_Wan @HelloCivitai"), null, canal);
    assert.match(no(canal, RAPOSA).recusa, /NÃO entrou na fila/, canal);
    assert.equal(no(canal, `Prompt Share\n\n${"Documentary photograph. ".repeat(20)}`), null, canal);
  }
});

test("legenda de obra: fora das contas da casa avisa, e o que explica por ofício passa", () => {
  const no = (channel, resto = {}) => julgaLegenda({ channel, copy: O_CARRO, categoria: "arte", temMidia: true, ...resto });
  assert.match(no("x-buffer-2").aviso, /LEGENDA DEMAIS/);
  assert.match(no("bluesky-2").aviso, /LEGENDA DEMAIS/);
  assert.match(no("instagram-pro", { categoria: undefined }).aviso, /se esta peça é obra/);
  assert.equal(no("youtube"), null);
  assert.equal(no("linkedin"), null);
  assert.equal(no("instagram-3", { categoria: "personagem" }), null);
  assert.equal(no("instagram-pro", { categoria: "tecnico" }), null);
  assert.equal(no("instagram-pro", { aprovada: true }), null);
  assert.equal(no("instagram-pro", { temMidia: false }), null);
  assert.equal(no("instagram-pro", { format: "instagram_story" }), null);
});

test("sapiens_distribution queue: a recusa da legenda sai antes de tocar o servidor", async () => {
  const chamadas = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (...a) => {
    chamadas.push(a);
    throw new Error("rede não devia ser chamada");
  };
  try {
    await assert.rejects(
      runWithSessionToken("token-de-teste", () =>
        distribution({
          action: "queue",
          title: "Carro de pele",
          channel: "instagram-pro",
          categoria: "arte",
          copy: O_CARRO,
          assetUrl: "https://sapiensinteticos.b-cdn.net/a.mp4",
        }),
      ),
      /Legenda recusada/,
    );
    assert.equal(chamadas.length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("distributionSchema: sign e queue aceitam signed", () => {
  assert.doesNotThrow(() =>
    distributionSchema.parse({ action: "sign", itemId: "k57abc", signed: true }),
  );
  // sem signed, o handler liga (default true)
  assert.doesNotThrow(() => distributionSchema.parse({ action: "sign", itemId: "k57abc" }));
  assert.doesNotThrow(() =>
    distributionSchema.parse({ action: "queue", title: "t", channel: "bluesky-5", signed: true }),
  );
  assert.throws(
    () => distributionSchema.parse({ action: "sign", itemId: "k57abc", signed: "sim" }),
    ZodError,
  );
});

// O story do Instagram pela conversa (24/09/2026): o format da peça no queue.
// Só o story existe como valor; formato livre viraria campo que ninguém lê.
test("distributionSchema: queue aceita format instagram_story e nada além", () => {
  assert.doesNotThrow(() =>
    distributionSchema.parse({ action: "queue", title: "t", channel: "instagram-pro", format: "instagram_story" }),
  );
  assert.throws(
    () => distributionSchema.parse({ action: "queue", title: "t", channel: "instagram", format: "reels" }),
    ZodError,
  );
});

// A assinatura da linhagem (24/09/2026): o carimbo segue quem assina, e a Aria
// assina com a marca própria. Estilo fora dos três e marca acima do canto caem.
test("distributionSchema: lineage-save aceita assinatura", () => {
  assert.doesNotThrow(() =>
    distributionSchema.parse({
      action: "lineage-save",
      slug: "aria",
      assinatura: { estilo: "propria", marca: "Velourie", padrao: true },
    }),
  );
  assert.doesNotThrow(() => distributionSchema.parse({ action: "lineage-save", slug: "aria", assinatura: null }));
  assert.throws(
    () => distributionSchema.parse({ action: "lineage-save", slug: "aria", assinatura: { estilo: "logo" } }),
    ZodError,
  );
  assert.throws(
    () =>
      distributionSchema.parse({
        action: "lineage-save",
        slug: "aria",
        assinatura: { estilo: "propria", marca: "x".repeat(30) },
      }),
    ZodError,
  );
});

test("distributionSchema: tree lê e tree-mark leva as células da linhagem", () => {
  assert.doesNotThrow(() => distributionSchema.parse({ action: "tree" }));
  assert.doesNotThrow(() => distributionSchema.parse({ action: "tree", slug: "ad-infinitum" }));
  assert.doesNotThrow(() =>
    distributionSchema.parse({
      action: "tree-mark",
      slug: "sursum",
      celulas: [
        { rede: "email", handle: "canal@exemplo.com" },
        { rede: "instagram", canal: "instagram-6" },
        { rede: "fanvue", dispensada: true },
      ],
    }),
  );
  // Célula sem rede não é célula.
  assert.throws(
    () => distributionSchema.parse({ action: "tree-mark", slug: "sursum", celulas: [{ handle: "x" }] }),
    ZodError,
  );
});

// ---------- clientIdentity (o motor do outro lado do MCP) ----------

import { getClientName, runWithClientHint, sanitizeClientName } from "../dist/clientIdentity.js";

test("sanitizeClientName: uma linha limpa, teto de 120, nada que não seja string", () => {
  assert.equal(sanitizeClientName("  claude-code \n"), "claude-code");
  assert.equal(sanitizeClientName("a\u0000b\u001fc"), "a b c");
  assert.equal(sanitizeClientName("x".repeat(300)).length, 120);
  assert.equal(sanitizeClientName(""), undefined);
  assert.equal(sanitizeClientName(42), undefined);
  assert.equal(sanitizeClientName(undefined), undefined);
});

test("runWithClientHint: a pista existe só dentro da chamada", () => {
  assert.equal(getClientName(), undefined);
  const dentro = runWithClientHint("cursor", () => getClientName());
  assert.equal(dentro, "cursor");
  assert.equal(getClientName(), undefined);
  assert.equal(runWithClientHint("", () => getClientName()), undefined);
  assert.equal(runWithClientHint("ua:Claude-User/1.0", () => getClientName()), "ua:Claude-User/1.0");
});

// ---------- sapiens_image action=status (a leitura depois do Timeout) ----------

import { mensagemDeTimeout } from "../dist/convexClient.js";
import { ONDE_CONFERIR_INGEST } from "../dist/tools/gallery.js";
import {
  imageSchema,
  lerGeracoesRecentes,
  ONDE_CONFERIR_GENERATE,
  ONDE_CONFERIR_UPSCALE_SOMBRA,
} from "../dist/tools/image.js";

test("imageSchema: action=status existe e não pede prompt nem peça", () => {
  assert.equal(imageSchema.parse({ action: "status" }).action, "status");
});

test("mensagemDeTimeout: o generate aponta o status, não o 'status do mesmo tool' genérico", () => {
  const generica = mensagemDeTimeout("action x:y");
  assert.match(generica, /NÃO repita/);
  assert.match(generica, /`get`\/`list`\/`status` do mesmo tool/);

  const daImagem = mensagemDeTimeout("action desktopMcp:generateImageOnline", ONDE_CONFERIR_GENERATE);
  assert.match(daImagem, /NÃO repita/);
  assert.match(daImagem, /sapiens_image action=status/);
  assert.doesNotMatch(daImagem, /do mesmo tool/);

  const daFicha = mensagemDeTimeout("action imageUpscale:aumentarResolucao", ONDE_CONFERIR_UPSCALE_SOMBRA);
  assert.match(daFicha, /sapiens_image action=status/);
  assert.match(daFicha, /Resolução ampliada:/);

  // Regra da casa: sem travessão na mensagem que o agente lê.
  for (const m of [generica, daImagem, daFicha]) assert.doesNotMatch(m, /—/);
});

test("mensagemDeTimeout: o ingest diz que não cobra, onde a peça aparece e que repetir não duplica", () => {
  const doIngest = mensagemDeTimeout("action externalIngestNode:mcpIngestFromStorage", ONDE_CONFERIR_INGEST);
  assert.match(doIngest, /sapiens_gallery action=list/);
  assert.match(doIngest, /não há cobrança/);
  assert.match(doIngest, /o mesmo arquivo não duplica/);
  assert.doesNotMatch(doIngest, /—|do mesmo tool/);
});

test("lerGeracoesRecentes: gerando ganha a idade, e passa a presa aos 15 minutos", () => {
  const agora = 1_000_000_000_000;
  const min = 60_000;
  const r = lerGeracoesRecentes(
    [
      { imageId: "a", estado: "gerando", createdAt: agora - 2 * min - 5_000 },
      { imageId: "b", estado: "pronta", createdAt: agora - 3 * min, url: "https://cdn/x.webp" },
      { imageId: "c", estado: "gerando", createdAt: agora - 16 * min },
      { imageId: "d", estado: "falhou", createdAt: agora - 20 * min },
    ],
    agora,
  );
  assert.equal(r.count, 4);
  assert.equal(r.gerando, 1);
  assert.deepEqual(
    r.items.map((i) => [i.imageId, i.estado, i.haMinutos]),
    [
      ["a", "gerando", 2],
      ["b", "pronta", 3],
      ["c", "presa", 16],
      ["d", "falhou", 20],
    ],
  );
  assert.equal(r.items[1].url, "https://cdn/x.webp");
  assert.match(r.leitura, /NÃO gere de novo/);
});

test("lerGeracoesRecentes: conta sem geração recente volta vazia, sem quebrar", () => {
  const r = lerGeracoesRecentes([], Date.now());
  assert.deepEqual([r.count, r.gerando, r.items], [0, 0, []]);
  assert.equal(r.truncado, undefined);
});

test("lerGeracoesRecentes: presa conta do claim do render, igual à varredura do servidor", () => {
  const agora = 1_000_000_000_000;
  const min = 60_000;
  const r = lerGeracoesRecentes(
    // Criada no site há 20 min e reivindicada pelo MCP há 5: o render pago ainda vale.
    [{ imageId: "a", estado: "gerando", createdAt: agora - 20 * min, renderClaimedAt: agora - 5 * min }],
    agora,
    true,
  );
  assert.equal(r.items[0].estado, "gerando");
  assert.equal(r.items[0].haMinutos, 20);
  assert.equal(r.truncado, true);
});

// ---------- skills: frontmatter no spec aberto (agentskills.io) ----------
//
// O validador do spec lê o SKILL.md com YAML estrito. Sete skills quebravam
// ali por um ": " na description sem aspas, e o `source:` no topo é campo que
// o spec não tem (22/10/2026).

import { SKILLS, renderSkill } from "../dist/skills.js";

const CAMPOS_DO_SPEC = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);

function frontmatterDe(md) {
  const m = md.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, "abre com bloco de frontmatter");
  return m[1].split("\n");
}

test("renderSkill: todo SKILL.md servido passa no spec aberto", () => {
  const skills = Object.values(SKILLS);
  assert.ok(skills.length > 0);
  for (const s of skills) {
    const linhas = frontmatterDe(renderSkill(s));
    const topo = linhas.filter((l) => !/^\s/.test(l)).map((l) => l.split(":")[0]);
    for (const campo of topo) assert.ok(CAMPOS_DO_SPEC.has(campo), `${s.name}: "${campo}" não é campo do spec`);
    assert.match(s.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${s.name}: slug do spec`);
    assert.ok(s.name.length <= 64, `${s.name}: name até 64`);
    assert.ok(s.description.length <= 1024, `${s.name}: description até 1024`);
    // Entre aspas duplas, e o que o parser lê de volta é a description inteira.
    const desc = linhas.find((l) => l.startsWith("description: ")).slice("description: ".length);
    assert.equal(JSON.parse(desc), s.description, `${s.name}: description entre aspas e íntegra`);
  }
});

test("renderSkill: ': ', aspas e quebra de linha na description não vazam pro YAML", () => {
  const md = renderSkill({ name: "x", title: "X", description: 'Use quando: ela pede "isso" # já\nou aquilo', body: "corpo" });
  const linhas = frontmatterDe(md);
  assert.deepEqual(linhas, [
    "name: x",
    'description: "Use quando: ela pede \\"isso\\" # já\\nou aquilo"',
    "metadata:",
    "  source: sapiens-mcp (sapiensinteticos.com)",
  ]);
});

// ---------- sapiens_meta action=api: a conta da API, só leitura ----------
//
// O backend (mcpConta:mcpApiStatus) manda os números crus; o lerContaDaApi
// escreve o resumo na voz da casa. O que importa: dólar separado das Sinapses,
// stablecoin (nunca "cripto"), sem em-dash, e a regra do só leitura sempre junto.

import { lerContaDaApi, usd } from "../dist/tools/contaApi.js";

const CONTA_CRUA = {
  aberta: true,
  saldoUsd: 5,
  reservadoUsd: 1.25,
  livreUsd: 3.75,
  testeUsd: 0.4,
  testeVenceEm: Date.UTC(2026, 10, 10),
  gastoHojeUsd: 0.027,
  chaves: [
    { nome: "lote", prefixo: "sk-sapiens-ab12…9f3c", tetoDiaUsd: 2, gastoHojeUsd: 0.15, ultimoUsoEm: Date.UTC(2026, 9, 31), revogada: false },
    { nome: "velha", prefixo: "sk-sapiens-cd34…0a1b", tetoDiaUsd: null, gastoHojeUsd: 0, ultimoUsoEm: null, revogada: true },
  ],
  recargaAutomatica: { tipo: "stablecoin", modo: "pacote", ativa: true, gatilhoUsd: 2, pacoteUsd: 10, tetoMensalUsd: 100, usadoNoMesUsd: 20, estado: "ligada" },
  rendimento: { ligado: true, cofre: "Gauntlet USDC Prime (Morpho)", termo: "2026-10-23", termoAtual: "2026-10-31", aceitoEm: 123, termoVencido: true },
  links: {
    api: "https://www.sapiensinteticos.com/dashboard/developers#api",
    carteira: "https://www.sapiensinteticos.com/dashboard/developers#carteira",
    conectarClaude: "https://www.sapiensinteticos.com/conectar-claude",
  },
};

test("contaApi: usd na régua da casa (vírgula, centavo quebrado até 4 casas)", () => {
  assert.equal(usd(3.75), "US$ 3,75");
  assert.equal(usd(0.027), "US$ 0,027");
  assert.equal(usd(0), "US$ 0,00");
  assert.equal(usd(1234.5), "US$ 1.234,50");
});

test("contaApi: resumo curto em pt-BR, stablecoin, dólar à parte e a regra do só leitura", () => {
  const out = lerContaDaApi(CONTA_CRUA);
  assert.match(out.resumo, /Saldo da API: US\$ 5,00, livre US\$ 3,75 \(US\$ 1,25 preso em chamada aberta\)/);
  assert.match(out.resumo, /separado das Sinapses/);
  assert.match(out.resumo, /US\$ 0,40 é crédito de teste e vence em 10\/11/);
  assert.match(out.resumo, /1 chave ativa, 1 revogada/);
  assert.match(out.resumo, /stablecoin \(USDC na Base\) ligada: quando o livre cai abaixo de US\$ 2,00, pelo menos US\$ 10,00 por vez, até US\$ 100,00 no mês \(US\$ 20,00 usados\)/);
  assert.match(out.resumo, /aceite o termo novo/);
  assert.match(out.regra, /Só leitura/);
  assert.match(out.regra, /developers#api/);
  for (const texto of [out.resumo, out.regra]) {
    assert.doesNotMatch(texto, /—/);
    assert.doesNotMatch(texto, /cripto/i);
  }
  assert.equal(out.saldo.livreUsd, 3.75);
  assert.equal(out.chaves[0].ultimoUsoEm, "2026-10-31T00:00:00.000Z");
  assert.equal(out.chaves[1].ultimoUsoEm, null);
  assert.equal(out.saldo.testeVenceEm, "2026-11-10T00:00:00.000Z");
});

test("contaApi: o \"Usar na API\" (carteira como saldo) não inventa teto do mês e aponta o limite gravado na carteira", () => {
  const out = lerContaDaApi({
    ...CONTA_CRUA,
    recargaAutomatica: { tipo: "stablecoin", modo: "carteira", ativa: true, gatilhoUsd: 2, pacoteUsd: 5, tetoMensalUsd: null, usadoNoMesUsd: 15, estado: "ligada" },
  });
  assert.match(
    out.resumo,
    /A API consome da sua carteira em stablecoin \(USDC na Base\) quando o livre cai abaixo de US\$ 2,00, pelo menos US\$ 5,00 por vez, até o limite que você gravou na carteira \(no site\)\. Este mês já saíram US\$ 15,00 dali\./,
  );
  assert.doesNotMatch(out.resumo, /1\.000\.000/);
  assert.doesNotMatch(out.resumo, /no mês \(/);
  assert.doesNotMatch(out.resumo, /entra US/);
  assert.doesNotMatch(out.resumo, /—/);
});

test("contaApi: recarga no cartão entra o pacote fechado, com o teto do mês", () => {
  const out = lerContaDaApi({
    ...CONTA_CRUA,
    recargaAutomatica: { tipo: "cartao", modo: "pacote", ativa: true, gatilhoUsd: 5, pacoteUsd: 25, tetoMensalUsd: 100, usadoNoMesUsd: 0, estado: "ligada" },
  });
  assert.match(out.resumo, /Recarga automática no cartão ligada: quando o livre cai abaixo de US\$ 5,00, entra US\$ 25,00, até US\$ 100,00 no mês \(US\$ 0,00 usados\)\./);
});

test("contaApi: sem recarga, sem chave e porta fechada (admin) viram linha curta", () => {
  const out = lerContaDaApi({
    ...CONTA_CRUA,
    aberta: false,
    testeUsd: 0,
    testeVenceEm: null,
    reservadoUsd: 0,
    chaves: [],
    recargaAutomatica: { tipo: null, modo: null, ativa: false, gatilhoUsd: null, pacoteUsd: null, tetoMensalUsd: null, usadoNoMesUsd: null, estado: "desligada" },
    rendimento: { ligado: false, cofre: "Gauntlet USDC Prime (Morpho)", termo: null, aceitoEm: null, termoVencido: false },
  });
  assert.doesNotMatch(out.resumo, /preso em chamada/);
  assert.doesNotMatch(out.resumo, /teste/);
  assert.match(out.resumo, /Nenhuma chave ativa/);
  assert.match(out.resumo, /Recarga automática desligada\./);
  assert.doesNotMatch(out.resumo, /Rendimento/);
  assert.match(out.resumo, /fechada pro público/);
});

test("a prévia da imagem vai pro chat como bloco image, fora do JSON, e só se couber", async () => {
  const { separarImagens, imagemQueCabe, IMAGENS_NO_CHAT, IMAGEM_NO_CHAT_MAX_B64 } = await import("../dist/imagensNoChat.js");
  const { resto, imagens } = separarImagens({ imageId: "abc", [IMAGENS_NO_CHAT]: [{ data: "UklGRg==", mimeType: "image/webp" }] });
  assert.deepEqual(resto, { imageId: "abc" });
  assert.deepEqual(imagens, [{ data: "UklGRg==", mimeType: "image/webp" }]);
  // Sem a chave, nada muda; base64 vazio, grande demais ou de outro tipo não vai.
  assert.deepEqual(separarImagens({ a: 1 }), { resto: { a: 1 }, imagens: [] });
  assert.deepEqual(imagemQueCabe("", "image/webp"), []);
  assert.deepEqual(imagemQueCabe("x".repeat(IMAGEM_NO_CHAT_MAX_B64 + 1), "image/webp"), []);
  assert.deepEqual(imagemQueCabe("UklGRg==", "image/svg+xml"), []);
});

// ---------- sapiens_meta action=biblioteca: o que a casa tem aberto ----------
//
// O catálogo mora no site (freeStuff.mjs + o filtro SFW do Civitai) e chega por
// GET /api/biblioteca. Aqui se prova a leitura: uma língua só, campo ausente
// vira null, e site fora do ar devolve o caminho humano em vez de erro.

import { lerBiblioteca, montarBiblioteca, BIBLIOTECA_URL } from "../dist/tools/biblioteca.js";
import { meta } from "../dist/tools/meta.js";

const MAPA = {
  versao: 1,
  pagina: { pt: "https://www.sapiensinteticos.com/free-stuff", en: "https://www.sapiensinteticos.com/en/free-stuff" },
  github: "https://github.com/inhabitants",
  itens: [
    {
      slug: "fired-cv",
      nome: { pt: "fired.cv", en: "fired.cv" },
      tipo: { pt: "Skill", en: "Skill" },
      linha: { pt: "Demissão pela IA, currículo pela IA.", en: "Fired by AI, CV by AI." },
      licenca: "MIT",
      repo: "https://github.com/inhabitants/fired-cv",
      pagina: { pt: "https://www.sapiensinteticos.com/fired-cv?lang=pt", en: "https://www.sapiensinteticos.com/fired-cv?lang=en" },
      instalar: {
        onde: { pt: "Cola no seu agente", en: "Paste into your agent" },
        texto: { pt: "Usa sapiensinteticos.com/fired-cv pra montar meu currículo.", en: "Use sapiensinteticos.com/fired-cv to build my resume." },
      },
      porta: "free",
    },
    { slug: "melodytree", nome: { pt: "Melodytree", en: "Melodytree" }, tipo: { pt: "Visualizador", en: "Visualizer" }, linha: { pt: "Solta uma música.", en: "Drop a song." }, licenca: "MIT", repo: null, pagina: { pt: "https://www.sapiensinteticos.com/melodytree?lang=pt", en: "https://www.sapiensinteticos.com/melodytree?lang=en" }, instalar: null, porta: "free" },
  ],
  modelos: [{ nome: "Aria Maiven", tipo: "LoRA", base: "Krea 2", linha: null, url: "https://civitai.com/models/1" }],
};

function comFetch(falso, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = falso;
  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

test("biblioteca: monta numa língua só, com a frase de instalar do catálogo", () => {
  const pt = montarBiblioteca(MAPA, "pt");
  assert.equal(pt.ok, true);
  assert.match(pt.resumo, /2 projetos abertos e 1 modelo no Civitai/);
  assert.deepEqual(pt.projetos[0], {
    nome: "fired.cv",
    tipo: "Skill",
    oQueE: "Demissão pela IA, currículo pela IA.",
    licenca: "MIT",
    repo: "https://github.com/inhabitants/fired-cv",
    pagina: "https://www.sapiensinteticos.com/fired-cv?lang=pt",
    instalar: { onde: "Cola no seu agente", texto: "Usa sapiensinteticos.com/fired-cv pra montar meu currículo." },
  });
  assert.equal(pt.projetos[1].instalar, null, "o que roda no navegador vai sem frase");
  assert.equal(pt.modelosNota, undefined);

  const en = montarBiblioteca(MAPA, "en");
  assert.equal(en.pagina, "https://www.sapiensinteticos.com/en/free-stuff");
  assert.equal(en.projetos[0].instalar.texto, "Use sapiensinteticos.com/fired-cv to build my resume.");
  assert.match(en.resumo, /2 open projects and 1 model on Civitai/);
  assert.ok(!JSON.stringify([pt, en]).includes("—"), "sem em-dash");
});

test("biblioteca: Civitai fora devolve os projetos e avisa dos modelos", () => {
  const out = montarBiblioteca({ ...MAPA, modelos: [] }, "pt");
  assert.equal(out.projetos.length, 2);
  assert.match(out.modelosNota, /Civitai não respondeu/);
});

test("biblioteca: lê do endpoint do site, sem sessão", async () => {
  let pedido = null;
  const out = await comFetch(
    async (url) => {
      pedido = String(url);
      return new Response(JSON.stringify(MAPA), { status: 200, headers: { "content-type": "application/json" } });
    },
    // Pela porta da tool: sem login nenhum no ambiente de teste, tem que responder.
    () => meta({ action: "biblioteca", idioma: "en" }),
  );
  assert.equal(pedido, BIBLIOTECA_URL);
  assert.match(BIBLIOTECA_URL, /^https:\/\/www\.sapiensinteticos\.com\//, "www: o apex responde 308");
  assert.equal(out.ok, true);
  assert.equal(out.projetos[0].oQueE, "Fired by AI, CV by AI.");
});

test("biblioteca: site fora (ou pacote na frente do push) devolve o caminho humano", async () => {
  for (const falso of [
    async () => new Response("not found", { status: 404 }),
    async () => {
      throw new Error("offline");
    },
    async () => new Response("{}", { status: 200 }),
  ]) {
    const out = await comFetch(falso, () => lerBiblioteca("pt"));
    assert.equal(out.ok, false);
    assert.equal(out.pagina, "https://www.sapiensinteticos.com/free-stuff");
    assert.equal(out.github, "https://github.com/inhabitants");
  }
});

// ---------- motivoDaFalha (telemetria) ----------

const erroDoConvex = (data) => Object.assign(new Error("[Request ID: x] Server Error"), { data });

test("classificarErro: cada família de erro da casa cai no seu código", () => {
  const casos = [
    [erroDoConvex("INSUFFICIENT_CREDITS"), "sem_saldo"],
    [erroDoConvex("Sinapses insuficientes. Necessário: 90, saldo: 4. Recarregue."), "sem_saldo"],
    [erroDoConvex("Saldo em dólar da API insuficiente: US$ 0.0000 livres, e a imagem custa US$ 0.0400."), "sem_saldo"],
    [erroDoConvex("MCP: sessionToken expirado. Rode /sapiens:login."), "sessao"],
    [erroDoConvex("Unauthorized"), "sessao"],
    [erroDoConvex("Muitas buscas seguidas. Espera um instante e tenta de novo."), "limite_de_ritmo"],
    [erroDoConvex("Você já mandou muitos convites hoje. Tenta de novo amanhã"), "limite_de_ritmo"],
    [erroDoConvex("O clipe ainda não está pronto. Espera ele completar."), "ainda_nao_pronto"],
    [erroDoConvex("Brand não encontrado ou não é seu"), "nao_encontrado"],
    [erroDoConvex("Essa peça não é sua."), "sem_permissao"],
    [erroDoConvex("Forbidden: este caderno não é seu."), "sem_permissao"],
    [erroDoConvex("O motor não confirmou o pedido. As Sinapses voltaram; tenta de novo."), "provedor"],
    [
      erroDoConvex({ code: "CONTEUDO_BARRADO_NA_CASA", message: "O checker de saída do motor marcou a peça." }),
      "conteudo_barrado",
    ],
    [erroDoConvex("A capa desta peça já saiu."), "recusa_da_casa"],
    [new Error("[Request ID: abc] Server Error"), "erro_do_servidor"],
    [new Error("Timeout: o backend Sapiens não respondeu em 120s (x). Se cobra Sinapses, JÁ cobrou."), "timeout"],
    [new TypeError("fetch failed"), "rede"],
    [new Error('Faltando arg "imageId" pra essa action.'), "argumento:imageId"],
    [new Error("action=queue exige title."), "argumento"],
    [new Error("Provider desconhecido: xpto"), "argumento"],
    [erroDoConvex("A bio passa de 256 caracteres. Nada foi trocado."), "argumento"],
    [new Error("Legenda recusada, a peça NÃO entrou na fila."), "legenda_recusada"],
    [new Error("algo que ninguém previu"), "outro"],
    [undefined, "outro"],
  ];
  for (const [erro, esperado] of casos) {
    assert.equal(classificarErro(erro), esperado, String(erro?.data?.message ?? erro?.data ?? erro?.message));
  }
});

test("classificarErro: do Zod sai o campo do schema, nunca o valor", () => {
  const { error } = z.object({ title: z.string().max(3) }).safeParse({ title: "segredo da pessoa" });
  assert.equal(classificarErro(error), "argumento:title");
  // Chave de um record é conteúdo de quem chamou: fora da forma, sai só "argumento".
  const solto = z.record(z.string(), z.number()).safeParse({ "frase da pessoa": "x" });
  assert.equal(classificarErro(solto.error), "argumento");
});

test("classificarErro: todo código cabe na forma que o Convex aceita", () => {
  const forma = /^[a-z_]{1,32}(:[A-Za-z0-9_]{1,40})?$/;
  const { error } = z.object({ capaVideoUrl: z.string() }).safeParse({});
  for (const e of [error, new Error("x"), erroDoConvex("y"), erroDoConvex("INSUFFICIENT_CREDITS")]) {
    assert.match(classificarErro(e), forma);
  }
});

test("callTool: o motivo fica fora do que o cliente MCP recebe", async () => {
  const r = await callTool("sapiens_nao_existe", {});
  assert.equal(motivoDaFalha(r), "tool_desconhecida");
  assert.deepEqual(Object.keys(r).sort(), ["content", "isError"]);
  assert.doesNotMatch(JSON.stringify(r), /tool_desconhecida/);
  assert.equal(motivoDaFalha({ content: [] }), undefined);
  assert.equal(motivoDaFalha(falha("t", "timeout")), "timeout");
});

// ---------- contrato com o cliente: schema e frase de erro ----------
// Os gabaritos saíram do pacote 1.132.0, o último com zod 3 e zod-to-json-schema.

const AMOSTRA = z.object({
  action: z.enum(["a", "b"]).describe("o que fazer"),
  n: z.number().int().positive().max(50).default(10).describe("quantos"),
  pagina: z.number().int().optional(),
  tags: z.array(z.string().min(2)).max(1).optional().describe("uma só"),
  slots: z.record(z.string(), z.string()).optional(),
  spec: z.union([z.record(z.string(), z.any()), z.string()]).optional(),
  foto: httpUrl().optional(),
  autor: z.object({ nome: z.string() }).optional(),
});

test("inputSchemaDe: publica o mesmo JSON que saía com o zod 3", () => {
  assert.equal(
    JSON.stringify(inputSchemaDe(AMOSTRA)),
    '{"type":"object","properties":{' +
      '"action":{"type":"string","enum":["a","b"],"description":"o que fazer"},' +
      '"n":{"type":"integer","exclusiveMinimum":0,"maximum":50,"default":10,"description":"quantos"},' +
      '"pagina":{"type":"integer"},' +
      '"tags":{"type":"array","items":{"type":"string","minLength":2},"maxItems":1,"description":"uma só"},' +
      '"slots":{"type":"object","additionalProperties":{"type":"string"}},' +
      '"spec":{"anyOf":[{"type":"object","additionalProperties":{}},{"type":"string"}]},' +
      '"foto":{"type":"string","format":"uri"},' +
      '"autor":{"type":"object","properties":{"nome":{"type":"string"}},"required":["nome"],"additionalProperties":false}},' +
      '"required":["action"],"additionalProperties":false,"$schema":"http://json-schema.org/draft-07/schema#"}',
  );
});

test("fraseDoErro: o agente lê a mesma frase que lia com o zod 3", async () => {
  const frase = (args) => describeConvexError(AMOSTRA.safeParse(args, { error: fraseDoErro }).error);
  assert.equal(frase({}), "Argumentos inválidos: action: Required");
  assert.equal(
    frase({ action: "c", n: 1.5, pagina: "2", tags: ["x"], slots: "x", spec: 3, foto: "x", autor: {} }),
    "Argumentos inválidos: action: Invalid enum value. Expected 'a' | 'b', received 'c'; n: Expected integer, received float; " +
      "pagina: Expected number, received string; tags.0: String must contain at least 2 character(s); " +
      "slots: Expected object, received string; spec: Invalid input; " +
      "foto: Invalid url; foto: URL deve ser http(s) pública (sem localhost nem IP privado).; autor.nome: Required",
  );
  assert.equal(
    frase({ action: 7, n: 51, tags: "x", slots: { a: 1 }, foto: "http://localhost/a.png", autor: null }),
    "Argumentos inválidos: action: Expected 'a' | 'b', received number; n: Number must be less than or equal to 50; " +
      "tags: Expected array, received string; slots.a: Expected string, received number; " +
      "foto: URL deve ser http(s) pública (sem localhost nem IP privado).; autor: Expected object, received null",
  );
  assert.equal(frase({ action: "a", n: 0 }), "Argumentos inválidos: n: Number must be greater than 0");
  // A única que muda: lista acima do teto para ali, sem um erro por item (GHSA-mrhx-c7xc-m3w5).
  assert.equal(frase({ action: "a", tags: ["ok", "x"] }), "Argumentos inválidos: tags: Array must contain at most 1 element(s)");
  // E é essa que chega no cliente, não a da lib.
  assert.match((await callTool("sapiens_pipeline", {})).content[0].text, /action: Required ->/);
});

test("voiceJpSchema: a usedSeed de 63 bits volta como seed", () => {
  const args = { action: "speak", text: "はい", seed: 2 ** 62 };
  assert.equal(voiceJpSchema.parse(args).seed, args.seed);
  assert.equal(voiceJpSchema.safeParse({ ...args, seed: 1.5 }).success, false);
  assert.equal(inputSchemaDe(voiceJpSchema).properties.seed.type, "integer");
});

// ---------- versão: quem está atrasado de verdade ----------

import { MCP_VERSION, versaoAtrasada } from "../dist/version.js";

test("versaoAtrasada: compara número, e versão ilegível não é versão velha", () => {
  assert.equal(versaoAtrasada("1.9.0", "1.10.0"), true);
  assert.equal(versaoAtrasada("1.131.9", "1.132.0"), true);
  assert.equal(versaoAtrasada("1.132.0", "1.132.0"), false);
  assert.equal(versaoAtrasada("1.133.0", "1.132.0"), false, "o checkout entre o bump e o publish");
  assert.equal(versaoAtrasada("2.0.0", "1.132.5"), false);
  assert.equal(versaoAtrasada("unknown", "1.132.0"), null);
  assert.equal(versaoAtrasada("1.132.0", ""), null);
});

test("sapiens_meta version: o MCP instalado e atrasado continua sendo avisado", async () => {
  const comUltima = (version) => comFetch(async () => Response.json({ version }), () => meta({ action: "version" }));

  const atras = await comUltima("999.0.0");
  assert.equal(atras.version, MCP_VERSION);
  assert.equal(atras.upToDate, false);
  assert.match(atras.note, /ATRASADO/);
  assert.equal(atras.canal, "npm");

  assert.equal((await comUltima(MCP_VERSION)).upToDate, true);
  assert.equal((await comUltima("0.0.1")).upToDate, true, "à frente do npm não é atraso");
});
