import { z } from "zod";
import { convexAction, convexMutation, convexQuery, getSessionToken } from "../convexClient.js";
import { need } from "../schema.js";

/**
 * sapiens_instagram — o "ManyChat da casa" via MCP. ADMIN-ONLY (requireMcpAdmin
 * no Convex): opera o auto-DM do Instagram da casa (regras de resposta
 * automática, inbox das conversas, resposta manual pela janela de 24h).
 * Espelha as regras em /experimentos/distribution-workflow?tab=autodm e o inbox
 * em /dashboard/admin/sapiens-leads/instagram; backend em convex/instagramDm.ts.
 *
 * Sub-actions:
 *   - rules: lista as regras (keyword, variações, escopo por post, disparos)
 *   - rule_upsert: cria/edita regra (ruleId presente = edita)
 *   - rule_delete: apaga regra por ruleId
 *   - inbox: threads recentes com a janela de 24h de cada (canReply)
 *   - thread: mensagens de uma conversa (igUserId do inbox)
 *   - send: responde uma conversa na mão (só com a janela aberta)
 *   - estufa: o dia da estufa (comentário que vira flor da Sintflora): flores
 *     por estado, teto de cada regra, as últimas e o jardim (quem disse sim)
 */

export const instagramSchema = z.object({
  action: z.enum(["rules", "rule_upsert", "rule_delete", "inbox", "thread", "send", "posts", "estufa"]),
  ruleId: z.string().optional().describe("Id da regra (rule_upsert pra editar, rule_delete)."),
  keyword: z
    .string()
    .optional()
    .describe(
      "Keyword principal da regra (substring case-insensitive por padrão). Obrigatória em regra não-fallback (ou use keywords).",
    ),
  keywords: z
    .array(z.string())
    .optional()
    .describe("Sinônimos: a regra casa se QUALQUER um (keyword + keywords) bater. Ex: [site, url]."),
  matchMode: z
    .enum(["contains", "exact", "starts"])
    .optional()
    .describe("Como a keyword casa: contains (substring, default) / exact (palavra inteira) / starts (texto começa com)."),
  trigger: z
    .enum(["dm", "comment", "story", "all"])
    .optional()
    .describe("O que dispara: dm / comment / story (resposta a story) / all (default: DM e comentário)."),
  reply: z.string().optional().describe("Resposta na DM (obrigatória no rule_upsert)."),
  replyVariants: z
    .array(z.string())
    .optional()
    .describe("Variações da resposta; presentes, rodam em round-robin no lugar da reply."),
  commentEcho: z
    .string()
    .optional()
    .describe("Eco público no comentário depois da DM ('te respondi no direct!'). Só p/ comentário."),
  echoVariants: z.array(z.string()).optional().describe("Variações do eco público (round-robin)."),
  mediaId: z
    .string()
    .optional()
    .describe("Escopo por post: id de mídia do Instagram; a regra só casa comentário DESSE post."),
  invite: z
    .string()
    .optional()
    .describe(
      "Convite: SEGUNDA mensagem da regra, enviada quando a pessoa RESPONDE a DM da reply (a Meta só permite follow-up depois da resposta dela, por 24h). A reply precisa terminar numa pergunta, senão ninguém responde e o convite nunca sai. String vazia limpa; ausente não mexe. Ignorado em fallback.",
    ),
  isFallback: z
    .boolean()
    .optional()
    .describe("Fallback: responde DM sem keyword (1x/24h por pessoa). Nunca dispara em comentário."),
  active: z.boolean().optional().describe("Regra ativa (default true)."),
  priority: z.number().optional().describe("Menor casa primeiro (default 100)."),
  acao: z
    .enum(["flor", "texto"])
    .optional()
    .describe(
      "Ação da regra. 'flor' = ESTUFA: o comentário vira imagem da Sintflora gerada na placa da casa, passa pelos juízes e chega no direct (a reply vira o aviso 'tua flor abriu, quer ver?', e precisa terminar em pergunta; vazia usa o texto da casa). 'texto' tira a ação. Só vale em comentário.",
    ),
  qualquerComentario: z
    .boolean()
    .optional()
    .describe("Casa QUALQUER comentário do post, sem keyword. Exige mediaId e acao=flor."),
  tetoDia: z
    .number()
    .optional()
    .describe("Flores por dia (horário de Brasília) da regra de flor. Default 50, máximo 300."),
  dia: z.string().optional().describe("Dia da estufa (AAAA-MM-DD, Brasília) pra action=estufa. Default hoje."),
  igUserId: z.string().optional().describe("IGSID da contraparte (vem do inbox). Pra thread e send."),
  text: z.string().optional().describe("Texto da resposta manual (send)."),
  limit: z.number().optional().describe("Máx de itens (inbox default 30, thread default 40)."),
});

export type InstagramArgs = z.infer<typeof instagramSchema>;


export async function instagram(args: InstagramArgs): Promise<any> {
  const sessionToken = getSessionToken();

  switch (args.action) {
    case "rules":
      return await convexQuery("instagramDm:mcpListRules", { sessionToken });

    case "rule_upsert": {
      const reply = need(args.reply, "reply");
      return await convexMutation("instagramDm:mcpUpsertRule", {
        sessionToken,
        ruleId: args.ruleId,
        keyword: args.keyword,
        keywords: args.keywords,
        matchMode: args.matchMode,
        trigger: args.trigger,
        reply,
        replyVariants: args.replyVariants,
        commentEcho: args.commentEcho,
        echoVariants: args.echoVariants,
        mediaId: args.mediaId,
        invite: args.invite,
        isFallback: args.isFallback,
        active: args.active,
        priority: args.priority,
        // Só vão quando presentes: o backend antigo recusa arg que não conhece.
        ...(args.acao !== undefined ? { acao: args.acao } : {}),
        ...(args.qualquerComentario !== undefined ? { qualquerComentario: args.qualquerComentario } : {}),
        ...(args.tetoDia !== undefined ? { tetoDia: args.tetoDia } : {}),
      });
    }

    case "rule_delete":
      return await convexMutation("instagramDm:mcpRemoveRule", {
        sessionToken,
        ruleId: need(args.ruleId, "ruleId"),
      });

    case "inbox":
      return await convexQuery("instagramDm:mcpListThreads", {
        sessionToken,
        limit: args.limit,
      });

    case "thread":
      return await convexQuery("instagramDm:mcpThreadMessages", {
        sessionToken,
        igUserId: need(args.igUserId, "igUserId"),
        limit: args.limit,
      });

    case "send":
      return await convexAction("instagramDm:mcpSendDm", {
        sessionToken,
        igUserId: need(args.igUserId, "igUserId"),
        text: need(args.text, "text"),
      });

    case "posts":
      return await convexAction("instagramDm:mcpListMedia", {
        sessionToken,
        limit: args.limit,
      });

    case "estufa":
      return await convexQuery("igFlor:mcpEstufa", {
        sessionToken,
        ...(args.dia ? { dia: args.dia } : {}),
      });
  }
}
