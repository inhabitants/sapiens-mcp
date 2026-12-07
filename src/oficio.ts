/**
 * O OFÍCIO DA CASA: o que faz a peça sair boa, igual em qualquer porta.
 *
 * A mesma conta age por mais de uma porta (o connector MCP, a API compatível
 * com OpenAI, a porta x402), e cada uma tem a sua MECÂNICA: nome de tool, id de
 * modelo, campo, formato de erro, moeda. O ofício não muda de porta: como
 * escrever o prompt, qual motor pra qual trabalho, por onde iterar barato. Ele
 * mora aqui, uma vez só, e sai por três lugares:
 *   - nas skills do connector (skills.ts: imagem, video, musica), na frente da
 *     mecânica do MCP;
 *   - no site, em /agentes/<area>/OFICIO.md, que é o que a skill da API manda
 *     ler e instalar (apps/sapiens/src/lib/apiSkill.js);
 *   - na página /agentes/<area>, que mostra a skill do connector inteira.
 *
 * REGRA AO EDITAR: nada de mecânica aqui. Sem nome de tool (sapiens_*), sem id
 * de modelo (cada porta tem o seu), sem campo, sem preço em Sinapses ou em
 * dólar (preço é da porta, e o da skill do connector passa pelo
 * audit-pricing-parity). Motor vai pelo NOME que o fabricante dá (Seedance 2.0
 * Mini), que é o mesmo nas portas. Sem import: o site lê isto direto.
 */

export type OficioArea = "imagem" | "video" | "musica";

export type Oficio = {
  /** slug da skill do connector que carrega este ofício na frente. */
  area: OficioArea;
  /** título humano, o mesmo nas duas portas. */
  title: string;
  /** uma linha: quando ler. */
  description: string;
  /** markdown, começando num `##`: entra como está no corpo da skill. */
  body: string;
};

const IMAGEM = `## A regra do prompt

**Full-bleed. Sujeito oversized, ocupando 70% ou mais do frame.** Sem moldura, sem margem, sem cena pequena em paisagem vasta.

Proibidos no prompt: "tarot card illustration", "intimate scale", "card-style portrait", "watercolor portrait of", "small subject in vast landscape". São os padrões que sabotam o resultado e entregam imagem genérica.

## Família primeiro, variante depois

Escolha a família do motor pelo trabalho (foto, anime, texto legível na arte, a mesma personagem numa cena nova) e só então compare as variantes dela entre si. Trocar de família porque uma variante é mais barata costuma trocar o resultado inteiro; trocar de variante dentro da família troca preço e acabamento, não o motor.

Texto legível na arte (placa, rótulo, pôster com acento): a família GPT Image é a de referência. Dentro dela, o 2.5 acerta letra pequena e acento cobrando menos que o 2 High; o Flare é o rápido, o Sunburst segura composição densa e edição em várias voltas.

## Uma peça antes do lote

Gere UMA, olhe, e só então peça as outras com o mesmo prompt. Prompt errado num lote de quatro sai errado quatro vezes, e cobra as quatro.`;

const VIDEO = `## Cote, confirme, e só então dispare

Vídeo é a geração mais cara da casa. Antes de disparar, cote a configuração EXATA (a cotação é de graça) e confirme com a pessoa a duração, a resolução e o número cotado. Motor de preço por segundo não tem "um preço": o mesmo modelo custa várias vezes mais em 1080p e 30 s do que em 720p e 5 s. Dizer o piso da tabela como se fosse o preço final é o jeito mais rápido de queimar a confiança da pessoa: a cobrança vem maior e a culpa é sua.

## Iterar barato, fechar caro

A linha Seedance 2.0 tem três variantes do mesmo motor: o Seedance 2.0 Mini (o mais barato da linha), o Seedance 2.0 Fast (no meio) e o Seedance 2.0 (o padrão). Mini e Fast param em 720p; o padrão vai a 1080p. Itere enquadramento e prompt no Mini e feche no padrão quando o take estiver certo. Antes de trocar, confira na lista de modelos o que cada variante aceita: elas não levam as mesmas entradas em todo modo.

## Take longo

O Seedance 2.5 é a geração seguinte, não um quarto tier da 2.0: take de 4 a 30 s num fôlego (a linha 2.0 para em 15 s), cerca de 1,5x o preço por segundo do padrão, teto de 720p. Aqui a duração pesa mais que o motor, porque o preço cresce a cada segundo: cheque o saldo e confirme a duração antes. Precisa de 1080p? É o Seedance 2.0 padrão; a 2.5 não substitui.

## Frame ou referência

São dois jeitos diferentes de mandar imagem, e no Seedance e no MiniMax H3 eles não se misturam no mesmo take:

- FRAME: a imagem VIRA o primeiro quadro (e, onde o motor aceita, o último). O take nasce dela.
- REFERÊNCIA: a imagem diz QUEM e O QUÊ, e o quadro sai do prompt.

Quer a pessoa da foto no take? Mande a foto como referência e descreva o primeiro quadro no prompt. Quer o quadro exato? Só o frame inicial.

## Storyboard: o fluxo que dá o melhor resultado

1. Gere uma folha de key poses: o personagem nas poses do take, numa imagem só.
2. Mande a folha e a ficha do personagem como REFERÊNCIA num take novo, nunca como primeiro frame.
3. Descreva o take contínuo no prompt, citando cada referência pela ordem e mandando ignorar o traço do sketch.

Dá pra somar um clipe de movimento como referência: a coreografia e a câmera dele guiam o take, que é outra filmagem, não uma edição do clipe.

## Um take por vez

Vídeo é assíncrono: o pedido volta na hora com um id e o take termina minutos depois. Nunca dispare de novo enquanto o anterior renderiza, porque cria outro take e cobra outra vez. Acompanhe pelo id; falha do motor devolve o valor sozinha.`;

const MUSICA = `## Música e efeito sonoro são coisas diferentes

Efeito é CURTO: segundos de porta, passo, whoosh, ambiente. Faixa com estrutura, letra ou mais de meio minuto é motor de música. Pedir faixa a um motor de efeito, ou efeito a um motor de música, sai errado e cobra igual.

## Rascunho curto antes da faixa inteira

Teste a ideia (gênero, clima, voz) num take curto, de uns 30 s, antes de pagar a faixa inteira. Acertou, gere a longa com o mesmo pedido.

## O que vai em cada campo

O pedido da música diz gênero, clima, instrumentos e onde ela cresce. Quando a letra é sua, ela vai no campo da letra, do jeito que deve ser cantada, nunca colada dentro do pedido. Cada motor tem teto de letra e de pedido: texto acima do teto é recusado antes de cobrar, então corte ou troque de motor em vez de mandar de novo igual.

## Trilha de clipe

Trilha que vai por baixo de um vídeo nasce com a duração do vídeo: escolha um motor que aceita duração e um formato que o motor de vídeo lê. Motor que não escolhe duração não serve pra trilha.`;

export const OFICIOS: Record<OficioArea, Oficio> = {
  imagem: {
    area: "imagem",
    title: "Imagem",
    description:
      "A régua do prompt de imagem da casa (full-bleed, sujeito oversized, os proibidos) e como escolher o motor. Leia antes da primeira imagem.",
    body: IMAGEM,
  },
  video: {
    area: "video",
    title: "Vídeo",
    description:
      "Cotar e confirmar antes, iterar no motor barato e fechar no caro, take longo, frame ou referência, e o fluxo de storyboard. Leia antes do primeiro vídeo: é a geração mais cara da casa.",
    body: VIDEO,
  },
  musica: {
    area: "musica",
    title: "Música e efeito sonoro",
    description:
      "Música e efeito sonoro não se trocam, rascunho curto antes da faixa inteira, o que vai em cada campo e a trilha de clipe. Leia antes da primeira faixa.",
    body: MUSICA,
  },
};

export const OFICIO_AREAS = Object.keys(OFICIOS) as OficioArea[];

/** O ofício de uma área; null se a área não tem ofício. */
export function getOficio(area: string): Oficio | null {
  return Object.prototype.hasOwnProperty.call(OFICIOS, area)
    ? OFICIOS[area as OficioArea]
    : null;
}

/**
 * O OFICIO.md de uma área, pra agente que chega sem o connector (servido no
 * site em /agentes/<area>/OFICIO.md). A nota do topo diz onde mora a mecânica
 * de cada porta; o corpo é o mesmo que abre a skill do connector.
 */
export function renderOficio(o: Oficio): string {
  return `# Ofício da casa: ${o.title}

> O que faz a peça sair boa no Sapiens Sintéticos, igual em qualquer porta da conta. A mecânica (id do modelo, campo, preço, erro) é da porta: na API, \`GET https://www.sapiensinteticos.com/api/v1/models\` e a skill \`https://www.sapiensinteticos.com/api/v1/skill\`; no connector MCP, a skill \`${o.area}\`. Aqui o motor vai pelo nome, e o id dele sai da lista de modelos da porta.

${o.body}
`;
}
