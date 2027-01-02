// Texts and sending of the notices added by 202612110002 (fakes only, nothing leaves the machine).
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildMessage, dayMonthLabel, type ClaimedItem, type ClaimedPayment } from '@/lib/server/notifications/messages';
import { sendPush, type PushSend } from '@/lib/server/notifications/channels';
import { runDispatch, type DispatchRpc } from '@/lib/server/notifications/dispatcher';
import { afterReservationCancel } from '@/lib/server/waitlist';
import { classMessageInput, notificationTopics } from '@/contracts';

const origin = 'https://studio.example.invalid';
const now = new Date('2026-12-12T19:00:00Z');
const classId = randomUUID();
const session = { id: classId, title: 'Spin <b>&</b> Co', startsAt: '2026-12-12T21:00:00Z', timezone: 'America/Sao_Paulo', cancelUntil: null };
const pack: ClaimedPayment = { id: randomUUID(), planName: 'Pacote de 5 aulas', kind: 'credits', classCredits: 5, creditsLeft: 5, startsAt: '2026-12-11T12:00:00Z', expiresAt: '2027-01-10T12:00:00Z', method: 'pix' };
const monthly: ClaimedPayment = { ...pack, planName: 'Mensal ilimitado', kind: 'period', classCredits: null, creditsLeft: null };
const endpoint = 'https://fcm.googleapis.com/fcm/send/test-device';
function item(overrides: Partial<ClaimedItem>): ClaimedItem {
  return { id: randomUUID(), kind: 'class_reminder', attempt: 1, emailPending: true, pushPending: true,
    recipient: { name: 'Maria Silva', email: 'maria@example.invalid', emailOptOut: false },
    session: null, bikeLabel: null, charge: null, payment: null, message: null, push: [{ endpoint, p256dh: 'k', auth: 'a' }], ...overrides };
}
beforeEach(() => {
  vi.stubEnv('APP_ENV', 'test'); vi.stubEnv('APP_ORIGIN', 'http://localhost:3000'); vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:54321'); vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'test-key-placeholder');
  for (const name of ['BREVO_API_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']) vi.stubEnv(name, '');
});
afterEach(() => vi.unstubAllEnvs());

describe('payment notices', () => {
  test('dates of plans are shown in the Studio zone', () => {
    expect(dayMonthLabel('2027-01-10T02:30:00Z', 'America/Sao_Paulo')).toBe('09/01');
    expect(dayMonthLabel('2027-01-10T12:00:00Z', 'America/Sao_Paulo')).toBe('10/01');
  });
  test('payment_confirmed: plan and validity, classes for packs, "Plano liberado" for courtesy', () => {
    const paid = buildMessage(item({ kind: 'payment_confirmed', payment: pack }), origin, now);
    expect(paid.push).toEqual({ title: 'Pagamento confirmado', body: 'Pagamento confirmado! Seu plano Pacote de 5 aulas está ativo até 10/01. Você tem 5 aulas.', url: '/aluno/planos' });
    expect(paid.subject).toBe('Pagamento confirmado: Pacote de 5 aulas');
    expect(paid.text).toContain(`${origin}/aluno/planos`);
    expect(paid.html).toContain('Olá, Maria!');
    expect(buildMessage(item({ kind: 'payment_confirmed', payment: { ...pack, creditsLeft: 1 } }), origin, now).push.body).toContain('Você tem 1 aula.');
    expect(buildMessage(item({ kind: 'payment_confirmed', payment: monthly }), origin, now).push.body).toBe('Pagamento confirmado! Seu plano Mensal ilimitado está ativo até 10/01.');
    const courtesy = buildMessage(item({ kind: 'payment_confirmed', payment: { ...monthly, method: 'courtesy' } }), origin, now);
    expect(courtesy.push).toMatchObject({ title: 'Plano liberado', body: 'Plano liberado! Seu plano Mensal ilimitado está ativo até 10/01.' });
    expect(courtesy.subject).toBe('Plano liberado: Mensal ilimitado');
    // Before 202612110001 there is no method: a normal confirmation.
    expect(buildMessage(item({ kind: 'payment_confirmed', payment: { ...pack, method: null } }), origin, now).push.title).toBe('Pagamento confirmado');
  });
  test('plan_expiring: due date, classes left for packs, opt-out note', () => {
    const due = { ...pack, expiresAt: '2026-12-14T15:00:00Z', creditsLeft: 3 };
    const message = buildMessage(item({ kind: 'plan_expiring', payment: due }), origin, now);
    expect(message.push).toEqual({ title: 'Plano vencendo', body: 'Seu plano Pacote de 5 aulas vence em 14/12 (3 aulas restantes). Renove pelo app para não ficar sem aulas.', url: '/aluno/planos' });
    expect(message.subject).toBe('Seu plano Pacote de 5 aulas vence em 14/12');
    expect(message.html).toContain('desative-os no seu perfil');
    expect(buildMessage(item({ kind: 'plan_expiring', payment: { ...due, creditsLeft: 1 } }), origin, now).push.body).toContain('(1 aula restante)');
    expect(buildMessage(item({ kind: 'plan_expiring', payment: { ...monthly, expiresAt: due.expiresAt } }), origin, now).push.body)
      .toBe('Seu plano Mensal ilimitado vence em 14/12. Renove pelo app para não ficar sem aulas.');
  });
});

describe('class notices', () => {
  test('waitlist_spot: class, date and first-come rule; link to the class', () => {
    const message = buildMessage(item({ kind: 'waitlist_spot', session }), origin, now);
    expect(message.push).toEqual({ title: 'Abriu vaga!', body: 'Abriu vaga na aula Spin <b>&</b> Co de sáb 12/12, 18:00. Reserve rápido pelo app: a vaga é de quem reservar primeiro.', url: `/aluno/aulas/${classId}` });
    expect(message.subject).toBe('Abriu vaga: Spin <b>&</b> Co (sáb 12/12, 18:00)');
    expect(message.html).not.toContain('<b>&</b>'); expect(message.html).toContain('Spin &lt;b&gt;&amp;&lt;/b&gt; Co');
    expect(message.text).toContain(`${origin}/aluno/aulas/${classId}`);
  });
  test('class_message: title with class and date, escaped lines, short push body', () => {
    const text = 'Tragam <garrafinha> de água.\n\nAté sábado!';
    const message = buildMessage(item({ kind: 'class_message', session, message: { text } }), origin, now);
    expect(message.subject).toBe('Recado do Studio — Spin <b>&</b> Co (sáb 12/12, 18:00)');
    expect(message.push).toEqual({ title: 'Recado do Studio — Spin <b>&</b> Co (sáb 12/12, 18:00)', body: 'Tragam <garrafinha> de água. Até sábado!', url: `/aluno/aulas/${classId}` });
    expect(message.html).toContain('Tragam &lt;garrafinha&gt; de água.'); expect(message.html).not.toContain('<garrafinha>');
    expect(message.text).toContain('Tragam <garrafinha> de água.\n\nAté sábado!');
    const long = buildMessage(item({ kind: 'class_message', session, message: { text: 'a'.repeat(500) } }), origin, now);
    expect(long.push.body).toHaveLength(300); expect(long.push.body.endsWith('…')).toBe(true);
  });
  test('missing data or an unknown kind throws (the dispatcher closes such items)', () => {
    expect(() => buildMessage(item({ kind: 'payment_confirmed' }), origin, now)).toThrow();
    expect(() => buildMessage(item({ kind: 'waitlist_spot' }), origin, now)).toThrow();
    expect(() => buildMessage(item({ kind: 'surprise' as ClaimedItem['kind'], session }), origin, now)).toThrow();
  });
});

describe('sending', () => {
  test('a spot notice is urgent and short-lived on push', async () => {
    const send = vi.fn<PushSend>(async () => ({}));
    const config = { publicKey: 'test-public', privateKey: 'test-private', subject: 'mailto:test@example.invalid' };
    const spot = item({ kind: 'waitlist_spot', session });
    await sendPush(spot, buildMessage(spot, origin, now), config, send);
    expect(send.mock.calls[0][2]).toMatchObject({ TTL: 3600, urgency: 'high' });
    const paid = item({ kind: 'payment_confirmed', payment: pack });
    await sendPush(paid, buildMessage(paid, origin, now), config, send);
    expect(send.mock.calls[1][2]).toMatchObject({ TTL: 86400, urgency: 'normal' });
  });
  test('a malformed item is acknowledged as skipped and never blocks the batch', async () => {
    const good = item({ kind: 'payment_confirmed', payment: pack, push: [] }); const bad = item({ kind: 'payment_confirmed', payment: null });
    let claims = 0;
    const rpc = vi.fn<DispatchRpc>(async (_name, args) => ({ data: args.p_action === 'claim' ? { items: claims++ === 0 ? [bad, good] : [] } : { acked: 2 }, error: null }));
    const counts = await runDispatch({ rpc, origin, budgetMs: 20000 });
    expect(counts).toMatchObject({ claimed: 2 });
    const ackCall = rpc.mock.calls.find(([, args]) => args.p_action === 'ack')!;
    const acks = (ackCall[1].p_body as { items: Record<string, unknown>[] }).items;
    expect(acks.find(a => a.id === bad.id)).toEqual({ id: bad.id, email: 'skipped', push: 'skipped', error: 'message:invalid', okEndpoints: [], goneEndpoints: [] });
    expect(acks.find(a => a.id === good.id)).toMatchObject({ email: 'skipped', push: 'skipped' }); // unconfigured providers in tests
  });
  test('after a cancellation the dispatcher runs at once, but not for replays or rejections', async () => {
    const dispatch = vi.fn(async () => null);
    const applied = { outcome: 'applied', replayed: false };
    expect(await afterReservationCancel(applied, dispatch)).toBe(applied);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await afterReservationCancel({ outcome: 'applied', replayed: true }, dispatch);
    await afterReservationCancel({ outcome: 'rejected' }, dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('classes received from another student', () => {
  const theirs: ClaimedPayment = { ...pack, planName: 'Pacote de 20 aulas', classCredits: 20, creditsLeft: 17, expiresAt: '2027-03-29T12:00:00Z' };
  test('says who sent, how many and until when, and opens the schedule', () => {
    const message = buildMessage(item({ kind: 'classes_received', payment: theirs, received: { from: 'Ana S.', credits: 3 } }), origin, now);
    expect(message.subject).toBe('Ana S. enviou 3 aulas para você');
    expect(message.push).toEqual({ title: 'Você recebeu 3 aulas', body: 'Ana S. enviou 3 aulas de spinning para você. Use até 29/03.', url: '/aluno/agenda' });
    expect(message.text).toContain('Olá, Maria!'); expect(message.text).toContain(`${origin}/aluno/agenda`); expect(message.html).toContain('Reservar uma aula');
    // Nothing about the pack of who sent: neither its balance nor its name.
    for (const text of [message.text, message.html]) { expect(text).not.toContain('17 aulas'); expect(text).not.toContain('Pacote de 20'); }
    const one = buildMessage(item({ kind: 'classes_received', payment: theirs, received: { from: '<b>Zé</b>', credits: 1 } }), origin, now);
    expect(one.subject).toBe('<b>Zé</b> enviou 1 aula para você'); expect(one.html).not.toContain('<b>Zé</b>');
    expect(() => buildMessage(item({ kind: 'classes_received', payment: theirs }), origin, now)).toThrow();
  });
});

describe('class moved to another time', () => {
  const moved = { kind: 'session_moved' as const, session: { ...session, startsAt: '2026-12-15T21:15:00Z', cancelUntil: '2026-12-15T20:15:00Z' }, movedFrom: '2026-12-14T20:15:00Z' };
  test('says when it was, when it is now, that the booking stands and until when to give up', () => {
    const message = buildMessage(item({ ...moved, bikeLabel: '07' }), origin, now);
    expect(message.subject).toBe('Mudou o horário: Spin <b>&</b> Co (ter 15/12, 18:15)');
    expect(message.push).toEqual({ title: 'Mudou o horário da sua aula', url: `/aluno/aulas/${classId}`,
      body: 'Sua aula Spin <b>&</b> Co mudou de horário: era seg 14/12, 17:15 e agora é ter 15/12, 18:15. Sua reserva continua valendo. Se não puder ir nesse horário, cancele pelo app até ter 15/12, 17:15.' });
    expect(message.text).toContain(`${origin}/aluno/aulas/${classId}`); expect(message.html).not.toContain('<b>&</b>'); expect(message.html).toContain('Ver aula');
  });
  test('moved to so soon that the app no longer cancels: talk to the Studio; no deadline set: no time shown', () => {
    const soon = buildMessage(item({ ...moved, session: { ...moved.session, startsAt: '2026-12-12T19:40:00Z', cancelUntil: '2026-12-12T18:40:00Z' } }), origin, now).push.body;
    expect(soon).toContain('fale com o Studio pelo WhatsApp'); expect(soon).not.toContain('cancele pelo app');
    expect(buildMessage(item({ ...moved, session: { ...moved.session, cancelUntil: null } }), origin, now).push.body).toMatch(/cancele pelo app\.$/);
    expect(() => buildMessage(item({ ...moved, movedFrom: null }), origin, now)).toThrow();
  });
  test('a database without the newest migrations refuses the new kinds: the other notices keep leaving', async () => {
    const asked: string[][] = [];
    const rpc = vi.fn<DispatchRpc>(async (_name, args) => {
      if (args.p_action === 'ack') return { data: { acked: 1 }, error: null };
      const { kinds } = args.p_body as { kinds: string[] }; asked.push(kinds);
      if (kinds.includes('session_moved')) return { data: null, error: { code: 'PT422', message: 'INVALID_INPUT' } };
      return { data: { items: asked.length === 3 ? [item({ kind: 'payment_confirmed', payment: pack, push: [] })] : [] }, error: null };
    });
    expect(await runDispatch({ rpc, origin, budgetMs: 20000 })).toMatchObject({ claimed: 1 });
    // First without the absences (202701010001), then also without the class that moved (202612300002).
    expect(asked[1].at(-1)).toBe('session_moved');
    expect(asked[2]).toEqual(['session_cancelled', 'class_reminder', 'payment_confirmed', 'plan_expiring', 'waitlist_spot', 'class_message', 'classes_received']);
    // Any other failure is still a failure.
    await expect(runDispatch({ rpc: async () => ({ data: null, error: { code: '57014' } }), origin, budgetMs: 20000 })).rejects.toThrow('dispatch claim failed');
  });
});

describe('absence on the unlimited plan', () => {
  const missed = (number: number, pausedUntil: string | null = null) => item({ kind: 'absence_notice', session: { ...session, startsAt: '2027-01-31T21:15:00Z' }, absence: { number, pausedUntil } });
  test('first and second: which one it is and what the third one does', () => {
    const message = buildMessage(missed(1), origin, now);
    expect(message.subject).toBe('Falta sem cancelar: Spin <b>&</b> Co (dom 31/01, 18:15)');
    expect(message.push).toEqual({ title: 'Falta sem cancelar', url: '/aluno/reservas',
      body: 'Você faltou à aula Spin <b>&</b> Co de dom 31/01, 18:15 sem cancelar. É a sua 1ª falta sem cancelar em janeiro. Na terceira no mesmo mês, as reservas ficam pausadas por 7 dias.' });
    expect(buildMessage(missed(2), origin, now).push.body).toContain('É a sua 2ª falta sem cancelar em janeiro.');
    expect(message.text).toContain(`${origin}/regras`); expect(message.text).toContain('Se houve engano, fale com o Studio'); expect(message.html).not.toContain('<b>&</b>');
  });
  test('after a pause in the same month the count starts again, and the notice says so', () => {
    const again = (number: number, pausedUntil: string | null = null) => { const notice = missed(number, pausedUntil); return buildMessage({ ...notice, absence: { ...notice.absence!, afterPause: true } }, origin, now).push.body; };
    expect(again(1)).toContain('É a sua 1ª falta sem cancelar em janeiro depois da última pausa. Na terceira no mesmo mês, as reservas ficam pausadas por mais 7 dias.');
    expect(again(3, '2027-02-07T22:05:00Z')).toContain('É a sua 3ª falta sem cancelar em janeiro depois da última pausa. Por isso, suas reservas ficam pausadas por 7 dias, até dom 07/02, 19:05.');
  });
  test('third: until when the bookings are paused, and that the booked classes stand', () => {
    const message = buildMessage(missed(3, '2027-02-07T22:05:00Z'), origin, now);
    expect(message.subject).toBe('Reservas pausadas até dom 07/02, 19:05');
    expect(message.push).toEqual({ title: 'Suas reservas estão pausadas', url: '/aluno/reservas',
      body: 'Você faltou à aula Spin <b>&</b> Co de dom 31/01, 18:15 sem cancelar. É a sua 3ª falta sem cancelar em janeiro. Por isso, suas reservas ficam pausadas por 7 dias, até dom 07/02, 19:05. As aulas que você já reservou continuam valendo.' });
    expect(message.html).toContain('Reservas pausadas'); expect(() => buildMessage(item({ kind: 'absence_notice', session }), origin, now)).toThrow();
  });
});

test('contracts: class message text is trimmed and limited; every notice kind is listed', () => {
  expect(classMessageInput.parse({ text: '  Olá turma  ' })).toEqual({ text: 'Olá turma' });
  expect(classMessageInput.safeParse({ text: '   oi  ' }).success).toBe(false);
  expect(classMessageInput.safeParse({ text: 'a'.repeat(501) }).success).toBe(false);
  expect(classMessageInput.safeParse({ text: 'Olá turma', extra: true }).success).toBe(false);
  expect(notificationTopics.map(t => t.kind)).toEqual(['session_cancelled', 'class_reminder', 'payment_confirmed', 'plan_expiring', 'waitlist_spot', 'class_message', 'classes_received', 'session_moved', 'absence_notice']);
});
