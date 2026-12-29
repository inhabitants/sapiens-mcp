import { z } from "zod";

/**
 * Guard de arg obrigatório-por-action (os schemas são um z.object só por tool,
 * então "obrigatório pra ESTA action" é validado aqui, não no Zod). Fonte única:
 * antes vivia copiado verbatim em 5 tool files.
 */
export function need<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Faltando arg "${name}" pra essa action.`);
  }
  return value;
}

/**
 * Rejeita alvos locais óbvios (localhost / IP privado / link-local literal).
 * NÃO é uma allowlist de host: só barra o que nunca é referência legítima.
 */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host.startsWith("fc") || host.startsWith("fd")) return true; // IPv6 loopback/ULA
  if (host === "0.0.0.0") return true;
  if (/^127\./.test(host)) return true; // loopback
  if (/^10\./.test(host)) return true; // privado
  if (/^192\.168\./.test(host)) return true; // privado
  if (/^169\.254\./.test(host)) return true; // link-local
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true; // privado 172.16-31
  return false;
}

/**
 * Zod pra um campo de URL de referência pública (imagem/vídeo que o backend vai
 * buscar). Valida que é http(s) parseável e não aponta pra localhost/IP privado.
 *
 * É defesa-em-profundidade NO CLIENTE: rejeita lixo cedo com erro claro. A
 * allowlist de HOST autoritativa (Bunny/Convex/Wikimedia/YouTube...) vive
 * server-side no Convex e NÃO é duplicada aqui de propósito — se fosse, liberar
 * um CDN novo no backend faria toda versão já publicada do pacote passar a
 * recusar URL válida até republicar e reiniciar cada client (bug de skew). Aqui
 * só cai o que é universalmente inválido.
 */
export function httpUrl() {
  return z
    .string()
    .url()
    .refine((u) => {
      try {
        const { protocol, hostname } = new URL(u);
        if (protocol !== "http:" && protocol !== "https:") return false;
        return !isPrivateHost(hostname);
      } catch {
        return false;
      }
    }, "URL deve ser http(s) pública (sem localhost nem IP privado).");
}

/** O z.toJSONSchema põe estas na frente; no contrato elas fecham o campo, nesta ordem. */
const NO_FIM = ["minItems", "maxItems", "default", "description", "$schema"];

function comoNoContrato(campo: any): any {
  if (campo.properties) campo.additionalProperties ??= false;
  delete campo.propertyNames;
  if (campo.minimum === Number.MIN_SAFE_INTEGER) delete campo.minimum;
  if (campo.maximum === Number.MAX_SAFE_INTEGER) delete campo.maximum;
  for (const chave of NO_FIM) {
    if (!(chave in campo)) continue;
    const valor = campo[chave];
    delete campo[chave];
    campo[chave] = valor;
  }
  const filhos = [campo.items, campo.additionalProperties, ...(campo.anyOf ?? []), ...Object.values(campo.properties ?? {})];
  for (const filho of filhos) if (filho) comoNoContrato(filho);
  return campo;
}

/** Converter o catálogo leva 10x o que levava no zod 3, e o remoto monta a lista a cada pedido. */
const prontos = new WeakMap<z.ZodType, { type: "object"; [k: string]: unknown }>();

/**
 * O `inputSchema` que o cliente recebe no `tools/list`. É contrato público: sai
 * byte a byte igual ao que o `zod-to-json-schema` publicava no zod 3. O conversor
 * do zod 4 põe `propertyNames` em todo record e o teto de 2^53 em todo inteiro, e
 * deixa de fechar os objetos (`additionalProperties: false`).
 */
export function inputSchemaDe(schema: z.ZodType): { type: "object"; [k: string]: unknown } {
  let pronto = prontos.get(schema);
  if (!pronto) {
    pronto = comoNoContrato(z.toJSONSchema(schema, { target: "draft-7", io: "input" })) as { type: "object"; [k: string]: unknown };
    prontos.set(schema, pronto);
  }
  return pronto;
}

const tipoDe = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/**
 * A frase de cada erro de validação, igual à do zod 3: é o que o agente lê pra
 * refazer a chamada, então não muda junto com a lib. A do zod 4 repete o enum
 * inteiro quando falta a action, logo antes da lista que o `actionHint` já dá.
 * Entra em cada `parse`, e não no `z.config`, porque o site usa a mesma cópia do
 * zod.
 */
export function fraseDoErro(e: z.core.$ZodRawIssue): string | undefined {
  if (e.input === undefined) return "Required";
  const veio = tipoDe(e.input);
  switch (e.code) {
    case "invalid_type":
      if (e.expected === "int") return "Expected integer, received float";
      return `Expected ${e.expected === "record" ? "object" : e.expected}, received ${veio}`;
    case "invalid_value": {
      const opcoes = e.values.map((v) => `'${String(v)}'`).join(" | ");
      return veio === "string"
        ? `Invalid enum value. Expected ${opcoes}, received '${e.input}'`
        : `Expected ${opcoes}, received ${veio}`;
    }
    case "too_big":
    case "too_small": {
      const [limite, no, que] = e.code === "too_big" ? [e.maximum, "at most", "less"] : [e.minimum, "at least", "greater"];
      if (e.origin === "string") return `String must contain ${no} ${limite} character(s)`;
      if (e.origin === "array") return `Array must contain ${no} ${limite} element(s)`;
      return `Number must be ${que} than ${e.inclusive ? "or equal to " : ""}${limite}`;
    }
    case "invalid_format":
      return `Invalid ${e.format}`;
  }
}
