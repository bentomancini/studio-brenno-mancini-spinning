// Gera os modelos de e-mail de conta do Supabase (Auth) com o visual do Studio:
//   npx tsx scripts/build-email-templates.ts
// Saída em supabase/templates/*.html. Cole cada um em Supabase → Authentication →
// Emails → Templates (assunto sugerido em supabase/templates/README.md).
// {{ .SiteURL }}, {{ .TokenHash }} etc. são variáveis do Supabase: ficam como estão.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { EMAIL_STUDIO, emailHtml } from '../src/lib/email/layout';

const origin = EMAIL_STUDIO.site;
// Cadastro, senha e convite abrem /auth/confirm (docs/SETUP.md). O convite não funciona com
// ConfirmationURL: não há PKCE de navegador e a rota exige token_hash + type.
const confirmUrl = (type: 'signup' | 'recovery' | 'invite') => `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&amp;type=${type}`;
// Link mágico e troca de e-mail não são usados pelo app: ficam com o link padrão.
const url = '{{ .ConfirmationURL }}';

const templates: Record<string, Parameters<typeof emailHtml>[0]> = {
  confirmation: {
    origin, raw: true, eyebrow: 'Sua conta', title: 'Confirme seu e-mail', preheader: 'Falta só um passo para reservar suas aulas no Studio.',
    greeting: 'Que bom ter você no Studio!',
    paragraphs: ['Falta só um passo: confirme seu e-mail para entrar no app, escolher sua bike e reservar suas aulas.'],
    button: { label: 'Confirmar meu e-mail', url: confirmUrl('signup') }, showLink: true,
    note: 'Se você não criou uma conta no Studio Brenno Mancini, é só ignorar este e-mail.',
  },
  recovery: {
    origin, raw: true, eyebrow: 'Sua conta', title: 'Crie uma nova senha', preheader: 'Use o botão para criar uma nova senha no app do Studio.',
    greeting: 'Olá!',
    paragraphs: ['Recebemos um pedido para redefinir a senha da sua conta no Studio. Toque no botão abaixo para criar uma nova.'],
    button: { label: 'Criar nova senha', url: confirmUrl('recovery') }, showLink: true,
    note: 'O link vale por pouco tempo e funciona uma vez só. Se você não pediu, ignore este e-mail: sua senha continua a mesma.',
  },
  invite: {
    origin, raw: true, eyebrow: 'Convite', title: 'Seu acesso chegou', preheader: 'O Studio criou seu acesso ao app de reservas.',
    greeting: 'Olá!',
    paragraphs: ['O Studio Brenno Mancini criou seu acesso ao app. Por ele você reserva aulas, escolhe sua bike e acompanha seu plano.', 'Toque no botão para ativar sua conta e criar sua senha.'],
    button: { label: 'Ativar minha conta', url: confirmUrl('invite') }, showLink: true,
    note: 'Se você não esperava este convite, é só ignorar este e-mail.',
  },
  magic_link: {
    origin, raw: true, eyebrow: 'Sua conta', title: 'Seu link de acesso', preheader: 'Toque para entrar no app do Studio.',
    greeting: 'Olá!',
    paragraphs: ['Toque no botão abaixo para entrar no app do Studio.'],
    button: { label: 'Entrar no app', url }, showLink: true,
    note: 'O link vale por pouco tempo e funciona uma vez só. Se você não pediu, ignore este e-mail.',
  },
  email_change: {
    origin, raw: true, eyebrow: 'Sua conta', title: 'Confirme o novo e-mail', preheader: 'Confirme a troca do e-mail da sua conta no Studio.',
    greeting: 'Olá!',
    paragraphs: ['Recebemos um pedido para trocar o e-mail da sua conta para {{ .NewEmail }}. Confirme pelo botão abaixo.'],
    button: { label: 'Confirmar novo e-mail', url }, showLink: true,
    note: 'Se você não pediu essa troca, ignore este e-mail e fale com o Studio.',
  },
};

async function main() {
  const dir = resolve('supabase/templates');
  await mkdir(dir, { recursive: true });
  for (const [name, layout] of Object.entries(templates)) {
    await writeFile(resolve(dir, `${name}.html`), emailHtml(layout) + '\n', 'utf8');
    console.log(`supabase/templates/${name}.html`);
  }
}
void main();
