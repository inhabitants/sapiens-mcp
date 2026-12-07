import { z } from "zod";
import {
  convexAction,
  convexMutation,
  convexQuery,
  getSessionToken,
  isRemoteContext,
} from "../convexClient.js";

/**
 * sapiens_newsletter: campanha de email da casa pelo agente do dono, sem abrir o
 * email center (/dashboard/admin/email-center) no navegador. Nasceu na The
 * Maiven #3, quando o envio parou num login de Chrome.
 *
 * Mesma tabela, mesma reserva contra envio em dobro e mesmo filtro de
 * consentimento da tela (convex/newsletterMcp.ts + newsletterMcpActions.ts):
 * campanha montada aqui abre na tela, e vice-versa.
 *
 * ADMIN-ONLY (o Convex recusa user comum em toda action). Sem custo em
 * Sinapses: o envio sai do Resend da casa.
 */

const MAX_HTML_BYTES = 400_000;

export const newsletterSchema = z.object({
  action: z.enum(["listas", "campanhas", "criar", "atualizar", "previa", "teste", "enviar"]),
  campaignId: z
    .string()
    .optional()
    .describe("atualizar/previa/teste/enviar: a campanha (vem de criar ou de campanhas). Em campanhas, traz só ela, com o HTML."),
  listId: z
    .string()
    .optional()
    .describe("criar: a lista da newsletter (vem de listas). Os membros ATIVOS de agora viram os destinatários. Exclusivo com tag e emails."),
  emails: z
    .array(z.string())
    .optional()
    .describe("criar: endereços soltos, no lugar da lista. Exclusivo com listId e tag."),
  tag: z
    .string()
    .optional()
    .describe("criar: os inscritos ATIVOS com esta tag, sem precisar de lista no banco. 'maiven' = quem pediu aviso de edição da The Maiven. Exclusivo com listId e emails."),
  name: z.string().optional().describe("criar/atualizar: nome interno da campanha (ex: 'The Maiven #3')."),
  subject: z.string().optional().describe("criar/atualizar: o assunto do email."),
  html: z
    .string()
    .optional()
    .describe("criar/atualizar: o email inteiro em HTML, com estilo inline. Aceita {{name}}, {{xp}}, {{level}}, {{credits}}. O rodapé de descadastro entra sozinho, não escreva."),
  htmlPath: z
    .string()
    .optional()
    .describe("criar/atualizar: caminho absoluto de um .html no PC, no lugar de html (só no MCP instalado, stdio)."),
  fromName: z
    .string()
    .optional()
    .describe("criar/atualizar: o nome de quem assina (ex: 'Aria Maiven'). O endereço é fixo, newsletter@app.sapiensinteticos.com. Omitido: 'Sapiens Sintéticos'. String vazia volta ao padrão."),
  lang: z
    .enum(["pt", "en"])
    .optional()
    .describe("criar/atualizar: a língua do rodapé de descadastro. 'en' pra revista e pra quem lê em inglês. Omitido: pt."),
  limit: z.number().optional().describe("campanhas: quantas trazer (padrão 10, teto 20)."),
  recebem: z
    .number()
    .optional()
    .describe("enviar (obrigatório): o número 'recebem' da action=previa, o mesmo que você mostrou ao dono. Se o público mudou desde a prévia, nada sai e a campanha segue rascunho."),
});

export type NewsletterArgs = z.infer<typeof newsletterSchema>;

async function lerHtml(args: NewsletterArgs): Promise<string | undefined> {
  if (args.html !== undefined && args.htmlPath !== undefined) {
    throw new Error("Mande html OU htmlPath, não os dois.");
  }
  if (args.htmlPath === undefined) return args.html;
  if (isRemoteContext()) {
    throw new Error("htmlPath (arquivo local) só funciona no MCP instalado na sua máquina (stdio). Na conexão remota, mande o HTML em html.");
  }
  const [{ default: fs }, { default: path }] = await Promise.all([
    import("node:fs/promises"),
    import("node:path"),
  ]);
  const abs = path.resolve(args.htmlPath);
  let buf: Buffer;
  try {
    buf = await fs.readFile(abs);
  } catch {
    throw new Error(`Não achei/li o arquivo em htmlPath: "${args.htmlPath}". Use o caminho absoluto.`);
  }
  if (buf.length > MAX_HTML_BYTES) {
    throw new Error(`HTML grande demais (${Math.round(buf.length / 1000)} KB; teto ${MAX_HTML_BYTES / 1000} KB).`);
  }
  return buf.toString("utf8");
}

function precisa(valor: string | undefined, campo: string, action: string): string {
  if (!valor) throw new Error(`action=${action} precisa de ${campo}.`);
  return valor;
}

export async function newsletter(args: NewsletterArgs): Promise<any> {
  const sessionToken = getSessionToken();

  switch (args.action) {
    case "listas": {
      const listas = await convexQuery<any[]>("newsletterMcp:mcpNewsletterListas", { sessionToken });
      return { total: listas.length, listas };
    }
    case "campanhas": {
      const campanhas = await convexQuery<any[]>("newsletterMcp:mcpNewsletterCampanhas", {
        sessionToken,
        ...(args.campaignId ? { campaignId: args.campaignId } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      return args.campaignId ? campanhas[0] : { total: campanhas.length, campanhas };
    }
    case "criar": {
      const html = precisa(await lerHtml(args), "html ou htmlPath", "criar");
      const res = await convexMutation<any>("newsletterMcp:mcpNewsletterCriar", {
        sessionToken,
        name: precisa(args.name, "name", "criar"),
        subject: precisa(args.subject, "subject", "criar"),
        html,
        ...(args.listId ? { listId: args.listId } : {}),
        ...(args.emails ? { emails: args.emails } : {}),
        ...(args.tag ? { tag: args.tag } : {}),
        ...(args.fromName !== undefined ? { fromName: args.fromName } : {}),
        ...(args.lang ? { lang: args.lang } : {}),
      });
      return {
        ...res,
        proximo: "Rascunho salvo, nada saiu. action=teste manda pra você; action=previa diz quantos recebem; action=enviar dispara (uma vez só).",
      };
    }
    case "atualizar": {
      const html = await lerHtml(args);
      return await convexMutation<any>("newsletterMcp:mcpNewsletterAtualizar", {
        sessionToken,
        campaignId: precisa(args.campaignId, "campaignId", "atualizar"),
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.subject !== undefined ? { subject: args.subject } : {}),
        ...(html !== undefined ? { html } : {}),
        ...(args.fromName !== undefined ? { fromName: args.fromName } : {}),
        ...(args.lang ? { lang: args.lang } : {}),
      });
    }
    case "previa":
      return await convexAction<any>("newsletterMcpActions:mcpNewsletterPrevia", {
        sessionToken,
        campaignId: precisa(args.campaignId, "campaignId", "previa"),
      });
    case "teste":
      return await convexAction<any>("newsletterMcpActions:mcpNewsletterTeste", {
        sessionToken,
        campaignId: precisa(args.campaignId, "campaignId", "teste"),
      });
    case "enviar":
      if (args.recebem === undefined) {
        throw new Error("action=enviar precisa de recebem: o número da action=previa que o dono viu.");
      }
      return await convexAction<any>(
        "newsletterMcpActions:mcpNewsletterEnviar",
        { sessionToken, campaignId: precisa(args.campaignId, "campaignId", "enviar"), recebem: args.recebem },
        { ondeConferir: "sapiens_newsletter action=campanhas com o campaignId (status 'sent' e sentCount); NÃO chame enviar de novo, ela não sai duas vezes" },
      );
  }
}
