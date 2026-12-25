/**
 * A LEGENDA DE OBRA é um título e fim (R19, R113 e R123 da caneta vermelha).
 *
 * A regra morava só na skill de quem monta a leva, e agente que enfileira por
 * outro caminho não lia: título pronto virava parágrafo narrando a cena. Todo
 * agente passa por esta tool, então a régua mora na porta.
 *
 * Teto medido nas 220 peças da fila e do postado em 22/12/2026: título de obra
 * vai de 13 a 52 caracteres, e legenda que narra a cena passa de 125.
 *
 * Recusa nas contas da casa e do dono no Instagram, no Threads, no X e no TikTok,
 * onde peça de personagem também é a casa falando dela. X e TikTok entraram em
 * 25/12/2026: ali era só aviso, e a série de Natal saiu narrando a cena (R123). Conta de personagem fica fora (ali
 * quem fala é o personagem), e YouTube, LinkedIn e galerias pedem texto de outro
 * tamanho. Nas outras redes de feed, a obra só ganha o aviso.
 */

const CONTAS_DE_TITULO: ReadonlySet<string> = new Set([
  "instagram",
  "instagram-pro",
  "threads",
  "threads-pro",
  "x",
  "x-buffer",
  "tiktok",
  "tiktok-buffer",
]);

const REDE_DE_FEED = /^(x|x-buffer|bluesky|tiktok|farcaster|telegram|tumblr|nostr|instagram|threads)(-|$)/;

export const TETO_DO_TITULO = 90;

export type Legenda = {
  channel: string;
  copy?: string;
  categoria?: string | null;
  format?: string;
  temMidia: boolean;
  /** O dono viu este texto e quis assim. */
  aprovada?: boolean;
};

export type VereditoDaLegenda = { recusa: string } | { aviso: string } | null;

/** O texto que a pessoa lê: sem link, hashtag nem marcação, que não narram nada. */
function corpo(copy: string | undefined): string {
  return (copy ?? "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/#[\p{L}\p{N}_]+/gu, "")
    .replace(/@[\w.]+/g, "")
    .trim();
}

// "IA" e "AI" só em caixa alta: "ia" minúsculo é verbo.
const declaraIA = (t: string) => /\b(IA|AI)\b/.test(t) || /\b(gerad[oa]s?|generated)\b/i.test(t);

export function julgaLegenda(l: Legenda): VereditoDaLegenda {
  if (l.aprovada || !l.temMidia || l.format === "instagram_story") return null;
  const naConta = CONTAS_DE_TITULO.has(l.channel);
  const semCategoria = !l.categoria;
  const obra = l.categoria === "arte" || (naConta && l.categoria === "personagem");
  if (!semCategoria && !obra) return null;
  if (!naConta && (semCategoria || !REDE_DE_FEED.test(l.channel))) return null;

  const texto = corpo(l.copy);
  // Prompt Share é formato do dono no X (skills/post-do-dia): o prompt inteiro É o post.
  if (!texto || /^prompt share\b/i.test(texto)) return null;
  const erros: string[] = [];
  if (texto.length > TETO_DO_TITULO) erros.push(`tem ${texto.length} caracteres (o título vai até ${TETO_DO_TITULO})`);
  else if (/\n/.test(texto)) erros.push("tem mais de uma linha");
  if (declaraIA(texto)) erros.push("avisa que é IA ou que foi gerada");
  if (!erros.length) return null;

  const regra =
    `A legenda ${erros.join(" e ")}. Obra sai com UM título curto que dá curiosidade, e fim: ` +
    'não narra a cena, não diz o melhor momento, não conta como foi feita. Ex.: o carro de pele que espirra a multa saiu bem com "Appeal filed.". ' +
    "Peça de data (Natal, ano novo) leva a saudação e as marcações, nada mais. " +
    "Peça que já estava na fila com título curto mantém aquele título, no máximo vertido pra língua da conta.";

  if (!naConta) return { aviso: `LEGENDA DEMAIS: ${regra} Troque com action=edit antes de marcar hora.` };
  if (semCategoria) {
    return {
      aviso: `LEGENDA DEMAIS, se esta peça é obra ou personagem: ${regra} Troque com action=edit antes de marcar hora. Se ela ensina ou noticia, grave a categoria certa com action=edit.`,
    };
  }
  return {
    recusa: `Legenda recusada, a peça NÃO entrou na fila. ${regra} Reescreva e mande de novo. Categoria é o que a peça é, não se troca pra passar daqui; legendaAprovada=true só quando o dono viu este texto e quis assim.`,
  };
}
