import { ZodError } from "zod";

/**
 * POR QUE a chamada falhou, num código curto, pra telemetria (`mcpUsage.motivo`).
 *
 * Só o código viaja. A mensagem do erro pode citar título, prompt, caminho de
 * arquivo ou id da pessoa, então ela é lida aqui, na máquina que rodou a tool,
 * e descartada. O que sai é um item da lista abaixo, no máximo com o nome do
 * campo do NOSSO schema (`argumento:title`).
 *
 * Código que já saiu não se renomeia: pacote publicado continua mandando o
 * antigo, e a contagem racha em dois.
 */

/** Do mais específico pro mais genérico: o primeiro que casa vence. */
const PADROES: ReadonlyArray<readonly [codigo: string, padrao: RegExp]> = [
  ["timeout", /^Timeout:|tempo limite|não respondeu em \d|aborted due to timeout/i],
  ["rede", /fetch failed|ECONN(REFUSED|RESET)|ENOTFOUND|EAI_AGAIN|socket hang up/i],
  [
    "sem_saldo",
    /INSUFFICIENT_CREDITS|insufficient_balance|sem saldo|(cr[eé]ditos|sinapses|saldo)[^.:]{0,30} insuficientes?|sinapses n[aã]o d[aã]o/i,
  ],
  ["conteudo_barrado", /CONTEUDO_BARRADO|menor de idade|modera[cç][aã]o|recusas? de conteúdo|content policy/i],
  ["sessao", /sessionToken|^unauthori[sz]ed|sess[aã]o (expirad|inválid)|sem login|faça login/i],
  ["ainda_nao_pronto", /ainda não (está|ficou|terminou)|está (saindo|gerando|renderizando) agora/i],
  [
    "limite_de_ritmo",
    /rate_limited|temporarily_unavailable|^muit[ao]s? .*(seguid|tentativ|agora|de uma vez|em pouco tempo)|cooldown|por hora atingid|\bhoje\b.*(amanhã|24 horas)|aguarde ~?\d/i,
  ],
  ["legenda_recusada", /^Legenda recusada/],
  ["nao_encontrado", /não (foi )?(encontrad|achad)|not[ _]found|não achei|não existe/i],
  [
    "sem_permissao",
    /forbidden|restrit[ao]|sem permissão|não é (d[oa] )?(seu|sua)\b|na sua conta|^só (o|a|os|as|quem) |precisa ser admin/i,
  ],
  [
    "provedor",
    /recusou o pedido|HTTP \d{3}|fora do ar|indispon[ií]ve|MODEL_UNAVAILABLE|^Geração falhou|demorou demais|não devolveu|(motor|provider|provedor) (não|disse)/i,
  ],
  [
    "argumento",
    /exige|obrigat[oó]ri|inv[aá]lid|desconhecid|não é JSON|(grande|long[oa]) demais|muito (curt|grand|long)|pass(a|ou) de|no máximo|máximo ~?\d|fora d[aeo] |vazi[oa]\b|não bate|deve ser|precisa (de|ser|ter)\b|só funciona no MCP instalado|: passe |: mande |^(NEEDS|UNKNOWN)_/i,
  ],
  ["erro_do_servidor", /server error/i],
];

/** Nome de campo nosso, nunca valor: letra, número e sublinhado, curto. */
const CAMPO = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

function argumento(campo: unknown): string {
  return typeof campo === "string" && CAMPO.test(campo) ? `argumento:${campo}` : "argumento";
}

export function classificarErro(e: unknown): string {
  if (e instanceof ZodError) return argumento(e.issues[0]?.path[0]);

  const erro = e as { data?: unknown; message?: unknown; name?: unknown } | null | undefined;
  if (erro?.name === "TimeoutError") return "timeout";
  if (erro?.name === "SemContaError") return "sem_conta";

  // ConvexError chega com `data` (frase, ou { code, message }); o resto, só com message.
  const data = erro?.data;
  const daCasa =
    typeof data === "string"
      ? data
      : data && typeof data === "object"
        ? [(data as any).code, (data as any).message].filter((s) => typeof s === "string").join(" ")
        : "";
  const texto = (daCasa || String(erro?.message ?? e ?? "")).trim();

  const faltando = !daCasa && texto.match(/^Faltando arg "(\w+)"/);
  if (faltando) return argumento(faltando[1]);

  for (const [codigo, padrao] of PADROES) if (padrao.test(texto)) return codigo;
  // O backend recusou com uma frase que a lista não conhece; sem frase, nem isso.
  return daCasa ? "recusa_da_casa" : "outro";
}

// O motivo anda ao lado do resultado, e não dentro dele: o objeto que `falha`
// devolve é o que vai pro cliente MCP, e campo a mais ali viraria contrato.
const motivos = new WeakMap<object, string>();

/** Resultado MCP de erro, com o motivo anotado pra telemetria. */
export function falha(texto: string, motivo: string) {
  const resultado = { content: [{ type: "text" as const, text: texto }], isError: true };
  motivos.set(resultado, motivo);
  return resultado;
}

/** O motivo de um resultado feito por `falha`; undefined se a chamada deu certo. */
export function motivoDaFalha(resultado: object): string | undefined {
  return motivos.get(resultado);
}
