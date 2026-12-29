import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612110002: waitlist, class messages, payment_confirmed and plan_expiring.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID();
const day = 86400000;
const policies = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'restricted', minNoticeMinutes: 60 }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
type Item = Json & { id: string; kind: string; recipient: Json; session: Json | null; payment: Json | null; message: Json | null; push: Json[] };

const dispatch = (action: string, body: unknown = {}) => db.as(null, async c => (await c.query('select public.studio_notifications_dispatch($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json, 'service_role');
const kinds = ['session_cancelled', 'class_reminder', 'payment_confirmed', 'plan_expiring', 'waitlist_spot', 'class_message'];
const claim = async (limit = 50) => (await dispatch('claim', { limit, kinds })).items as Item[];
const ack = (items: unknown[]) => dispatch('ack', { items });
async function drain() {
  for (;;) { const items = await claim(); if (!items.length) return; await ack(items.map(i => ({ id: i.id, email: 'skipped', push: 'skipped' }))); }
}
const waitlist = (actor: Actor, action: string, session: unknown, expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_waitlist($1,$2,$3) r', [action, session, expected])).rows[0].r as Json);
const message = (actor: Actor, session: unknown, body: unknown, k: string = key(), expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_class_message($1,$2::jsonb,$3,$4) r', [session, JSON.stringify(body), k, expected])).rows[0].r as Json);
const me = (actor: Actor, action: string, body: unknown = {}) =>
  db.as(actor, async c => (await c.query('select public.studio_notifications_me($1,$2::jsonb,$3) r', [action, JSON.stringify(body), actor.userId])).rows[0].r as Json);
function billing(actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null) {
  return db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) result', [action, id, JSON.stringify(body), version, actor.userId])).rows[0].result as Json);
}
async function createClass(startsInMs: number, capacity = 1, bikes = capacity) {
  const created = await Promise.all(Array.from({ length: bikes }, async () => (await db.command(admin, 'admin.bikes.create', { label: `W-${key()}`.slice(0, 40) })) as Json));
  const startsAt = new Date(Date.now() + startsInMs).toISOString();
  return await db.command(admin, 'admin.sessions.create', { title: 'TEST Spin', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + 3600000).toISOString(),
    timezone: 'America/Sao_Paulo', capacity, bikeMode: 'none', bikeIds: created.map(b => b.id), status: 'published' }) as Json & { id: string; version: number };
}
const reserve = async (actor: Actor, session: Json) => {
  const result = await db.command(actor, 'reserve', { sessionId: session.id }, null, key());
  expect(result.outcome).toBe('applied');
  return (result.reference as { reservationId: string }).reservationId;
};
const spots = (sessionId: string) => db.rows<Json>("select o.*, w.student_id w_student from app_private.notification_outbox o join app_private.waitlist w on w.id=o.waitlist_id where o.kind='waitlist_spot' and o.session_id=$1 order by o.created_at, w.created_at", [sessionId]);
const entries = (sessionId: string) => db.rows<Json>('select * from app_private.waitlist where session_id=$1 order by created_at, id', [sessionId]);
const byPayment = (paymentId: string) => db.rows<Json>('select * from app_private.notification_outbox where payment_id=$1 order by kind', [paymentId]);
const sessionOf = (actor: Actor, id: string) => db.read(actor, 'sessions', id);

async function plan(name: string) { return ((await billing(admin, 'admin.read')).plans as Json[]).find(p => p.name === name)!; }
/** A paid payment written directly (like A1's manual/courtesy payments), dates relative to now. */
async function paid(student: Actor, planName: string, startsInDays: number, expiresInDays: number, duration = 30) {
  const p = await plan(planName);
  const rows = await db.rows<{ id: string }>(`insert into app_private.plan_payments(student_id,plan_id,plan_name,kind,class_credits,amount_cents,list_price_cents,duration_days,reference,status,starts_at,expires_at)
    values($1,$2,$3,$4,$5,$6,$6,$7,$8,'paid',now()+make_interval(days=>$9::integer),now()+make_interval(secs=>$10::double precision*86400)) returning id`,
  [student.studentId, p.id, p.name, p.kind, p.classCredits, p.priceCents, duration, `TST${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`, startsInDays, expiresInDays]);
  return rows[0].id;
}
const enqueueExpiring = async () => (await db.rows<{ n: number }>('select app_private.enqueue_plan_expiring() n'))[0].n;

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST waitlist instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies }, null, null, settings.version as number);
  const current = (await billing(admin, 'admin.read')).billing as Json;
  await billing(admin, 'admin.billing.update', null, { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo', requirePlan: false }, current.version as number);
});
afterAll(async () => { await db.stop(); });

describe('waitlist', () => {
  test('join only a full, future, published class; idempotent; positions; leave; admin list', async () => {
    const holder = await db.actor(); const a = await db.actor(); const b = await db.actor(); const outsider = await db.actor();
    const session = await createClass(2 * day, 1);
    await expect(waitlist(a, 'join', session.id)).rejects.toMatchObject({ code: 'PT409', message: 'SESSION_NOT_FULL' });
    await reserve(holder, session);
    await expect(waitlist(holder, 'join', session.id)).rejects.toMatchObject({ code: 'PT409', message: 'ALREADY_RESERVED' });
    await expect(waitlist(a, 'join', session.id, null)).rejects.toMatchObject({ code: 'PT422', message: 'EXPECTED_ACTOR_REQUIRED' });
    await expect(waitlist(a, 'join', session.id, b.userId)).rejects.toMatchObject({ code: 'PT409', message: 'ACTOR_CHANGED' });
    expect(await waitlist(a, 'join', session.id)).toEqual({ joined: true, position: 1, size: 1 });
    expect(await waitlist(a, 'join', session.id)).toEqual({ joined: true, position: 1, size: 1 }); // no duplicate
    expect(await waitlist(b, 'join', session.id)).toEqual({ joined: true, position: 2, size: 2 });
    expect(await entries(session.id)).toHaveLength(2);
    expect((await sessionOf(b, session.id)).waitlist).toEqual({ joined: true, position: 2, size: 2 });
    expect((await sessionOf(outsider, session.id)).waitlist).toEqual({ joined: false, position: null, size: 2 });
    expect((await sessionOf(holder, session.id)).availability).toBe(0);
    const list = await waitlist(admin, 'admin.list', session.id, null);
    expect((list.items as Json[]).map(i => i.studentId)).toEqual([a.studentId, b.studentId]);
    expect((list.items as Json[])[0]).toMatchObject({ studentName: expect.any(String), createdAt: expect.any(String), notifiedAt: null });
    await expect(waitlist(a, 'admin.list', session.id, null)).rejects.toMatchObject({ code: 'PT403', message: 'FORBIDDEN' });
    await expect(waitlist(admin, 'admin.list', randomUUID(), null)).rejects.toMatchObject({ code: 'PT404' });
    expect(await waitlist(a, 'leave', session.id)).toEqual({ joined: false });
    expect(await waitlist(a, 'leave', session.id)).toEqual({ joined: false }); // idempotent
    expect((await sessionOf(b, session.id)).waitlist).toEqual({ joined: true, position: 1, size: 1 });
    expect(await waitlist(a, 'join', session.id)).toEqual({ joined: true, position: 2, size: 2 }); // back at the end
    await expect(waitlist(a, 'surprise', session.id)).rejects.toMatchObject({ code: 'PT422' });
    await expect(db.as(null, c => c.query("select public.studio_waitlist('join',gen_random_uuid(),gen_random_uuid())"), 'anon')).rejects.toMatchObject({ code: '42501' });
  });

  test('past, cancelled and draft classes cannot be joined', async () => {
    const holder = await db.actor(); const student = await db.actor();
    const past = await createClass(2 * day, 1); await reserve(holder, past);
    await db.dba(c => c.query("update app_private.class_sessions set starts_at=now()-interval '2 hours', ends_at=now()-interval '1 hour' where id=$1", [past.id]));
    await expect(waitlist(student, 'join', past.id)).rejects.toMatchObject({ code: 'PT409', message: 'SESSION_NOT_BOOKABLE' });
    expect((await sessionOf(student, past.id)).waitlist).toEqual({ joined: false, position: null, size: 0 });
    const draft = await db.command(admin, 'admin.sessions.create', { title: 'TEST draft', instructorId: teacher, startsAt: new Date(Date.now() + 3 * day).toISOString(),
      endsAt: new Date(Date.now() + 3 * day + 3600000).toISOString(), timezone: 'America/Sao_Paulo', capacity: 1, bikeMode: 'none', bikeIds: [] });
    await expect(waitlist(student, 'join', draft.id)).rejects.toMatchObject({ code: 'PT404', message: 'NOT_FOUND' });
    await expect(waitlist(student, 'join', randomUUID())).rejects.toMatchObject({ code: 'PT404' });
  });

  test('a student cancellation notifies everybody on the list once per opening; reserving leaves the list', async () => {
    await drain();
    const holder = await db.actor(); const a = await db.actor(); const b = await db.actor();
    const session = await createClass(2 * day, 1);
    const rid = await reserve(holder, session);
    await waitlist(a, 'join', session.id); await waitlist(b, 'join', session.id);
    expect(await spots(session.id)).toEqual([]);
    expect((await db.command(holder, 'cancel', {}, rid, key())).outcome).toBe('applied');
    const first = await spots(session.id);
    expect(first.map(r => r.w_student)).toEqual([a.studentId, b.studentId]);
    expect(first.every(r => r.email_state === 'pending' && r.push_state === 'pending' && r.reservation_id === null)).toBe(true);
    expect((await entries(session.id)).every(e => e.notified_at instanceof Date)).toBe(true);
    const items = (await claim()).filter(i => i.kind === 'waitlist_spot');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ session: { id: session.id, title: 'TEST Spin', timezone: 'America/Sao_Paulo' }, payment: null, message: null,
      recipient: { email: expect.stringMatching(/@example\.invalid$/), emailOptOut: false } });
    await ack(items.map(i => ({ id: i.id, email: 'sent', push: 'skipped' })));
    // B takes the spot: B leaves the list, the class is full again.
    const ridB = await reserve(b, session);
    expect((await entries(session.id)).find(e => e.student_id === b.studentId)!.left_at).toBeInstanceOf(Date);
    expect((await sessionOf(b, session.id)).waitlist).toEqual({ joined: false, position: null, size: 1 });
    // B cancels: a NEW opening, so A (already told once) is told again; B is no longer listed.
    await db.command(b, 'cancel', {}, ridB, key());
    expect((await spots(session.id)).map(r => r.w_student)).toEqual([a.studentId, b.studentId, a.studentId]);
  });

  test('an opening that is already open does not notify again; admin cancellations and more capacity open spots', async () => {
    await drain();
    const s1 = await db.actor(); const s2 = await db.actor(); const waiting = await db.actor(); const late = await db.actor();
    const session = await createClass(2 * day, 2, 3);
    const r1 = await reserve(s1, session); const r2 = await reserve(s2, session);
    await waitlist(waiting, 'join', session.id);
    await db.command(admin, 'admin.cancel', {}, r1, key()); // admin cancellation: opening
    expect((await spots(session.id)).map(r => r.w_student)).toEqual([waiting.studentId]);
    await db.command(s2, 'cancel', {}, r2, key()); // a spot was already open: nobody new to tell
    expect(await spots(session.id)).toHaveLength(1);
    await drain();
    // Full again, then capacity 2 -> 3 opens a spot.
    await reserve(s1, session); await reserve(s2, session);
    await waitlist(late, 'join', session.id);
    const current = await db.read(admin, 'admin.sessions', session.id);
    await db.command(admin, 'admin.sessions.update', { capacity: 3 }, session.id, null, current.version as number);
    expect((await spots(session.id)).map(r => r.w_student)).toEqual([waiting.studentId, waiting.studentId, late.studentId]);
    // Editing something else does not notify.
    const again = await db.read(admin, 'admin.sessions', session.id);
    await db.command(admin, 'admin.sessions.update', { title: 'TEST Spin 2' }, session.id, null, again.version as number);
    expect(await spots(session.id)).toHaveLength(3);
  });

  test('a stale spot notice (spot taken before sending) is closed without sending', async () => {
    await drain();
    const holder = await db.actor(); const waiting = await db.actor(); const quick = await db.actor();
    const session = await createClass(2 * day, 1);
    const rid = await reserve(holder, session);
    await waitlist(waiting, 'join', session.id);
    await db.command(holder, 'cancel', {}, rid, key());
    await reserve(quick, session); // someone not on the list took it
    expect((await claim()).filter(i => i.kind === 'waitlist_spot')).toEqual([]);
    expect((await spots(session.id))[0]).toMatchObject({ last_error: 'stale', email_state: 'skipped', push_state: 'skipped', done_at: expect.any(Date) });
  });

  test('a cancelled class closes its list without spot notices; a started class closes it at the next claim', async () => {
    await drain();
    const holder = await db.actor(); const waiting = await db.actor();
    const session = await createClass(2 * day, 1);
    await reserve(holder, session); await waitlist(waiting, 'join', session.id);
    await db.command(admin, 'admin.sessions.archive', {}, session.id, null, session.version);
    expect(await spots(session.id)).toEqual([]);
    expect((await entries(session.id))[0].left_at).toBeInstanceOf(Date);
    expect((await sessionOf(waiting, session.id)).waitlist).toEqual({ joined: false, position: null, size: 0 });
    await drain();

    const other = await createClass(2 * day, 1);
    await reserve(holder, other); await waitlist(waiting, 'join', other.id);
    await db.dba(c => c.query("update app_private.class_sessions set starts_at=now()-interval '5 minutes', ends_at=now()+interval '55 minutes' where id=$1", [other.id]));
    await claim();
    expect((await entries(other.id))[0].left_at).toBeInstanceOf(Date);
  });

  test('an archived student leaves every list and gets no spot notice', async () => {
    await drain();
    const holder = await db.actor(); const leaving = await db.actor(); const staying = await db.actor();
    const session = await createClass(2 * day, 1);
    const rid = await reserve(holder, session);
    await waitlist(leaving, 'join', session.id); await waitlist(staying, 'join', session.id);
    const student = await db.read(admin, 'admin.students', leaving.studentId);
    await db.command(admin, 'admin.students.archive', {}, leaving.studentId, null, student.version as number);
    expect((await entries(session.id)).find(e => e.student_id === leaving.studentId)!.left_at).toBeInstanceOf(Date);
    expect((await sessionOf(staying, session.id)).waitlist).toEqual({ joined: true, position: 1, size: 1 });
    await db.command(holder, 'cancel', {}, rid, key());
    expect((await spots(session.id)).map(r => r.w_student)).toEqual([staying.studentId]);
  });

  test('housekeeping removes waitlist rows of classes ended more than 30 days ago', async () => {
    await drain();
    const holder = await db.actor(); const waiting = await db.actor();
    const session = await createClass(2 * day, 1);
    const rid = await reserve(holder, session); await waitlist(waiting, 'join', session.id);
    await db.command(holder, 'cancel', {}, rid, key()); await drain();
    await db.dba(c => c.query("update app_private.class_sessions set starts_at=now()-interval '40 days', ends_at=now()-interval '40 days'+interval '1 hour' where id=$1", [session.id]));
    await db.dba(c => c.query("update app_private.notification_outbox set created_at=now()-interval '41 days' where session_id=$1", [session.id]));
    const result = (await db.rows<{ r: Json }>('select app_private.housekeeping() r'))[0].r;
    expect(result).toMatchObject({ waitlist: 1, notificationOutbox: 1 });
    expect(await entries(session.id)).toEqual([]);
  });
});

describe('payment_confirmed', () => {
  test('queued once when an admin confirms a payment; not for rejected ones', async () => {
    await drain();
    const student = await db.actor(); const other = await db.actor();
    const pack = await plan('Pacote de 5 aulas');
    const pending = await billing(student, 'me.checkout', null, { planId: pack.id });
    expect(await byPayment(pending.id as string)).toEqual([]);
    const confirmed = await billing(admin, 'admin.payments.confirm', pending.id as string, {}, pending.version as number);
    expect(await byPayment(pending.id as string)).toEqual([expect.objectContaining({ kind: 'payment_confirmed', student_id: student.studentId, user_id: student.userId, session_id: null, reservation_id: null })]);
    // Touching the paid row again does not queue another notice.
    await db.dba(c => c.query('update app_private.plan_payments set status=status, version=version+1 where id=$1', [pending.id]));
    expect(await byPayment(pending.id as string)).toHaveLength(1);
    const [item] = (await claim()).filter(i => i.kind === 'payment_confirmed' && (i.payment as Json).id === pending.id);
    expect(item).toMatchObject({ session: null, recipient: { email: `test-${student.userId}@example.invalid` },
      payment: { planName: 'Pacote de 5 aulas', kind: 'credits', classCredits: 5, creditsLeft: 5, expiresAt: confirmed.expiresAt } });
    // No method column on this branch; 202612110001 (applied first in production) defaults it to 'pix'.
    expect([null, 'pix']).toContain((item.payment as Json).method);
    await ack([{ id: item.id, email: 'sent', push: 'skipped' }]);
    const rejected = await billing(other, 'me.checkout', null, { planId: pack.id });
    await billing(admin, 'admin.payments.reject', rejected.id as string, {}, rejected.version as number);
    expect(await byPayment(rejected.id as string)).toEqual([]);
  });

  test('queued for a payment inserted already paid; a payment no longer paid is not announced', async () => {
    await drain();
    const student = await db.actor();
    const id = await paid(student, 'Mensal ilimitado', 0, 30);
    expect((await byPayment(id)).map(r => r.kind)).toEqual(['payment_confirmed']);
    // E.g. undone (A1 'voided') before the dispatcher ran: closed as stale.
    await db.dba(c => c.query("update app_private.plan_payments set status='cancelled', starts_at=null, expires_at=null where id=$1", [id]));
    expect((await claim()).filter(i => i.kind === 'payment_confirmed')).toEqual([]);
    expect((await byPayment(id))[0]).toMatchObject({ last_error: 'stale', done_at: expect.any(Date) });
  });
});

describe('plan_expiring', () => {
  test('once per payment, only within 3 days and only without a later valid plan', async () => {
    await drain();
    const soon = await db.actor(); const later = await db.actor(); const renewed = await db.actor(); const short = await db.actor();
    const soonId = await paid(soon, 'Pacote de 5 aulas', -28, 2);
    const laterId = await paid(later, 'Pacote de 5 aulas', -25, 5);
    const renewedOld = await paid(renewed, 'Mensal ilimitado', -28, 2);
    const renewedNew = await paid(renewed, 'Mensal ilimitado', 2, 32);
    const shortId = await paid(short, 'Mensal ilimitado', -1, 2, 3);
    // (sem drain aqui: em horario diurno o claim ja enfileiraria o aviso e o teste dependeria da hora)
    expect(await enqueueExpiring()).toBeGreaterThanOrEqual(1);
    await enqueueExpiring(); // idempotent
    expect((await byPayment(soonId)).filter(r => r.kind === 'plan_expiring')).toHaveLength(1);
    for (const id of [laterId, renewedOld, renewedNew, shortId]) expect((await byPayment(id)).filter(r => r.kind === 'plan_expiring')).toEqual([]);
    const [item] = (await claim()).filter(i => i.kind === 'plan_expiring' && (i.payment as Json).id === soonId);
    expect(item).toMatchObject({ session: null, recipient: { email: `test-${soon.userId}@example.invalid`, emailOptOut: false },
      payment: { planName: 'Pacote de 5 aulas', kind: 'credits', creditsLeft: 5 } });
    await ack([{ id: item.id, email: 'sent', push: 'skipped' }]);
    await enqueueExpiring();
    expect((await byPayment(soonId)).filter(r => r.kind === 'plan_expiring')).toHaveLength(1); // still once
  });

  test('email_reminders=false drops the e-mail (push stays); a renewal before sending makes it stale', async () => {
    await drain();
    const student = await db.actor(); const renewing = await db.actor();
    await me(student, 'update', { emailReminders: false });
    const id = await paid(student, 'Mensal ilimitado', -29, 1);
    const renewingId = await paid(renewing, 'Mensal ilimitado', -29, 1);
    await enqueueExpiring(); // sem drain antes: independe da hora do dia
    await paid(renewing, 'Mensal ilimitado', 1, 31); // renewed before the notice went out
    const items = (await claim()).filter(i => i.kind === 'plan_expiring');
    expect(items.map(i => (i.payment as Json).id)).toEqual([id]);
    expect(items[0].recipient).toMatchObject({ email: null, emailOptOut: true });
    await ack([{ id: items[0].id, email: 'skipped', push: 'skipped', error: 'email:opt-out' }]);
    expect((await byPayment(renewingId)).find(r => r.kind === 'plan_expiring')).toMatchObject({ last_error: 'stale', done_at: expect.any(Date) });
  });
});

describe('dispatcher compatibility', () => {
  test('a dispatcher deployed before this migration (no kinds) only gets the original kinds; kinds is validated', async () => {
    await drain();
    const student = await db.actor(); const holder = await db.actor();
    const id = await paid(student, 'Pacote de 5 aulas', 0, 30); // payment_confirmed
    const session = await createClass(2 * day, 1); const rid = await reserve(holder, session);
    await db.command(admin, 'admin.sessions.archive', {}, session.id, null, session.version); // session_cancelled
    const old = (await dispatch('claim', { limit: 50 })).items as Item[];
    expect(old.map(i => i.kind)).toEqual(['session_cancelled']);
    expect(old[0]).toMatchObject({ session: { id: session.id }, payment: null });
    await ack(old.map(i => ({ id: i.id, email: 'sent', push: 'skipped' })));
    expect((await db.rows<Json>('select * from app_private.notification_outbox where reservation_id=$1', [rid]))[0]).toMatchObject({ email_state: 'sent' });
    const fresh = await claim();
    expect(fresh.map(i => i.kind)).toEqual(['payment_confirmed']);
    expect((fresh[0].payment as Json).id).toBe(id);
    await ack(fresh.map(i => ({ id: i.id, email: 'sent', push: 'skipped' })));
    for (const bad of [{ limit: 5, kinds: [] }, { limit: 5, kinds: ['surprise'] }, { limit: 5, kinds: 'class_message' }, { limit: 5, kinds: [1] }]) {
      await expect(dispatch('claim', bad)).rejects.toMatchObject({ code: 'PT422' });
    }
  });
});

test('re-applying the migration keeps pending notices, waitlists and grants', async () => {
  await drain();
  const student = await db.actor(); const holder = await db.actor(); const waiting = await db.actor();
  const paymentId = await paid(student, 'Pacote de 10 aulas', 0, 45);
  const session = await createClass(2 * day, 1); await reserve(holder, session); await waitlist(waiting, 'join', session.id);
  const before = await db.rows<Json>('select id, kind, email_state from app_private.notification_outbox where done_at is null order by id');
  expect(before.length).toBeGreaterThan(0);
  await db.dba(async c => c.query(await readFile(resolve('supabase/migrations/202612110002_waitlist_more_notifications.sql'), 'utf8')));
  expect(await db.rows<Json>('select id, kind, email_state from app_private.notification_outbox where done_at is null order by id')).toEqual(before);
  expect((await sessionOf(waiting, session.id)).waitlist).toEqual({ joined: true, position: 1, size: 1 });
  expect((await claim()).some(i => i.kind === 'payment_confirmed' && (i.payment as Json).id === paymentId)).toBe(true);
  await expect(db.as(null, c => c.query("select public.studio_waitlist('admin.list',gen_random_uuid(),null)"), 'anon')).rejects.toMatchObject({ code: '42501' });
  await expect(db.as(null, c => c.query("select public.studio_class_message(gen_random_uuid(),'{}'::jsonb,'k',null)"), 'service_role')).rejects.toMatchObject({ code: '42501' });
  await drain();
});

describe('class_message', () => {
  test('one notice per confirmed reservation, idempotent by key, 5 per class per day, admins only', async () => {
    await drain();
    const a = await db.actor(); const b = await db.actor(); const gone = await db.actor();
    const session = await createClass(2 * day, 3);
    await reserve(a, session); await reserve(b, session);
    await db.command(gone, 'cancel', {}, await reserve(gone, session), key());
    await expect(message(a, session.id, { text: 'Olá turma!' })).rejects.toMatchObject({ code: 'PT403', message: 'FORBIDDEN' });
    await expect(message(admin, session.id, { text: 'Olá turma!' }, key(), null)).rejects.toMatchObject({ code: 'PT422', message: 'EXPECTED_ACTOR_REQUIRED' });
    await expect(message(admin, session.id, { text: 'oi' })).rejects.toMatchObject({ code: 'PT422' });
    await expect(message(admin, session.id, { text: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'PT422' });
    await expect(message(admin, session.id, { text: 'Olá turma!', extra: 1 })).rejects.toMatchObject({ code: 'PT422' });
    await expect(message(admin, session.id, { text: 'Olá turma!' }, 'bad')).rejects.toMatchObject({ code: 'PT422', message: 'IDEMPOTENCY_KEY_REQUIRED' });
    const k = key();
    expect(await message(admin, session.id, { text: '  Tragam garrafinha de água.\nAté sábado!  ' }, k)).toEqual({ queued: 2 });
    expect(await message(admin, session.id, { text: '  Tragam garrafinha de água.\nAté sábado!  ' }, k)).toEqual({ queued: 2 }); // replay
    await expect(message(admin, session.id, { text: 'Outro texto qualquer' }, k)).rejects.toMatchObject({ code: 'PT409', message: 'IDEMPOTENCY_CONFLICT' });
    const rows = await db.rows<Json>("select * from app_private.notification_outbox where kind='class_message' and session_id=$1", [session.id]);
    expect(rows.map(r => r.student_id).sort()).toEqual([a.studentId, b.studentId].sort());
    const items = (await claim()).filter(i => i.kind === 'class_message');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ session: { id: session.id }, message: { text: 'Tragam garrafinha de água.\nAté sábado!' }, payment: null });
    await ack(items.map(i => ({ id: i.id, email: 'sent', push: 'sent' })));
    for (let i = 2; i <= 5; i++) expect(await message(admin, session.id, { text: `Recado número ${i}` })).toEqual({ queued: 2 });
    await expect(message(admin, session.id, { text: 'Recado número 6' })).rejects.toMatchObject({ code: 'PT409', message: 'MESSAGE_LIMIT' });
    expect((await db.rows<{ n: number }>('select count(*)::int n from app_private.class_messages where session_id=$1', [session.id]))[0].n).toBe(5);
    // Another class has its own limit; a cancelled class takes none.
    const other = await createClass(2 * day, 1);
    expect(await message(admin, other.id, { text: 'Ninguém reservou ainda' })).toEqual({ queued: 0 });
    await db.command(admin, 'admin.sessions.archive', {}, other.id, null, other.version);
    await expect(message(admin, other.id, { text: 'Aula cancelada' })).rejects.toMatchObject({ code: 'PT409', message: 'SESSION_NOT_BOOKABLE' });
    await expect(message(admin, randomUUID(), { text: 'Aula inexistente' })).rejects.toMatchObject({ code: 'PT404' });
    await drain();
  });

  test('messages to a class cancelled before sending are closed as stale', async () => {
    await drain();
    const student = await db.actor(); const session = await createClass(2 * day, 1);
    await reserve(student, session);
    expect(await message(admin, session.id, { text: 'Até amanhã, turma!' })).toEqual({ queued: 1 });
    await db.command(admin, 'admin.sessions.archive', {}, session.id, null, session.version);
    const items = await claim();
    expect(items.filter(i => i.kind === 'class_message')).toEqual([]);
    expect(items.filter(i => i.kind === 'session_cancelled')).toHaveLength(1); // the old kind still works
    await ack(items.map(i => ({ id: i.id, email: 'sent', push: 'skipped' })));
  });
});
