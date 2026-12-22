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

const C = { canvas: '#141715', card: '#1e221f', raised: '#252b27', border: '#2c322d', dash: '#4a544c', text: '#f7f5f0', body: '#d9ddd7', muted: '#9ea79e', accent: '#ff875f', onAccent: '#141715' };
/** Cor do aviso (as mesmas dos estados do site): faixa do cartão e etiqueta. */
const TONES = {
  brand: { color: C.accent, bg: '#33231d', border: '#5e3a2d' },
  success: { color: '#4cd988', bg: '#132a1e', border: '#24573c' },
  warning: { color: '#f5a623', bg: '#2d2212', border: '#614619' },
  danger: { color: '#ff7a7a', bg: '#2e1515', border: '#643030' },
};
export type EmailTone = keyof typeof TONES;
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
  /** Etiqueta acima do título ("Sua aula", "Sua conta"). */
  eyebrow?: string;
  /** Padrão: laranja do Studio. */
  tone?: EmailTone;
  greeting?: string;
  paragraphs: string[];
  /** Destaque em caixa: pares rótulo → valor. O primeiro sai grande; os outros, lado a lado embaixo. */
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
  const tone = TONES[m.tone ?? 'brand'];
  const fact = ([label, value]: [string, string], size: number) => `<p style="margin:0;font-family:${BODY};font-size:12px;line-height:16px;letter-spacing:.1em;text-transform:uppercase;color:${C.muted};font-weight:700">${e(label)}</p>`
    + `<p style="margin:4px 0 0;font-family:${DISPLAY};font-size:${size}px;line-height:1.15;color:${C.text};font-weight:700;word-break:break-word">${e(value)}</p>`;
  const [main, ...rest] = m.facts ?? [];
  const facts = main
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${C.raised}" style="margin:8px 0 24px;background:${C.raised};border:1px solid ${C.border};border-radius:12px;border-collapse:separate">`
      + `<tr><td colspan="${rest.length || 1}" style="padding:18px 20px">${fact(main, 32)}</td></tr>`
      + (rest.length ? `<tr>${rest.map(f => `<td width="${Math.floor(100 / rest.length)}%" valign="top" style="padding:14px 20px 16px;border-top:1px dashed ${C.dash}">${fact(f, 22)}</td>`).join('')}</tr>` : '')
      + `</table>`
    : '';
  const link = m.showLink
    ? `<p style="margin:0 0 8px;font-family:${BODY};font-size:13px;line-height:1.5;color:${C.muted}">Se o botão não abrir, copie e cole este link no navegador:</p>`
      + `<p style="margin:0 0 24px;font-family:${BODY};font-size:12px;line-height:1.5;word-break:break-all"><a href="${e(m.button.url)}" style="color:${C.muted};text-decoration:underline">${e(m.button.url)}</a></p>`
    : '';
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${e(m.title)} · ${EMAIL_STUDIO.name}</title>`
    + `<link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@700&amp;family=Source+Sans+3:wght@400;700&amp;display=swap" rel="stylesheet">`
    + `<style>:root{color-scheme:dark}body{margin:0!important;padding:0!important}a{color:${C.accent}}@media (max-width:600px){.sbm-card{padding:26px 20px!important}.sbm-title{font-size:34px!important}.sbm-line{display:block!important}.sbm-sep{display:none!important}}</style></head>`
    + `<body style="margin:0;padding:0;background:${C.canvas};-webkit-text-size-adjust:100%">`
    + `<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all">${e(m.preheader)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${C.canvas}" style="background:${C.canvas}"><tr><td align="center" style="padding:32px 14px">`
    // Outlook no Windows ignora max-width: a tabela condicional segura os 560px.
    + `<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0"><tr><td><![endif]-->`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">`
    // Marca
    + `<tr><td style="padding:0 6px 22px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>`
    + `<td style="vertical-align:middle;padding-right:12px"><a href="${e(site)}"><img src="${e(site)}/icon-192.png" width="44" height="44" alt="" style="display:block;border:0;border-radius:12px"></a></td>`
    + `<td style="vertical-align:middle"><a href="${e(site)}" style="text-decoration:none"><span style="display:block;font-family:${BODY};font-size:18px;line-height:20px;font-weight:700;letter-spacing:-.02em;color:${C.text}">${EMAIL_STUDIO.name}</span>`
    + `<span style="display:block;font-family:${BODY};font-size:11px;line-height:16px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:${C.accent}">Spinning</span></a></td>`
    + `</tr></table></td></tr>`
    // Cartão
    + `<tr><td height="6" bgcolor="${tone.color}" style="height:6px;background:${tone.color};border-radius:18px 18px 0 0;font-size:0;line-height:0">&nbsp;</td></tr>`
    + `<tr><td class="sbm-card" bgcolor="${C.card}" style="background:${C.card};border:1px solid ${C.border};border-top:0;border-radius:0 0 18px 18px;padding:32px 34px">`
    + (m.eyebrow ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;border-collapse:separate"><tr><td bgcolor="${tone.bg}" style="padding:4px 12px;background:${tone.bg};border:1px solid ${tone.border};border-radius:99px;font-family:${BODY};font-size:13px;line-height:18px;color:${tone.color};font-weight:700">${e(m.eyebrow)}</td></tr></table>` : '')
    + `<h1 class="sbm-title" style="margin:0 0 22px;font-family:${DISPLAY};font-size:42px;line-height:1;font-weight:700;text-transform:uppercase;letter-spacing:-.01em;color:${C.text}">${e(m.title)}</h1>`
    + (m.greeting ? p(m.greeting, `color:${C.text};font-weight:700`) : '')
    + m.paragraphs.map(text => p(text)).join('')
    + facts
    // Botão na largura toda (fácil de tocar no celular); mso-padding-alt dá a altura no Outlook.
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td align="center" bgcolor="${C.accent}" style="background:${C.accent};border-radius:12px;mso-padding-alt:16px 20px">`
    + `<a href="${e(m.button.url)}" style="display:block;padding:16px 20px;font-family:${BODY};font-size:17px;line-height:22px;font-weight:700;text-align:center;color:${C.onAccent};text-decoration:none;border-radius:12px">${e(m.button.label)} &rarr;</a></td></tr></table>`
    + link
    + (m.note ? `<p style="margin:0;padding-top:18px;border-top:1px solid ${C.border};font-family:${BODY};font-size:13px;line-height:1.5;color:${C.muted}">${e(m.note)}</p>` : '')
    + `</td></tr>`
    // Rodapé
    + `<tr><td align="center" style="padding:26px 10px 8px;font-family:${BODY};font-size:13px;line-height:1.7;color:${C.muted}">`
    + `Dúvidas? Fale com o Studio<br>`
    + `<a class="sbm-line" href="${EMAIL_STUDIO.whatsappUrl}" style="white-space:nowrap;color:${C.accent};text-decoration:none;font-weight:700">WhatsApp ${EMAIL_STUDIO.whatsappLabel}</a>`
    + `<span class="sbm-sep">&nbsp;&nbsp;·&nbsp;&nbsp;</span><a class="sbm-line" href="${EMAIL_STUDIO.instagramUrl}" style="white-space:nowrap;color:${C.accent};text-decoration:none;font-weight:700">Instagram ${EMAIL_STUDIO.instagramLabel}</a><br class="sbm-sep">`
    + `<a class="sbm-line" href="${e(site)}" style="color:${C.muted};text-decoration:underline">${e(site.replace(/^https?:\/\//, ''))}</a><span class="sbm-sep">&nbsp;&nbsp;·&nbsp;&nbsp;</span><span class="sbm-line" style="white-space:nowrap">${EMAIL_STUDIO.city}</span>`
    + `</td></tr></table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;
}
