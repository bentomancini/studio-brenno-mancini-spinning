import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612260002: fixes found in the general review of 26/12/2026.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID();
const hour = 3600000; const day = 86400000;
const unrestricted = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const error = (code: string, message: string) => ({ code, message });
const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null) =>
  db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) r', [action, id, JSON.stringify(body), version, actor.userId])).rows[0].r as Json);
const payments = (action: string, id: string | null, body: unknown, paymentKey: string | null = null, version: number | null = null) =>
  db.as(admin, async c => (await c.query('select public.studio_payments_admin($1,$2,$3::jsonb,$4,$5,$6) r', [action, id, JSON.stringify(body), paymentKey, version, admin.userId])).rows[0].r as Json);
const asaas = (action: string, body: unknown) => db.as(null, async c => (await c.query('select public.studio_asaas($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json, 'service_role');
const reviews = (actor: Actor, action: string, id: string | null = null) =>
  db.as(actor, async c => (await c.query('select public.studio_payment_reviews($1,$2,$3) r', [action, id, actor.userId])).rows[0].r as Json);
const privacy = (id: string, version: number) =>
  db.as(admin, async c => (await c.query("select public.studio_privacy('admin.students.anonymize',$1,$2::jsonb,$3,$4) r", [id, JSON.stringify({ confirm: 'ANONIMIZAR' }), version, admin.userId])).rows[0].r as Json);
const claim = () => db.as(null, async c => (await c.query("select public.studio_notifications_dispatch('claim',$1::jsonb) r", [JSON.stringify({ limit: 50, kinds: ['class_reminder', 'waitlist_spot'] })])).rows[0].r as { items: Json[] }, 'service_role');
const waitlist = (actor: Actor, action: string, id: string) => db.as(actor, async c => (await c.query('select public.studio_waitlist($1,$2,$3) r', [action, id, actor.userId])).rows[0].r as Json);
const planNamed = async (name: string) => ((await billing(admin, 'admin.read')).plans as Json[]).find(p => p.name === name)!;
const bikes = (n: number) => Promise.all(Array.from({ length: n }, () => db.command(admin, 'admin.bikes.create', { label: `R-${key()}`.slice(0, 40) })));
async function session(bikeIds: string[], capacity: number, startsIn = 2 * day) {
  const startsAt = new Date(Date.now() + startsIn).toISOString();
  return db.command(admin, 'admin.sessions.create', { title: 'TEST review', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + hour).toISOString(),
    timezone: 'America/Sao_Paulo', capacity, bikeMode: 'required', bikeIds, status: 'published' });
}
const reserve = async (actor: Actor, s: Json, bikeId: string) => ((await db.command(actor, 'reserve', { sessionId: s.id, bikeId }, null, key())).reference as Json).reservationId as string;
const local = (value: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(value));

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST review instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies: unrestricted }, null, null, settings.version as number);
});
afterAll(async () => { await db.stop(); });

describe('1. one Pix code per order', () => {
  test('manualPix is remembered, only by the owner and only while pending', async () => {
    const student = await db.actor(); const plan = await planNamed('Pacote de 5 aulas');
    const order = await billing(student, 'me.checkout', null, { planId: plan.id });
    expect(order.manualPix).toBe(false);
    await expect(billing(await db.actor(), 'me.payment.manual', order.id as string)).rejects.toMatchObject(error('PT409', 'PAYMENT_NOT_PENDING'));
    expect(await billing(student, 'me.payment.manual', order.id as string)).toMatchObject({ manualPix: true, version: order.version });
    expect(((await billing(student, 'me.read')).membership as Json).pending).toMatchObject({ manualPix: true });
    // A new order starts clean.
    const other = await planNamed('Pacote de 10 aulas');
    expect((await billing(student, 'me.checkout', null, { planId: other.id })).manualPix).toBe(false);
  });
});

describe('2. the last day of the plan is a full day', () => {
  test('every way of paying ends at 23:59:59 in São Paulo; early renewals keep every day', async () => {
    const student = await db.actor(); const monthly = await planNamed('Mensal ilimitado');
    const first = await payments('admin.payments.create', null, { studentId: student.studentId, planId: monthly.id, method: 'pix' }, key());
    const lastDay = local(new Date(Date.parse(first.startsAt as string) + 30 * day).toISOString()).slice(0, 10);
    expect(local(first.expiresAt as string)).toBe(`${lastDay} 23:59:59`);
    const order = await billing(student, 'me.checkout', null, { planId: monthly.id });
    const second = await billing(admin, 'admin.payments.confirm', order.id as string, {}, order.version as number);
    expect(second.startsAt).toBe(first.expiresAt);
    expect(Date.parse(second.expiresAt as string) - Date.parse(first.expiresAt as string)).toBe(30 * day);
    const third = await billing(student, 'me.checkout', null, { planId: monthly.id }); const linkId = `lnk_${key().slice(0, 12)}`;
    await asaas('checkout.attach', { paymentId: third.id, linkId, url: `https://sandbox.asaas.com/c/${linkId}`, method: 'boleto' });
    expect((await asaas('event', { id: `evt_${key()}`, event: 'PAYMENT_RECEIVED', payment: { id: `pay_${key().slice(0, 10)}`, paymentLink: linkId, billingType: 'BOLETO', value: 349.9 } })).outcome).toBe('paid');
    expect(local(((await billing(student, 'me.read')).membership as Json).validUntil as string)).toMatch(/ 23:59:59$/);
  });
});

describe('3. undoing an old monthly plan never shortens the current one', () => {
  test('the first month is over and the second is running: voiding the first changes nothing', async () => {
    const student = await db.actor(); const monthly = await planNamed('Mensal ilimitado');
    const old = await payments('admin.payments.create', null, { studentId: student.studentId, planId: monthly.id, method: 'pix' }, key());
    const current = await payments('admin.payments.create', null, { studentId: student.studentId, planId: monthly.id, method: 'pix' }, key());
    // 50 days later: the second plan was paid 10 days before the first one ended.
    await db.rows("update app_private.plan_payments set starts_at=starts_at-interval '50 days', expires_at=expires_at-interval '50 days', decided_at=decided_at-interval '30 days' where student_id=$1", [student.studentId]);
    const before = ((await billing(student, 'me.read')).membership as Json);
    expect(before.status).toBe('active');
    await payments('admin.payments.void', old.id as string, { reason: 'Lançado errado' }, null, old.version as number);
    const after = ((await billing(student, 'me.read')).membership as Json);
    expect(after.validUntil).toBe(before.validUntil); expect(current.id).not.toBe(old.id);
  });
});

describe('4. an unavailable bike is not a free spot', () => {
  test('cancelling its booking lowers the capacity and tells nobody; the class can still be edited', async () => {
    const [a, b] = await bikes(2); const s = await session([a.id, b.id] as string[], 2);
    const one = await db.actor(); const two = await db.actor(); const waiting = await db.actor();
    await reserve(one, s, a.id as string); const broken = await reserve(two, s, b.id as string);
    await waitlist(waiting, 'join', s.id as string);
    await db.as(admin, c => c.query('select public.studio_bike_availability($1,true,$2,$3)', [b.id, b.version, admin.userId]));
    await db.command(two, 'cancel', {}, broken, key());
    const now = await db.read(admin, 'admin.sessions', s.id as string);
    expect(now).toMatchObject({ capacity: 1, availability: 0 });
    expect((await claim()).items.filter(item => (item.session as Json)?.id === s.id)).toEqual([]);
    expect((await db.command(admin, 'admin.sessions.update', { title: 'TEST editada' }, s.id as string, null, now.version as number)).title).toBe('TEST editada');
  });

  test('a real spot still notifies the waitlist', async () => {
    const [a] = await bikes(1); const s = await session([a.id] as string[], 1);
    const one = await db.actor(); const waiting = await db.actor(); const booked = await reserve(one, s, a.id as string);
    await waitlist(waiting, 'join', s.id as string); await db.command(one, 'cancel', {}, booked, key());
    expect((await claim()).items.filter(item => (item.session as Json)?.id === s.id)).toMatchObject([{ kind: 'waitlist_spot' }]);
  });
});

describe('5. a class that changed time gets a new reminder', () => {
  test('reminder sent, class moved to tomorrow, reminder sent again 2 hours before', async () => {
    const [a] = await bikes(1); const s = await session([a.id] as string[], 1, hour); const student = await db.actor();
    const booked = await reserve(student, s, a.id as string);
    await db.rows("update app_private.reservations set created_at=now()-interval '5 days' where id=$1", [booked]);
    const mine = async () => (await claim()).items.filter(item => item.kind === 'class_reminder' && (item.session as Json).id === s.id);
    expect(await mine()).toHaveLength(1); expect(await mine()).toHaveLength(0);
    const current = await db.read(admin, 'admin.sessions', s.id as string);
    const startsAt = new Date(Date.now() + day).toISOString();
    await db.command(admin, 'admin.sessions.update', { startsAt, endsAt: new Date(Date.parse(startsAt) + hour).toISOString() }, s.id as string, null, current.version as number);
    expect(await mine()).toHaveLength(0);
    // Time passes (same row, no reschedule): only the clock is simulated, and the notice of the new time is a day old.
    await db.dba(async c => { await c.query('alter table app_private.class_sessions disable trigger studio_reminder_on_reschedule'); await c.query('alter table app_private.class_sessions disable trigger studio_enqueue_session_moved'); await c.query("update app_private.notification_outbox set created_at=created_at-interval '1 day' where session_id=$1 and kind='session_moved'", [s.id]); await c.query("update app_private.class_sessions set starts_at=now()+interval '1 hour', ends_at=now()+interval '2 hours' where id=$1", [s.id]); await c.query('alter table app_private.class_sessions enable trigger studio_reminder_on_reschedule'); await c.query('alter table app_private.class_sessions enable trigger studio_enqueue_session_moved'); });
    expect(await mine()).toHaveLength(1);
  });
});

describe('6. Asaas payments that need a decision', () => {
  test('listed once per payment with the amount, only for admins, until marked as solved', async () => {
    const student = await db.actor(); const plan = await planNamed('Pacote de 5 aulas');
    const order = await billing(student, 'me.checkout', null, { planId: plan.id }); const linkId = `pix_${key().slice(0, 12)}`;
    await asaas('checkout.attach', { paymentId: order.id, linkId, payload: '000201TEST', method: 'pix' });
    const ap = { id: `pay_${key().slice(0, 10)}`, pixQrCodeId: linkId, billingType: 'PIX', value: 1.5 };
    for (const event of ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']) expect((await asaas('event', { id: `evt_${key()}`, event, payment: ap })).outcome).toBe('amount_mismatch');
    await expect(reviews(student, 'list')).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
    const mine = async () => ((await reviews(admin, 'list')).items as Json[]).filter(item => item.studentId === student.studentId);
    const [item, ...rest] = await mine();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ outcome: 'amount_mismatch', paidCents: 150, amountCents: order.amountCents, reference: order.reference, planName: 'Pacote de 5 aulas' });
    expect(await reviews(admin, 'resolve', item.id as string)).toEqual({ resolved: true });
    expect(await mine()).toEqual([]);
    await expect(reviews(admin, 'resolve', 'evt_missing')).rejects.toMatchObject(error('PT404', 'NOT_FOUND'));
  });
});

describe('membership: a pack without classes is not an expired plan', () => {
  test('creditsUsedUp while the pack is still valid', async () => {
    const student = await db.actor(); const [a] = await bikes(1);
    const single = await billing(admin, 'admin.plans.create', null, { name: `Avulsa ${key().slice(0, 6)}`, kind: 'credits', classCredits: 1, priceCents: 5000, durationDays: 30, active: true });
    await payments('admin.payments.create', null, { studentId: student.studentId, planId: single.id, method: 'pix' }, key());
    expect((await billing(student, 'me.read')).membership).toMatchObject({ status: 'active', creditsUsedUp: false });
    await reserve(student, await session([a.id] as string[], 1), a.id as string);
    expect((await billing(student, 'me.read')).membership).toMatchObject({ status: 'expired', creditsUsedUp: true, lastExpiredAt: null });
  });
});

describe('7-9. students, invitations and administrators', () => {
  test('erasure: pending until the login is rewritten; a reopened record is cleaned again', async () => {
    const student = await db.actor(); const id = student.studentId!;
    const before = await db.read(admin, 'admin.students', id); expect(before.erasurePending).toBe(false);
    await privacy(id, before.version as number);
    const half = await db.read(admin, 'admin.students', id); expect(half).toMatchObject({ fullName: 'Aluno removido', erasurePending: true });
    await db.rows("update auth.users set email='removido-'||id||'@example.invalid' where id=$1", [student.userId]);
    expect((await db.read(admin, 'admin.students', id)).erasurePending).toBe(false);
    const reopened = await db.command(admin, 'admin.students.update', { restore: true, fullName: 'Nome de volta', phone: '19 90000-0000' }, id, null, half.version as number);
    await privacy(id, reopened.version as number);
    expect(await db.read(admin, 'admin.students', id)).toMatchObject({ fullName: 'Aluno removido', phone: null, archivedAt: expect.any(String) });
  });

  test('an invitation to the wrong address can be cancelled and sent again; an accepted one cannot', async () => {
    const pre = await db.command(admin, 'admin.students.create', { fullName: 'TEST convite', contactEmail: 'errado@example.invalid' });
    const invitee = randomUUID(); const inviteeSession = randomUUID();
    await db.rows('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())', [invitee, `wrong-${key()}@example.invalid`]);
    await db.rows('insert into auth.sessions(id,user_id) values($1,$2)', [inviteeSession, invitee]);
    await db.bridge('link_invitation', { userId: invitee, studentId: pre.id, version: pre.version }, admin);
    const invited = await db.read(admin, 'admin.students', pre.id as string); const body = { studentId: pre.id, version: invited.version };
    await expect(db.bridge('cancel_invitation', body, await db.actor())).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
    await expect(db.bridge('cancel_invitation', { ...body, version: 99 }, admin)).rejects.toMatchObject(error('PT409', 'VERSION_CONFLICT'));
    expect(await db.bridge('cancel_invitation', body, admin)).toEqual({ userId: invitee });
    expect(await db.bridge('cancel_invitation', body, admin)).toEqual({ userId: invitee });
    // The person who received it can no longer take over the record.
    await expect(db.session({ userId: invitee, sessionId: inviteeSession, studentId: null as unknown as string }, 'register')).rejects.toMatchObject(error('PT403', 'ACCOUNT_DISABLED'));
    await db.bridge('unlink_invitation', body, admin);
    expect(await db.read(admin, 'admin.students', pre.id as string)).toMatchObject({ invited: false, userId: null });
    await expect(db.bridge('unlink_invitation', body, admin)).rejects.toMatchObject(error('PT409', 'VERSION_CONFLICT'));
    const active = await db.actor(); const record = await db.read(admin, 'admin.students', active.studentId!);
    await expect(db.bridge('cancel_invitation', { studentId: active.studentId, version: record.version }, admin)).rejects.toMatchObject(error('PT409', 'VERSION_CONFLICT'));
  });

  test('an administrator cannot archive another one', async () => {
    const other = await db.actor('admin'); const record = await db.read(admin, 'admin.students', other.studentId!);
    await expect(db.command(admin, 'admin.students.archive', {}, other.studentId, null, record.version as number)).rejects.toMatchObject(error('PT409', 'CANNOT_ARCHIVE_ADMIN'));
    expect((await db.read(admin, 'admin.students', other.studentId!)).archivedAt).toBeNull();
  });
});
