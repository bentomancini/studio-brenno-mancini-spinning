import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612100002: outbox, reminders, push devices and dispatcher RPCs.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID();
const minute = 60000; const day = 86400000;
const policies = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'restricted', minNoticeMinutes: 60 }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
type Item = Json & { id: string; kind: string; recipient: Json; session: Json; push: Json[]; charge: string | null; bikeLabel: string | null };

const dispatch = (action: string, body: unknown = {}) => db.as(null, async c => (await c.query('select public.studio_notifications_dispatch($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json, 'service_role');
const claim = async (limit = 50) => (await dispatch('claim', { limit })).items as Item[];
const ack = (items: unknown[]) => dispatch('ack', { items });
const me = (actor: Actor, action: string, body: unknown = {}, expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_notifications_me($1,$2::jsonb,$3) r', [action, JSON.stringify(body), expected])).rows[0].r as Json);
async function drain() { // Settle everything pending so each test observes only its own rows.
  for (;;) { const items = await claim(); if (!items.length) return; await ack(items.map(i => ({ id: i.id, email: 'skipped', push: 'skipped' }))); }
}
async function createClass(startsInMs: number, capacity = 1, bikeMode: 'none' | 'required' = 'none') {
  const bikes = await Promise.all(Array.from({ length: capacity }, async () => (await db.command(admin, 'admin.bikes.create', { label: `N-${key()}`.slice(0, 40) })) as Json));
  const startsAt = new Date(Date.now() + startsInMs).toISOString();
  const session = await db.command(admin, 'admin.sessions.create', { title: 'TEST <Spin> & "Power"', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + 3600000).toISOString(),
    timezone: 'America/Sao_Paulo', capacity, bikeMode, bikeIds: bikes.map(b => b.id), status: 'published' });
  return { ...session, bikes } as Json & { bikes: Json[] };
}
const reserve = async (actor: Actor, session: Json, bikeId?: string) => {
  const result = await db.command(actor, 'reserve', { sessionId: session.id, ...(bikeId ? { bikeId } : {}) }, null, key());
  expect(result.outcome).toBe('applied');
  return (result.reference as { reservationId: string }).reservationId;
};
const age = (reservationId: string, interval = '1 day') => db.dba(c => c.query(`update app_private.reservations set created_at=now()-$2::interval where id=$1`, [reservationId, interval]));
const outbox = (reservationId: string) => db.rows<Json>('select * from app_private.notification_outbox where reservation_id=$1 order by kind', [reservationId]);
const p256dh = Buffer.alloc(65, 4).toString('base64url'); const authKey = Buffer.alloc(16, 7).toString('base64url');
const device = (n: string | number) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/test-${n}-${key()}`, keys: { p256dh, auth: authKey } });

function billing(actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null) {
  return db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) result', [action, id, JSON.stringify(body), version, actor.userId])).rows[0].result as Json);
}
async function buy(student: Actor, planName: string) {
  const plan = ((await billing(admin, 'admin.read')).plans as Json[]).find(p => p.name === planName)!;
  const pending = await billing(student, 'me.checkout', null, { planId: plan.id });
  await billing(admin, 'admin.payments.confirm', pending.id as string, {}, pending.version as number);
}

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST notify instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies }, null, null, settings.version as number);
  const current = (await billing(admin, 'admin.read')).billing as Json;
  await billing(admin, 'admin.billing.update', null, { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo', requirePlan: false }, current.version as number);
});
afterAll(async () => { await db.stop(); });

describe('cancellation notices', () => {
  test('cancelling a class queues one notice per confirmed reservation, in the same transaction, with the charge used', async () => {
    await drain();
    const credit = await db.actor(); const period = await db.actor(); const none = await db.actor(); const left = await db.actor();
    await buy(credit, 'Pacote 5 aulas'); await buy(period, 'Mensal ilimitado');
    await drain(); // payment_confirmed notices (202612110002) are not the subject here
    const session = await createClass(2 * day, 4);
    const ids = { credit: await reserve(credit, session), period: await reserve(period, session), none: await reserve(none, session), left: await reserve(left, session) };
    expect((await billing(credit, 'me.read')).membership).toMatchObject({ credits: 4 });
    expect((await db.command(left, 'cancel', {}, ids.left, key())).outcome).toBe('applied'); // student's own cancel: no notice
    expect(await outbox(ids.left)).toEqual([]);
    const cancelled = await db.command(admin, 'admin.sessions.archive', {}, session.id as string, null, session.version as number);
    expect(cancelled.sessionStatus).toBe('cancelled');
    for (const [who, charge] of [['credit', 'credit'], ['period', 'period'], ['none', 'none']] as const) {
      expect(await outbox(ids[who])).toEqual([expect.objectContaining({ kind: 'session_cancelled', payload: { charge }, email_state: 'pending', push_state: 'pending', attempts: 0, done_at: null })]);
    }
    expect(await outbox(ids.left)).toEqual([]);
    // The credit really is back (the reservation no longer counts).
    expect((await billing(credit, 'me.read')).membership).toMatchObject({ credits: 5 });

    const items = await claim();
    expect(items).toHaveLength(3);
    const creditItem = items.find(i => i.charge === 'credit')!;
    expect(creditItem).toMatchObject({ kind: 'session_cancelled', emailPending: true, pushPending: true, push: [],
      recipient: { email: `test-${credit.userId}@example.invalid`, emailOptOut: false }, session: { id: session.id, title: 'TEST <Spin> & "Power"', timezone: 'America/Sao_Paulo' } });
    await ack(items.map(i => ({ id: i.id, email: 'sent', push: 'skipped', error: 'push:no-device' })));
    expect(await claim()).toEqual([]);
    expect(await outbox(ids.credit)).toEqual([expect.objectContaining({ email_state: 'sent', push_state: 'skipped', email_sent_at: expect.any(Date), done_at: expect.any(Date), last_error: 'push:no-device' })]);
  });

  test('cancelling through a session update (status=cancelled) also notifies; a rollback leaves nothing queued', async () => {
    await drain();
    const student = await db.actor(); const session = await createClass(2 * day);
    const rid = await reserve(student, session);
    await db.dba(async c => {
      await c.query('begin isolation level read committed');
      try {
        await c.query('set local role authenticated');
        await c.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: admin.userId, session_id: admin.sessionId, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 900 })]);
        await c.query('select public.studio_command($1,$2,$3::jsonb,null,$4,$5)', ['admin.sessions.update', session.id, JSON.stringify({ status: 'cancelled' }), session.version, admin.userId]);
        await c.query('reset role');
        expect((await c.query('select count(*)::int n from app_private.notification_outbox where reservation_id=$1', [rid])).rows[0].n).toBe(1);
      } finally { await c.query('rollback'); }
    });
    expect(await outbox(rid)).toEqual([]);
    await db.command(admin, 'admin.sessions.update', { status: 'cancelled' }, session.id as string, null, session.version as number);
    expect(await outbox(rid)).toEqual([expect.objectContaining({ kind: 'session_cancelled' })]);
  });

  test('students without an account get e-mail at their contact address only', async () => {
    await drain();
    const offline = await db.command(admin, 'admin.students.create', { fullName: 'TEST Offline', contactEmail: 'offline@example.invalid' });
    const session = await createClass(2 * day);
    const rid = ((await db.command(admin, 'admin.reserve', { sessionId: session.id, studentId: offline.id }, null, key())).reference as { reservationId: string }).reservationId;
    await db.command(admin, 'admin.sessions.archive', {}, session.id as string, null, session.version as number);
    const [item] = await claim();
    expect(item).toMatchObject({ recipient: { name: 'TEST Offline', email: 'offline@example.invalid' }, push: [] });
    expect((await outbox(rid))[0]).toMatchObject({ user_id: null });
    await ack([{ id: item.id, email: 'sent', push: 'skipped' }]);
  });
});

describe('reminders', () => {
  test('queued once, only inside the 2-hour window and only for reservations made 2h15 before', async () => {
    await drain();
    const student = await db.actor();
    const due = await createClass(90 * minute, 1, 'required'); const later = await createClass(3 * 3600000); const recent = await createClass(80 * minute);
    const dueId = await reserve(student, due, due.bikes[0].id as string); const laterId = await reserve(student, later); const recentId = await reserve(student, recent);
    await age(dueId); await age(laterId); await age(recentId, '30 minutes'); // booked 1h50 before the start: under 2h15, no reminder
    const items = await claim();
    expect(items.map(i => i.kind)).toEqual(['class_reminder']);
    const [item] = items;
    expect(item).toMatchObject({ bikeLabel: due.bikes[0].label, recipient: { email: `test-${student.userId}@example.invalid` }, session: { id: due.id } });
    expect(Date.parse(item.session.cancelUntil as string)).toBe(Date.parse(due.startsAt as string) - 60 * minute);
    await ack([{ id: item.id, email: 'sent', push: 'skipped' }]);
    expect(await claim()).toEqual([]); // no duplicate
    expect((await outbox(dueId)).map(r => r.kind)).toEqual(['class_reminder']);
    expect(await outbox(laterId)).toEqual([]); expect(await outbox(recentId)).toEqual([]);
  });

  test('reminders of cancelled reservations are closed without sending', async () => {
    await drain();
    const student = await db.actor(); const session = await createClass(100 * minute);
    const rid = await reserve(student, session); await age(rid);
    const [item] = await claim(); expect(item.kind).toBe('class_reminder');
    await ack([{ id: item.id, email: 'failed', push: 'failed', error: 'email:network' }]); // retry later
    await db.dba(c => c.query("update app_private.reservations set status='cancelled',cancelled_at=now() where id=$1", [rid]));
    expect(await claim()).toEqual([]);
    expect((await outbox(rid))[0]).toMatchObject({ last_error: 'stale', email_state: 'skipped', done_at: expect.any(Date) });
  });

  test('email_reminders=false keeps push but drops reminder e-mails, never cancellation notices', async () => {
    await drain();
    const student = await db.actor();
    expect(await me(student, 'read')).toEqual({ emailReminders: true, pushSubscriptions: 0 });
    expect(await me(student, 'update', { emailReminders: false })).toEqual({ emailReminders: false, pushSubscriptions: 0 });
    await me(student, 'push.subscribe', device('optout'));
    const soon = await createClass(100 * minute, 2); const rid = await reserve(student, soon); await age(rid);
    const [reminder] = await claim();
    expect(reminder).toMatchObject({ kind: 'class_reminder', emailPending: true, recipient: { email: null, emailOptOut: true } });
    expect(reminder.push).toHaveLength(1);
    await ack([{ id: reminder.id, email: 'skipped', push: 'sent', error: 'email:opt-out' }]);
    await db.command(admin, 'admin.sessions.archive', {}, soon.id as string, null, soon.version as number);
    const [notice] = await claim();
    expect(notice).toMatchObject({ kind: 'session_cancelled', recipient: { email: `test-${student.userId}@example.invalid`, emailOptOut: false } });
    await ack([{ id: notice.id, email: 'sent', push: 'sent' }]);
  });
});

describe('dispatcher protocol', () => {
  async function pendingNotices(count: number) {
    const session = await createClass(3 * day, count); const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push(await reserve(await db.actor(), session));
    await db.command(admin, 'admin.sessions.archive', {}, session.id as string, null, session.version as number);
    return ids;
  }

  test('concurrent claims get disjoint items; a leased item is not claimed again until acked', async () => {
    await drain(); await pendingNotices(6);
    const [a, b] = await Promise.all([claim(3), claim(3)]);
    const ids = [...a, ...b].map(i => i.id);
    expect(ids).toHaveLength(6); expect(new Set(ids).size).toBe(6);
    expect(await claim()).toEqual([]); // all leased
    await ack(a.map(i => ({ id: i.id, email: 'failed', push: 'skipped' }))); // released for retry
    const retry = await claim();
    expect(retry.map(i => i.id).sort()).toEqual(a.map(i => i.id).sort());
    expect(retry.every(i => i.attempt === 2 && i.emailPending && !i.pushPending)).toBe(true);
    await ack([...retry, ...b].map(i => ({ id: i.id, email: 'sent', push: 'skipped' })));
  });

  test('items are given up after 5 attempts or 24 hours', async () => {
    await drain(); const [tired, old] = await pendingNotices(2);
    await db.dba(c => c.query("update app_private.notification_outbox set attempts=5 where reservation_id=$1", [tired]));
    await db.dba(c => c.query("update app_private.notification_outbox set created_at=now()-interval '25 hours' where reservation_id=$1", [old]));
    expect(await claim()).toEqual([]);
    for (const rid of [tired, old]) expect((await outbox(rid))[0]).toMatchObject({ email_state: 'failed', push_state: 'failed', done_at: expect.any(Date) });
  });

  test('ack validates its input', async () => {
    await expect(ack([{ id: randomUUID(), email: 'delivered' }])).rejects.toMatchObject({ code: 'PT422' });
    await expect(ack([{ id: randomUUID(), surprise: true }])).rejects.toMatchObject({ code: 'PT422' });
    await expect(dispatch('claim', { limit: 51 })).rejects.toMatchObject({ code: 'PT422' });
    await expect(dispatch('drop')).rejects.toMatchObject({ code: 'PT422' });
    expect(await ack([{ id: randomUUID(), email: 'sent' }])).toEqual({ acked: 0 });
  });

  test('only service_role runs the dispatcher; only authenticated users manage their notifications', async () => {
    const student = await db.actor();
    for (const role of ['anon', 'authenticated'] as const) {
      await expect(db.as(role === 'anon' ? null : admin, c => c.query("select public.studio_notifications_dispatch('claim','{}')"), role)).rejects.toMatchObject({ code: '42501' });
    }
    await expect(db.as(null, c => c.query("select public.studio_notifications_me('read')"), 'anon')).rejects.toMatchObject({ code: '42501' });
    await expect(db.as(null, c => c.query("select public.studio_notifications_me('read')"), 'service_role')).rejects.toMatchObject({ code: '42501' });
    await expect(me(student, 'update', { emailReminders: false }, null)).rejects.toMatchObject({ code: 'PT422', message: 'EXPECTED_ACTOR_REQUIRED' });
    await expect(me(student, 'update', { emailReminders: 'no' })).rejects.toMatchObject({ code: 'PT422' });
  });
});

describe('push devices', () => {
  test('subscribe validates hosts and keys, caps at 10 per user and isolates users', async () => {
    const a = await db.actor(); const b = await db.actor();
    for (const bad of [{ ...device(0), endpoint: 'https://evil.example.com/push/abcdefghijk' }, { ...device(0), endpoint: 'http://fcm.googleapis.com/fcm/send/x-abcdefgh' },
      { ...device(0), endpoint: 'https://fcm.googleapis.com.evil.example/x-abcdefghij' }, { ...device(0), keys: { p256dh: 'short', auth: authKey } }, { endpoint: device(0).endpoint }]) {
      await expect(me(a, 'push.subscribe', bad)).rejects.toMatchObject({ code: expect.stringMatching(/^(PT422|23514)$/) });
    }
    const first = device('first');
    expect(await me(a, 'push.subscribe', first)).toMatchObject({ pushSubscriptions: 1 });
    expect(await me(a, 'push.subscribe', first)).toMatchObject({ pushSubscriptions: 1 }); // idempotent
    await db.dba(c => c.query("update app_private.push_subscriptions set created_at=now()-interval '1 day' where endpoint=$1", [first.endpoint]));
    for (let i = 0; i < 10; i++) await me(a, 'push.subscribe', { ...device(i), endpoint: `https://updates.push.services.mozilla.com/wpush/v2/test-${i}-${key()}` });
    expect(await me(a, 'read')).toMatchObject({ pushSubscriptions: 10 });
    expect(await db.rows('select 1 from app_private.push_subscriptions where endpoint=$1', [first.endpoint])).toEqual([]); // oldest evicted
    const shared = device('shared'); await me(a, 'push.subscribe', shared);
    expect(await me(b, 'push.unsubscribe', { endpoint: shared.endpoint })).toMatchObject({ pushSubscriptions: 0 }); // not B's: no effect
    expect((await db.rows<{ user_id: string }>('select user_id from app_private.push_subscriptions where endpoint=$1', [shared.endpoint]))[0].user_id).toBe(a.userId);
    expect(await me(b, 'push.subscribe', shared)).toMatchObject({ pushSubscriptions: 1 }); // same browser, new signed-in user
    expect((await db.rows<{ user_id: string }>('select user_id from app_private.push_subscriptions where endpoint=$1', [shared.endpoint]))[0].user_id).toBe(b.userId);
    expect(await me(b, 'push.unsubscribe', { endpoint: shared.endpoint })).toMatchObject({ pushSubscriptions: 0 });
  });

  test('claim lists the user devices; ack forgets gone endpoints and records successes', async () => {
    await drain();
    const student = await db.actor(); const ok = device('ok'); const gone = device('gone');
    await me(student, 'push.subscribe', ok); await me(student, 'push.subscribe', gone);
    const session = await createClass(2 * day); await reserve(student, session);
    await db.command(admin, 'admin.sessions.archive', {}, session.id as string, null, session.version as number);
    const [item] = await claim();
    expect(item.push.map(d => d.endpoint).sort()).toEqual([ok.endpoint, gone.endpoint].sort());
    expect(item.push[0]).toMatchObject({ p256dh, auth: authKey });
    await ack([{ id: item.id, email: 'sent', push: 'sent', okEndpoints: [ok.endpoint], goneEndpoints: [gone.endpoint] }]);
    expect(await me(student, 'read')).toMatchObject({ pushSubscriptions: 1 });
    expect((await db.rows<{ last_success_at: Date | null }>('select last_success_at from app_private.push_subscriptions where endpoint=$1', [ok.endpoint]))[0].last_success_at).toBeInstanceOf(Date);
  });
});

test('housekeeping removes notifications older than 30 days', async () => {
  await drain();
  const session = await createClass(2 * day); const rid = await reserve(await db.actor(), session);
  await db.command(admin, 'admin.sessions.archive', {}, session.id as string, null, session.version as number);
  await drain();
  await db.dba(c => c.query("update app_private.notification_outbox set created_at=now()-interval '31 days' where reservation_id=$1", [rid]));
  const result = (await db.rows<{ r: Json }>('select app_private.housekeeping() r'))[0].r;
  expect(result).toMatchObject({ notificationOutbox: 1 });
  expect(await outbox(rid)).toEqual([]);
});
