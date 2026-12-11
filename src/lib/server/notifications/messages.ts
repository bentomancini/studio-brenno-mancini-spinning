import 'server-only';

/** Kinds buildMessage can write; sent to claim so the database hands out nothing else. */
export const NOTIFICATION_KINDS = ['session_cancelled', 'class_reminder', 'payment_confirmed', 'plan_expiring', 'waitlist_spot', 'class_message'] as const;
export type NotificationKind = typeof NOTIFICATION_KINDS[number];
export type ClaimedSession = { id: string; title: string; startsAt: string; timezone: string; cancelUntil: string | null };
/** Present for payment_confirmed/plan_expiring. method exists after 202612110001 (null before). */
export type ClaimedPayment = { id: string; planName: string; kind: 'period' | 'credits'; classCredits: number | null; creditsLeft: number | null; startsAt: string | null; expiresAt: string | null; method?: string | null };
export type ClaimedItem = {
  id: string; kind: NotificationKind; attempt: number;
  emailPending: boolean; pushPending: boolean;
  recipient: { name: string; email: string | null; emailOptOut: boolean };
  /** null only for payment notices. */
  session: ClaimedSession | null;
  bikeLabel: string | null; charge: 'credit' | 'period' | 'none' | null;
  payment?: ClaimedPayment | null;
  message?: { text: string } | null;
  push: { endpoint: string; p256dh: string; auth: string }[];
};
export type Message = { subject: string; text: string; html: string; push: { title: string; body: string; url: string } };

export const STUDIO = {
  name: 'Studio Brenno Mancini',
  /** Plans have no class zone: their dates are shown in the Studio's zone. */
  timezone: 'America/Sao_Paulo',
  senderEmail: 'studiobrennomancini@gmail.com',
  whatsappLabel: '(19) 99838-1528', whatsappUrl: 'https://wa.me/5519998381528',
  instagramLabel: '@brennomancini', instagramUrl: 'https://www.instagram.com/brennomancini',
};

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function parts(iso: string, zone: string) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', { timeZone: zone, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso)).map(p => [p.type, p.value]));
  return { weekday: String(values.weekday).replace('.', '').toLowerCase(), day: values.day, month: values.month, year: values.year, time: `${values.hour}:${values.minute}` };
}
/** "sáb 12/12, 18:00" in the class time zone. */
export function dateTimeLabel(iso: string, zone: string) { const p = parts(iso, zone); return `${p.weekday} ${p.day}/${p.month}, ${p.time}`; }
export function timeLabel(iso: string, zone: string) { return parts(iso, zone).time; }
function localDay(iso: string, zone: string) { const p = parts(iso, zone); return `${p.year}-${p.month}-${p.day}`; }
/** "hoje às 18:00", "amanhã às 07:00" or "sáb 12/12, 18:00". */
export function relativeLabel(iso: string, zone: string, now: Date) {
  const day = localDay(iso, zone);
  if (day === localDay(now.toISOString(), zone)) return `hoje às ${timeLabel(iso, zone)}`;
  if (day === localDay(new Date(now.getTime() + 86400000).toISOString(), zone)) return `amanhã às ${timeLabel(iso, zone)}`;
  return dateTimeLabel(iso, zone);
}

function firstName(name: string) { return name.trim().split(/\s+/)[0] || 'aluno'; }

function html(origin: string, greeting: string, paragraphs: string[], button: { label: string; url: string }, footerNote?: string) {
  const p = (text: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.5">${escapeHtml(text)}</p>`;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(STUDIO.name)}</title></head>`
    + `<body style="margin:0;background:#f5f3ee;color:#171a18;font-family:Arial,Helvetica,sans-serif">`
    + `<div style="max-width:560px;margin:0 auto;padding:24px">`
    + `<p style="margin:0 0 24px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#ad371c;font-weight:bold">${escapeHtml(STUDIO.name)} · Spinning</p>`
    + p(greeting) + paragraphs.map(p).join('')
    + `<p style="margin:24px 0"><a href="${escapeHtml(button.url)}" style="display:inline-block;background:#ad371c;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;font-weight:bold">${escapeHtml(button.label)}</a></p>`
    + `<hr style="border:0;border-top:1px solid #ddd8cc;margin:24px 0">`
    + `<p style="margin:0 0 8px;font-size:13px;color:#555">Dúvidas? WhatsApp <a href="${STUDIO.whatsappUrl}" style="color:#ad371c">${STUDIO.whatsappLabel}</a> · Instagram <a href="${STUDIO.instagramUrl}" style="color:#ad371c">${STUDIO.instagramLabel}</a></p>`
    + `<p style="margin:0 0 8px;font-size:13px;color:#555"><a href="${escapeHtml(origin)}" style="color:#ad371c">${escapeHtml(origin.replace(/^https?:\/\//, ''))}</a></p>`
    + (footerNote ? `<p style="margin:0;font-size:12px;color:#777">${escapeHtml(footerNote)}</p>` : '')
    + `</div></body></html>`;
}
function text(origin: string, greeting: string, paragraphs: string[], button: { label: string; url: string }, footerNote?: string) {
  return [greeting, '', ...paragraphs.flatMap(p => [p, '']), `${button.label}: ${button.url}`, '', '—', STUDIO.name,
    `WhatsApp ${STUDIO.whatsappLabel} ${STUDIO.whatsappUrl}`, `Instagram ${STUDIO.instagramLabel}`, origin, ...(footerNote ? ['', footerNote] : [])].join('\n');
}

/** "15/01" in the given zone. */
export function dayMonthLabel(iso: string, zone: string) { const p = parts(iso, zone); return `${p.day}/${p.month}`; }
function classes(n: number, suffix = '') { return `${n} ${n === 1 ? `aula${suffix}` : `aulas${suffix ? `${suffix}s` : ''}`}`; }
function clip(value: string, max: number) { return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`; }
const REMINDER_NOTE = 'Para não receber lembretes por e-mail, desative-os no seu perfil do app.';

function build(origin: string, greeting: string, paragraphs: string[], button: { label: string; url: string }, subject: string, push: { title: string; body: string; url: string }, note?: string): Message {
  return { subject, text: text(origin, greeting, paragraphs, button, note), html: html(origin, greeting, paragraphs, button, note), push };
}

function paymentMessage(item: ClaimedItem, origin: string, greeting: string): Message {
  const pay = item.payment;
  if (!pay) throw new Error('payment notice without payment');
  const until = pay.expiresAt ? dayMonthLabel(pay.expiresAt, STUDIO.timezone) : null;
  const url = '/aluno/planos';
  if (item.kind === 'payment_confirmed') {
    const courtesy = pay.method === 'courtesy';
    const sentences = [courtesy ? 'Plano liberado!' : 'Pagamento confirmado!', until ? `Seu plano ${pay.planName} está ativo até ${until}.` : `Seu plano ${pay.planName} está ativo.`];
    const credits = pay.kind === 'credits' ? pay.creditsLeft ?? pay.classCredits : null;
    if (credits !== null) sentences.push(`Você tem ${classes(credits)}.`);
    const body = sentences.join(' '); const title = courtesy ? 'Plano liberado' : 'Pagamento confirmado';
    return build(origin, greeting, [body, 'Já pode reservar suas aulas pela agenda do app.'], { label: 'Ver meu plano', url: `${origin}${url}` },
      `${title}: ${pay.planName}`, { title, body, url });
  }
  const left = pay.kind === 'credits' && pay.creditsLeft !== null ? ` (${classes(pay.creditsLeft, ' restante')})` : '';
  const body = `Seu plano ${pay.planName} vence em ${until ?? 'breve'}${left}. Renove pelo app para não ficar sem aulas.`;
  return build(origin, greeting, [body], { label: 'Renovar plano', url: `${origin}${url}` },
    `Seu plano ${pay.planName} vence em ${until ?? 'breve'}`, { title: 'Plano vencendo', body, url }, REMINDER_NOTE);
}

export function buildMessage(item: ClaimedItem, origin: string, now = new Date()): Message {
  const greeting = `Olá, ${firstName(item.recipient.name)}!`;
  if (item.kind === 'payment_confirmed' || item.kind === 'plan_expiring') return paymentMessage(item, origin, greeting);
  const s = item.session;
  if (!s) throw new Error('class notice without class');
  if (item.kind === 'waitlist_spot') {
    const when = dateTimeLabel(s.startsAt, s.timezone);
    const body = `Abriu vaga na aula ${s.title} de ${when}. Reserve rápido pelo app: a vaga é de quem reservar primeiro.`;
    const url = `/aluno/aulas/${s.id}`;
    return build(origin, greeting, [body], { label: 'Reservar agora', url: `${origin}${url}` }, `Abriu vaga: ${s.title} (${when})`,
      { title: 'Abriu vaga!', body, url }, 'Você recebeu este aviso porque entrou na lista de espera desta aula.');
  }
  if (item.kind === 'class_message') {
    const when = dateTimeLabel(s.startsAt, s.timezone);
    const message = (item.message?.text ?? '').trim();
    const title = `Recado do Studio — ${s.title} (${when})`;
    const lines = message.split(/\r?\n+/).map(line => line.trim()).filter(Boolean);
    const url = `/aluno/aulas/${s.id}`;
    return build(origin, greeting, [`Recado sobre a sua aula ${s.title} de ${when}:`, ...lines], { label: 'Ver aula', url: `${origin}${url}` }, title,
      { title, body: clip(lines.join(' '), 300), url });
  }
  if (item.kind === 'session_cancelled') {
    const when = dateTimeLabel(s.startsAt, s.timezone);
    const outcome = item.charge === 'credit' ? 'O crédito da aula voltou para o seu saldo.'
      : item.charge === 'period' ? 'Sua reserva foi cancelada; nada foi descontado do seu plano.'
      : 'Sua reserva foi cancelada.';
    const body = `Sua aula ${s.title} de ${when} foi cancelada pelo Studio. ${outcome}`;
    const url = '/aluno/reservas'; const button = { label: 'Ver minhas reservas', url: `${origin}${url}` };
    const paragraphs = [body, 'Se quiser, escolha outro horário na agenda.'];
    return { subject: `Aula cancelada: ${s.title} (${when})`, text: text(origin, greeting, paragraphs, button), html: html(origin, greeting, paragraphs, button), push: { title: 'Aula cancelada', body, url } };
  }
  if (item.kind !== 'class_reminder') throw new Error('unknown notice kind');
  const when = relativeLabel(s.startsAt, s.timezone, now);
  const sentences = [`Lembrete: sua aula ${s.title} é ${when}.`];
  if (item.bikeLabel) sentences.push(`Bike ${item.bikeLabel}.`);
  if (s.cancelUntil && Date.parse(s.cancelUntil) > now.getTime()) {
    const deadline = localDay(s.cancelUntil, s.timezone) === localDay(s.startsAt, s.timezone) ? timeLabel(s.cancelUntil, s.timezone) : dateTimeLabel(s.cancelUntil, s.timezone);
    sentences.push(`Se não puder ir, cancele pelo app até ${deadline}.`);
  }
  const body = sentences.join(' ');
  const url = `/aluno/aulas/${s.id}`; const button = { label: 'Ver aula', url: `${origin}${url}` };
  return build(origin, greeting, [body], button, `Lembrete: ${s.title} ${when}`, { title: 'Lembrete de aula', body, url }, REMINDER_NOTE);
}
