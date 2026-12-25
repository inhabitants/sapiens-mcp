import { createRequire } from "node:module";

// createRequire e não readFileSync: o MCP remoto roda dentro do build do Next, e
// a função da Vercel não leva o package.json deste pacote. A leitura de disco
// falhava lá, o servidor se dizia "unknown" e o start mandava todo mundo do
// conector remoto atualizar (25/12/2026). O require o empacotador resolve no
// build e grava o número no código; fora dele, é o arquivo de sempre.
const require = createRequire(import.meta.url);

// A extensão do Claude Desktop (.mcpb) é um arquivo só, gerado pelo esbuild, e
// não carrega package.json: o scripts/mcpb.mjs grava a versão aqui na hora do
// build (--define). No pacote do npm o identificador não existe, e o typeof
// dele é "undefined" sem estourar.
declare const __SAPIENS_MCP_VERSION__: string | undefined;

/**
 * Fonte ÚNICA da versão do MCP, lida do package.json do próprio binário em
 * runtime. Reflete o que está REALMENTE rodando (não um literal cravado no
 * código nem valor server-side), então flagra client preso em cache antigo do
 * npx. Tanto `dist/version.js` quanto `src/version.ts` ficam 1 nível acima do
 * package.json (../package.json), então o caminho bate em build E em dev (tsx).
 *
 * Antes disto a versão vivia em 3 literais independentes (package.json + 2 no
 * index.ts) sincronizados por um regex no release.sh — um bump off-path
 * dessincronizava em silêncio. Agora package.json é a única fonte (a extensão
 * recebe o mesmo número, copiado dele no build).
 */
export function getMcpVersion(): string {
  if (typeof __SAPIENS_MCP_VERSION__ === "string") return __SAPIENS_MCP_VERSION__;
  try {
    const pkg = require("../package.json");
    return typeof pkg?.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

export const MCP_VERSION = getMcpVersion();

/**
 * A versão rodando está atrás da última? null quando uma das duas não dá pra
 * ler. Compara os três números, e não texto: versão ilegível não é versão
 * velha, e quem roda uma mais nova que a do npm (o checkout entre o bump e o
 * publish) não está atrasado.
 */
export function versaoAtrasada(rodando: string, ultima: string): boolean | null {
  const [a, b] = [rodando, ultima].map((v) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number));
  if (!a || !b) return null;
  const i = a.findIndex((n, casa) => n !== b[casa]);
  return i >= 0 && a[i]! < b[i]!;
}
