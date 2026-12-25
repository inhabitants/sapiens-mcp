/**
 * O encaixe do login pelo navegador (loginNavegador.ts).
 *
 * O registry e o sapiens_meta são os mesmos no stdio e no remoto, e o remoto
 * roda dentro do build do site: lá não existe navegador pra abrir, e importar
 * `child_process` faria o empacotador arrastar arquivo à toa. Então quem abre o
 * navegador se registra aqui, e só o index.ts (o processo na máquina da pessoa)
 * faz isso. Sem registro, vale o código de sapiensinteticos.com/conectar-claude.
 */
export type ResultadoDoLogin =
  | { ok: true; token: string; path: string; expiresAt: number }
  /** A página está aberta e a pessoa ainda não autorizou: o login segue vivo. */
  | { ok: false; motivo: "aguardando"; link: string; mensagem: string }
  | { ok: false; motivo: "recusado" | "expirou" | "falhou"; mensagem: string };

export type PortaDeLogin = {
  /** Dá pra abrir um navegador que volte pra ESTA máquina? */
  disponivel: () => boolean;
  entrar: () => Promise<ResultadoDoLogin>;
};

let porta: PortaDeLogin | null = null;

export function registrarPortaDeLogin(nova: PortaDeLogin | null): void {
  porta = nova;
}

/** A porta do navegador, ou null quando o caminho é o código. */
export function portaDoNavegador(): PortaDeLogin | null {
  return porta?.disponivel() ? porta : null;
}

export const COMO_GERAR_CODIGO =
  "abra https://www.sapiensinteticos.com/conectar-claude logado, gere o código (vale 5 min, uso único) e rode " +
  "sapiens_meta action=login code=XXXX-XXXX";
