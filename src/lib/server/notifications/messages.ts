import 'server-only';
import { emailHtml, escapeHtml, type EmailTone } from '@/lib/email/layout';

/** Kinds buildMessage can write; sent to claim so the database hands out nothing else. */
export const NOTIFICATION_KINDS = ['session_cancelled', 'class_reminder', 'payment_confirmed', 'plan_expiring', 'waitlist_spot', 'class_message', 'classes_received', 'session_moved', 'absence_notice'] as const;
/** Newest first. Unknown to a database without 202701010001 or 202612300002, which would then refuse the whole claim (dispatcher.ts). */
export const NEWEST_KINDS: readonly NotificationKind[] = ['absence_notice', 'session_moved'];
export type NotificationKind = typeof NOTIFICATION_KINDS[number];
export type ClaimedSession = { id: string; title: string; startsAt: string; timezone: string; cancelUntil: string | null };
/** Present for payment_confirmed/plan_expiring/classes_received (there, the pack of who sent). method exists after 202612110001 (null before). */
export type ClaimedPayment = { id: string; planName: string; kind: 'period' | 'credits'; classCredits: number | null; creditsLeft: number | null; startsAt: string | null; expiresAt: string | null; method?: string | null };
export type ClaimedItem = {
  id: string; kind: NotificationKind; attempt: number;
  emailPending: boolean; pushPending: boolean;
  recipient: { name: string; email: string | null; emailOptOut: boolean };
  /** null only for payment notices and received classes. */
  session: ClaimedSession | null;
  bikeLabel: string | null; charge: 'credit' | 'period' | 'none' | null;
  payment?: ClaimedPayment | null;
  message?: { text: string } | null;
  /** classes_received: who sent the classes (first name and initial) and how many. */
  received?: { from: string; credits: number } | null;
  /** session_moved: when the class was, as far as the student knows. */
  movedFrom?: string | null;
  /** absence_notice: which absence of the month (1 to 3); the third one pauses the bookings and the count starts again. afterPause: the month already had a pause. */
  absence?: { number: number; pausedUntil: string | null; afterPause?: boolean } | null;
  push: { endpoint: string; p256dh: string; auth: string }[];
};
export type Message = { subject: string; text: string; html: string; push: { title: string; body: string; url: string } };

export const STUDIO = {
  name: 'Sprint Club Holambra',
  /** Plans have no class zone: their dates are shown in the Studio's zone. */
  timezone: 'America/Sao_Paulo',
  senderEmail: 'studiobrennomancini@gmail.com',
  whatsappLabel: '(19) 99838-1528', whatsappUrl: 'https://wa.me/5519998381528',
  instagramLabel: '@sprintclubholambra', instagramUrl: 'https://www.instagram.com/sprintclubholambra',
};

export { escapeHtml };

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

type Look = { title: string; eyebrow: string; tone?: EmailTone; facts?: [string, string][] };
function html(origin: string, greeting: string, paragraphs: string[], button: { label: string; url: string }, footerNote: string | undefined, look: Look) {
  return emailHtml({ origin, preheader: clip(paragraphs.join(' '), 140), title: look.title, eyebrow: look.eyebrow, tone: look.tone, greeting, paragraphs, facts: look.facts, button, note: footerNote });
}
/** Caixa de destaque dos avisos de aula: quando (em destaque), aula e bike. */
function classFacts(s: ClaimedSession, when: string, bike?: string | null): [string, string][] {
  return [['Quando', when.replace(/^./, c => c.toUpperCase())], ['Aula', s.title], ...(bike ? [['Bike', bike] as [string, string]] : [])];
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

function build(origin: string, greeting: string, paragraphs: string[], button: { label: string; url: string }, subject: string, push: { title: string; body: string; url: string }, note: string | undefined, look: Look): Message {
  return { subject, text: text(origin, greeting, paragraphs, button, note), html: html(origin, greeting, paragraphs, button, note, look), push };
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
      `${title}: ${pay.planName}`, { title, body, url }, undefined,
      { title, eyebrow: 'Seu plano', tone: 'success', facts: [['Plano', pay.planName], ...(until ? [['Ativo até', until] as [string, string]] : []), ...(credits !== null ? [['Saldo', classes(credits)] as [string, string]] : [])] });
  }
  const left = pay.kind === 'credits' && pay.creditsLeft !== null ? ` (${classes(pay.creditsLeft, ' restante')})` : '';
  const body = `Seu plano ${pay.planName} vence em ${until ?? 'breve'}${left}. Renove pelo app para não ficar sem aulas.`;
  return build(origin, greeting, [body], { label: 'Renovar plano', url: `${origin}${url}` },
    `Seu plano ${pay.planName} vence em ${until ?? 'breve'}`, { title: 'Plano vencendo', body, url }, REMINDER_NOTE,
    { title: 'Seu plano está vencendo', eyebrow: 'Seu plano', tone: 'warning', facts: [['Plano', pay.planName], ['Vence em', until ?? 'breve'], ...(left ? [['Saldo', classes(pay.creditsLeft!, ' restante')] as [string, string]] : [])] });
}

function receivedMessage(item: ClaimedItem, origin: string, greeting: string): Message {
  const { received, payment } = item;
  if (!received || !payment?.expiresAt) throw new Error('received notice without classes');
  const amount = classes(received.credits); const until = dayMonthLabel(payment.expiresAt, STUDIO.timezone); const url = '/aluno/agenda';
  const body = `${received.from} enviou ${amount} de spinning para você. Use até ${until}.`;
  return build(origin, greeting, [body, 'É só entrar na sua conta, escolher o dia e o horário e reservar.'], { label: 'Reservar uma aula', url: `${origin}${url}` },
    `${received.from} enviou ${amount} para você`, { title: `Você recebeu ${amount}`, body, url }, `Você recebeu este aviso porque ${received.from} dividiu um pacote de aulas com você.`,
    { title: `Você recebeu ${amount}!`, eyebrow: 'Aulas para você', tone: 'success', facts: [['De', received.from], ['Aulas', String(received.credits)], ['Usar até', until]] });
}

function absenceMessage(item: ClaimedItem, s: ClaimedSession, origin: string, greeting: string): Message {
  const { absence } = item;
  if (!absence) throw new Error('absence notice without absence');
  const when = dateTimeLabel(s.startsAt, s.timezone); const url = '/aluno/reservas';
  // The month of the class: a notice about the 31st may leave on the 1st.
  const month = new Intl.DateTimeFormat('pt-BR', { timeZone: STUDIO.timezone, month: 'long' }).format(new Date(s.startsAt));
  const missed = `Você faltou à aula ${s.title} de ${when} sem cancelar. É a sua ${absence.number}ª falta sem cancelar em ${month}${absence.afterPause ? ' depois da última pausa' : ''}`;
  const button = { label: 'Ver minhas aulas', url: `${origin}${url}` }; const note = `Você recebeu este aviso porque tem o plano mensal ilimitado. Veja as regras em ${origin}/regras`;
  const mistake = 'Se houve engano, fale com o Studio pelo WhatsApp.'; const facts = classFacts(s, when);
  if (absence.pausedUntil) {
    const until = dateTimeLabel(absence.pausedUntil, STUDIO.timezone);
    const body = `${missed}. Por isso, suas reservas ficam pausadas por 7 dias, até ${until}.`;
    return build(origin, greeting, [body, 'As aulas que você já reservou continuam valendo.', mistake], button, `Reservas pausadas até ${until}`,
      { title: 'Suas reservas estão pausadas', body: `${body} As aulas que você já reservou continuam valendo.`, url }, note,
      { title: 'Reservas pausadas', eyebrow: 'Mensal ilimitado', tone: 'danger', facts: [...facts, ['Pausa até', until]] });
  }
  const body = `${missed}. Na terceira no mesmo mês, as reservas ficam pausadas por ${absence.afterPause ? 'mais ' : ''}7 dias.`;
  return build(origin, greeting, [body, 'Quando não puder vir, cancele pelo app dentro do prazo: a vaga fica livre para outra pessoa.', mistake], button, `Falta sem cancelar: ${s.title} (${when})`,
    { title: 'Falta sem cancelar', body, url }, note,
    { title: 'Falta sem cancelar', eyebrow: 'Mensal ilimitado', tone: 'warning', facts });
}

export function buildMessage(item: ClaimedItem, origin: string, now = new Date()): Message {
  const greeting = `Olá, ${firstName(item.recipient.name)}!`;
  if (item.kind === 'payment_confirmed' || item.kind === 'plan_expiring') return paymentMessage(item, origin, greeting);
  if (item.kind === 'classes_received') return receivedMessage(item, origin, greeting);
  const s = item.session;
  if (!s) throw new Error('class notice without class');
  if (item.kind === 'absence_notice') return absenceMessage(item, s, origin, greeting);
  if (item.kind === 'waitlist_spot') {
    const when = dateTimeLabel(s.startsAt, s.timezone);
    const body = `Abriu vaga na aula ${s.title} de ${when}. Reserve rápido pelo app: a vaga é de quem reservar primeiro.`;
    const url = `/aluno/aulas/${s.id}`;
    return build(origin, greeting, [body], { label: 'Reservar agora', url: `${origin}${url}` }, `Abriu vaga: ${s.title} (${when})`,
      { title: 'Abriu vaga!', body, url }, 'Você recebeu este aviso porque entrou na lista de espera desta aula.',
      { title: 'Abriu vaga!', eyebrow: 'Lista de espera', tone: 'success', facts: classFacts(s, when) });
  }
  if (item.kind === 'class_message') {
    const when = dateTimeLabel(s.startsAt, s.timezone);
    const message = (item.message?.text ?? '').trim();
    const title = `Recado do Studio — ${s.title} (${when})`;
    const lines = message.split(/\r?\n+/).map(line => line.trim()).filter(Boolean);
    const url = `/aluno/aulas/${s.id}`;
    return build(origin, greeting, [`Recado sobre a sua aula ${s.title} de ${when}:`, ...lines], { label: 'Ver aula', url: `${origin}${url}` }, title,
      { title, body: clip(lines.join(' '), 300), url }, undefined,
      { title: 'Recado do Studio', eyebrow: 'Sua aula', facts: classFacts(s, when) });
  }
  if (item.kind === 'session_cancelled') {
    const when = dateTimeLabel(s.startsAt, s.timezone);
    const outcome = item.charge === 'credit' ? 'O crédito da aula voltou para o seu saldo.'
      : item.charge === 'period' ? 'Sua reserva foi cancelada; nada foi descontado do seu plano.'
      : 'Sua reserva foi cancelada.';
    const body = `Sua aula ${s.title} de ${when} foi cancelada pelo Studio. ${outcome}`;
    const url = '/aluno/reservas'; const button = { label: 'Ver minhas aulas', url: `${origin}${url}` };
    const paragraphs = [body, 'Se quiser, escolha outro horário na agenda.'];
    return build(origin, greeting, paragraphs, button, `Aula cancelada: ${s.title} (${when})`, { title: 'Aula cancelada', body, url }, undefined,
      { title: 'Aula cancelada', eyebrow: 'Sua aula', tone: 'danger', facts: classFacts(s, when, item.bikeLabel) });
  }
  if (item.kind === 'session_moved') {
    if (!item.movedFrom) throw new Error('moved notice without the old time');
    const before = dateTimeLabel(item.movedFrom, s.timezone); const when = dateTimeLabel(s.startsAt, s.timezone);
    const body = `Sua aula ${s.title} mudou de horário: era ${before} e agora é ${when}. Sua reserva continua valendo.`;
    // The deadline follows the new time: moved to very soon, only the Studio can take the reservation off.
    const giveUp = s.cancelUntil && Date.parse(s.cancelUntil) <= now.getTime() ? 'Se não puder ir nesse horário, fale com o Studio pelo WhatsApp.'
      : `Se não puder ir nesse horário, cancele pelo app${s.cancelUntil ? ` até ${dateTimeLabel(s.cancelUntil, s.timezone)}` : ''}.`;
    const url = `/aluno/aulas/${s.id}`;
    return build(origin, greeting, [body, giveUp], { label: 'Ver aula', url: `${origin}${url}` }, `Mudou o horário: ${s.title} (${when})`,
      { title: 'Mudou o horário da sua aula', body: `${body} ${giveUp}`, url }, undefined,
      { title: 'Mudou o horário', eyebrow: 'Sua aula', tone: 'warning', facts: classFacts(s, when, item.bikeLabel) });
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
  return build(origin, greeting, [body], button, `Lembrete: ${s.title} ${when}`, { title: 'Lembrete de aula', body, url }, REMINDER_NOTE,
    { title: 'Bora pedalar!', eyebrow: 'Lembrete de aula', facts: classFacts(s, when, item.bikeLabel) });
}
