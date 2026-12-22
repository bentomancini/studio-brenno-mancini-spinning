// Layout único dos e-mails do Studio: avisos do app (notifications/messages.ts) e
// modelos de conta do Supabase (scripts/build-email-templates.ts → supabase/templates).
// Mesmo visual do site: fundo escuro, laranja do Studio, títulos condensados.
// Tabelas e estilos inline porque é assim que Gmail/Outlook/Apple Mail renderizam.

export const EMAIL_STUDIO = {
  name: 'Studio Brenno Mancini',
  city: 'Jaguariúna-SP',
  site: 'https://studio-brenno-mancini-spinning.vercel.app',
  whatsappLabel: '(19) 99838-1528', whatsappUrl: 'https://wa.me/5519998381528',
  instagramLabel: '@brennomancini', instagramUrl: 'https://www.instagram.com/brennomancini',
};

const C = { canvas: '#141715', card: '#1e221f', raised: '#252b27', border: '#2c322d', text: '#f7f5f0', body: '#d9ddd7', muted: '#9ea79e', accent: '#ff875f', onAccent: '#141715' };
const DISPLAY = "'Barlow Condensed','Arial Narrow','Helvetica Neue',Arial,sans-serif";
const BODY = "'Source Sans 3','Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export type EmailLayout = {
  /** Site de origem (links do rodapé e logo). */
  origin: string;
  /** Texto curto que aparece ao lado do assunto na caixa de entrada. */
  preheader: string;
  /** Título grande do cartão ("Lembrete de aula"). */
  title: string;
  /** Linha pequena acima do título ("Sua aula", "Sua conta"). */
  eyebrow?: string;
  greeting?: string;
  paragraphs: string[];
  /** Destaque em caixa (data/hora, bike): pares rótulo → valor. */
  facts?: [string, string][];
  button: { label: string; url: string };
  /** Mostra o link por extenso embaixo do botão (e-mails de conta). */
  showLink?: boolean;
  note?: string;
  /** Textos já seguros (modelos do Supabase com {{ .Variavel }}) não são escapados. */
  raw?: boolean;
};

export function emailHtml(m: EmailLayout) {
  const e = m.raw ? (s: string) => s : escapeHtml;
  const site = m.origin.replace(/\/$/, '');
  const p = (text: string, extra = '') => `<p style="margin:0 0 16px;font-family:${BODY};font-size:16px;line-height:1.6;color:${C.body};${extra}">${e(text)}</p>`;
  const facts = m.facts?.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;background:${C.raised};border:1px solid ${C.border};border-radius:12px"><tr><td style="padding:16px 20px">`
      + m.facts.map(([label, value], i) => `<p style="margin:${i ? '12px' : '0'} 0 0;font-family:${BODY};font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:${C.muted};font-weight:700">${e(label)}</p>`
        + `<p style="margin:2px 0 0;font-family:${DISPLAY};font-size:24px;line-height:1.2;color:${C.text};font-weight:700">${e(value)}</p>`).join('')
      + `</td></tr></table>`
    : '';
  const link = m.showLink
    ? `<p style="margin:0 0 8px;font-family:${BODY};font-size:13px;line-height:1.5;color:${C.muted}">Se o botão não abrir, copie e cole este link no navegador:</p>`
      + `<p style="margin:0 0 24px;font-family:${BODY};font-size:13px;line-height:1.5;word-break:break-all"><a href="${e(m.button.url)}" style="color:${C.accent};text-decoration:underline">${e(m.button.url)}</a></p>`
    : '';
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${e(m.title)} · ${EMAIL_STUDIO.name}</title>`
    + `<link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@700&amp;family=Source+Sans+3:wght@400;700&amp;display=swap" rel="stylesheet">`
    + `<style>:root{color-scheme:dark}body{margin:0!important;padding:0!important}a{color:${C.accent}}@media (max-width:600px){.sbm-card{padding:28px 22px!important}.sbm-title{font-size:34px!important}.sbm-btn a{display:block!important;text-align:center!important}}</style></head>`
    + `<body style="margin:0;padding:0;background:${C.canvas};-webkit-text-size-adjust:100%">`
    + `<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all">${e(m.preheader)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${C.canvas}" style="background:${C.canvas}"><tr><td align="center" style="padding:32px 14px">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">`
    // Marca
    + `<tr><td style="padding:0 6px 22px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>`
    + `<td style="vertical-align:middle;padding-right:12px"><a href="${e(site)}"><img src="${e(site)}/icon-192.png" width="44" height="44" alt="" style="display:block;border:0;border-radius:12px"></a></td>`
    + `<td style="vertical-align:middle"><a href="${e(site)}" style="text-decoration:none"><span style="display:block;font-family:${BODY};font-size:18px;line-height:20px;font-weight:700;letter-spacing:-.02em;color:${C.text}">${EMAIL_STUDIO.name}</span>`
    + `<span style="display:block;font-family:${BODY};font-size:11px;line-height:16px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:${C.accent}">Spinning</span></a></td>`
    + `</tr></table></td></tr>`
    // Cartão
    + `<tr><td class="sbm-card" bgcolor="${C.card}" style="background:${C.card};border:1px solid ${C.border};border-radius:18px;padding:36px 34px">`
    + `<div style="width:56px;height:4px;background:${C.accent};border-radius:2px;margin:0 0 22px;font-size:0;line-height:0">&nbsp;</div>`
    + (m.eyebrow ? `<p style="margin:0 0 8px;font-family:${BODY};font-size:12px;letter-spacing:.2em;text-transform:uppercase;color:${C.accent};font-weight:700">${e(m.eyebrow)}</p>` : '')
    + `<h1 class="sbm-title" style="margin:0 0 22px;font-family:${DISPLAY};font-size:42px;line-height:1;font-weight:700;text-transform:uppercase;letter-spacing:-.01em;color:${C.text}">${e(m.title)}</h1>`
    + (m.greeting ? p(m.greeting, `color:${C.text};font-weight:700`) : '')
    + m.paragraphs.map(text => p(text)).join('')
    + facts
    + `<table role="presentation" cellpadding="0" cellspacing="0" class="sbm-btn" style="margin:8px 0 26px"><tr><td bgcolor="${C.accent}" style="background:${C.accent};border-radius:12px">`
    + `<a href="${e(m.button.url)}" style="display:inline-block;padding:15px 30px;font-family:${BODY};font-size:16px;font-weight:700;color:${C.onAccent};text-decoration:none;border-radius:12px">${e(m.button.label)} &rarr;</a></td></tr></table>`
    + link
    + (m.note ? `<p style="margin:0;padding-top:18px;border-top:1px solid ${C.border};font-family:${BODY};font-size:13px;line-height:1.5;color:${C.muted}">${e(m.note)}</p>` : '')
    + `</td></tr>`
    // Rodapé
    + `<tr><td align="center" style="padding:26px 10px 8px;font-family:${BODY};font-size:13px;line-height:1.7;color:${C.muted}">`
    + `Dúvidas? Fale com o Studio<br>`
    + `<a href="${EMAIL_STUDIO.whatsappUrl}" style="color:${C.accent};text-decoration:none;font-weight:700">WhatsApp ${EMAIL_STUDIO.whatsappLabel}</a>`
    + `&nbsp;&nbsp;·&nbsp;&nbsp;<a href="${EMAIL_STUDIO.instagramUrl}" style="color:${C.accent};text-decoration:none;font-weight:700">Instagram ${EMAIL_STUDIO.instagramLabel}</a><br>`
    + `<a href="${e(site)}" style="color:${C.muted};text-decoration:underline">${e(site.replace(/^https?:\/\//, ''))}</a>&nbsp;&nbsp;·&nbsp;&nbsp;${EMAIL_STUDIO.city}`
    + `</td></tr></table></td></tr></table></body></html>`;
}
