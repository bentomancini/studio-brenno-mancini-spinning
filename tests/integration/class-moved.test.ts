import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612300002: who has a reservation is told when the Studio changes the time of the class.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID(); const minute = 60000; const day = 86400000;
const file = 'supabase/migrations/202612300002_class_moved_notice.sql';
const KINDS = ['session_cancelled', 'class_reminder', 'payment_confirmed', 'plan_expiring', 'waitlist_spot', 'class_message', 'classes_received', 'session_moved'];
type Item = Json & { id: string; kind: string; movedFrom: string | null; recipient: Json; session: Json };

const dispatch = (action: string, body: unknown) => db.as(null, async c => (await c.query('select public.studio_notifications_dispatch($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json, 'service_role');
const claim = async (kinds: string[] | undefined = KINDS) => (await dispatch('claim', { limit: 50, ...(kinds.length ? { kinds } : {}) })).items as Item[];
const settle = (items: Item[], state = 'sent') => dispatch('ack', { items: items.map(item => ({ id: item.id, email: state, push: 'skipped' })) });
const moved = (sessionId: unknown) => db.rows<Json>("select * from app_private.notification_outbox where session_id=$1 and kind='session_moved' order by created_at", [sessionId as string]);
const at = (ms: number) => new Date(Math.floor((Date.now() + ms) / minute) * minute).toISOString();
async function createClass(startsAt: string, capacity = 3, status = 'published') {
  const bikes = await Promise.all(Array.from({ length: capacity }, async () => await db.command(admin, 'admin.bikes.create', { label: `M-${key()}`.slice(0, 40) })));
  return db.command(admin, 'admin.sessions.create', { title: 'TEST aula que muda', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + 45 * minute).toISOString(),
    timezone: 'America/Sao_Paulo', capacity, bikeMode: 'none', bikeIds: bikes.map(bike => bike.id), status });
}
async function change(id: unknown, body: Json) {
  const now = await db.read(admin, 'admin.sessions', id as string);
  return db.command(admin, 'admin.sessions.update', body, id as string, null, now.version as number);
}
const move = (id: unknown, startsAt: string) => change(id, { startsAt, endsAt: new Date(Date.parse(startsAt) + 45 * minute).toISOString() });
async function reserve(actor: Actor, session: Json) {
  const result = await db.command(actor, 'reserve', { sessionId: session.id }, null, key()); expect(result.outcome).toBe('applied');
  return (result.reference as { reservationId: string }).reservationId;
}

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST professor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies: { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'restricted', minNoticeMinutes: 60 }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } } }, null, null, settings.version as number);
  const billing = (action: string, body: unknown = {}, version: number | null = null) => db.as(admin, async c => (await c.query('select public.studio_billing($1,null,$2::jsonb,$3,$4) r', [action, JSON.stringify(body), version, admin.userId])).rows[0].r as Json);
  const current = (await billing('admin.read')).billing as Json;
  await billing('admin.billing.update', { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo', requirePlan: false }, current.version as number);
});
beforeEach(async () => { for (;;) { const items = await claim(); if (!items.length) return; await settle(items, 'skipped'); } });
afterAll(async () => { await db.stop(); });

test('each confirmed reservation gets one notice with the old and the new time; other edits say nothing', async () => {
  const ana = await db.actor(); const bia = await db.actor(); const left = await db.actor();
  const before = at(2 * day); const after = at(2 * day + 60 * minute); const session = await createClass(before);
  const ids = [await reserve(ana, session), await reserve(bia, session)]; const gone = await reserve(left, session);
  expect((await db.command(left, 'cancel', {}, gone, key())).outcome).toBe('applied');
  await change(session.id, { title: 'TEST aula que mudou' }); expect(await moved(session.id)).toEqual([]);

  await move(session.id, after);
  expect((await moved(session.id)).map(row => row.reservation_id).sort()).toEqual([...ids].sort());
  const items = await claim(); expect(items.map(item => item.kind)).toEqual(['session_moved', 'session_moved']);
  expect(items.map(item => item.recipient.email).sort()).toEqual([ana, bia].map(actor => `test-${actor.userId}@example.invalid`).sort());
  for (const item of items) {
    expect(item.recipient.emailOptOut).toBe(false); expect(item.session).toMatchObject({ id: session.id, title: 'TEST aula que mudou' });
    expect(Date.parse(item.movedFrom!)).toBe(Date.parse(before)); expect(Date.parse(item.session.startsAt as string)).toBe(Date.parse(after));
    expect(Date.parse(item.session.cancelUntil as string)).toBe(Date.parse(after) - 60 * minute); // the deadline follows the new time
  }
  await settle(items);
  // The same time again, or only the end: nobody is told twice.
  await move(session.id, after); await change(session.id, { endsAt: new Date(Date.parse(after) + 60 * minute).toISOString() }); expect(await claim()).toEqual([]);

  // A later change is another notice, with its own identifier (the e-mail provider refuses a repeated one).
  const last = at(3 * day); await move(session.id, last); const again = await claim(); expect(again).toHaveLength(2);
  for (const item of again) { expect(Date.parse(item.movedFrom!)).toBe(Date.parse(after)); expect(items.map(old => old.id)).not.toContain(item.id); }
  await settle(again); expect(await claim()).toEqual([]);
  // The reservations were not touched.
  expect(await db.rows('select id from app_private.reservations where session_id=$1 and status=$2', [session.id as string, 'confirmed'])).toHaveLength(2);
});

test('changes made before the notice leaves become one, from the time the student knows; back to it, none', async () => {
  const ana = await db.actor(); const bia = await db.actor(); const before = at(2 * day); const session = await createClass(before); await reserve(ana, session);
  await move(session.id, at(2 * day + 60 * minute)); const late = await reserve(bia, session); // Bia booked at the second time
  const last = at(2 * day + 120 * minute); await move(session.id, last);
  const rows = await moved(session.id); expect(rows).toHaveLength(2);
  const from = Object.fromEntries((await claim()).map(item => [item.recipient.email, Date.parse(item.movedFrom!)]));
  expect(from[`test-${ana.userId}@example.invalid`]).toBe(Date.parse(before));
  expect(from[`test-${bia.userId}@example.invalid`]).toBe(Date.parse(rows.find(row => row.reservation_id === late)!.payload ? (rows.find(row => row.reservation_id === late)!.payload as { from: string }).from : ''));
  expect(from[`test-${bia.userId}@example.invalid`]).toBe(Date.parse(last) - 60 * minute);

  const other = await createClass(before); await reserve(ana, other);
  await move(other.id, last); await move(other.id, before); expect(await moved(other.id)).toEqual([]);
  // Already told about the change: coming back is news again.
  await move(other.id, last); await settle((await claim()).filter(item => item.session.id === other.id)); await move(other.id, before);
  const back = (await claim()).filter(item => item.session.id === other.id); expect(back).toHaveLength(1); expect(Date.parse(back[0].movedFrom!)).toBe(Date.parse(last));
});

test('drafts and classes that are over say nothing; what was cancelled in the meantime is not sent', async () => {
  const draft = await createClass(at(2 * day), 1, 'draft'); await move(draft.id, at(3 * day)); expect(await moved(draft.id)).toEqual([]);
  const ana = await db.actor(); const past = await createClass(at(2 * day)); await reserve(ana, past);
  await db.dba(c => c.query("update app_private.class_sessions set starts_at=now()-interval '10 minutes', ends_at=now()+interval '35 minutes' where id=$1", [past.id])); expect(await moved(past.id)).toEqual([]);

  // The student gives up before the notice leaves.
  const one = await createClass(at(2 * day)); const mine = await reserve(ana, one); await move(one.id, at(2 * day + 60 * minute));
  expect((await db.command(ana, 'cancel', {}, mine, key())).outcome).toBe('applied'); expect(await claim()).toEqual([]);
  expect((await moved(one.id))[0]).toMatchObject({ last_error: 'stale', email_state: 'skipped' });
  // The Studio cancels the class right after changing it: only the cancellation leaves.
  const two = await createClass(at(2 * day)); await reserve(ana, two); await move(two.id, at(2 * day + 60 * minute)); await change(two.id, { status: 'cancelled' });
  expect((await claim()).map(item => item.kind)).toEqual(['session_cancelled']);
});

test('the reminder follows the new time and does not repeat what was just told', async () => {
  const ana = await db.actor(); const session = await createClass(at(2 * day)); const mine = await reserve(ana, session);
  await db.dba(c => c.query("update app_private.reservations set created_at=now()-interval '1 day' where id=$1", [mine]));
  await move(session.id, at(100 * minute)); // brought forward to today, inside the reminder's 2 hours
  const items = await claim(); expect(items.map(item => item.kind)).toEqual(['session_moved']); await settle(items); expect(await claim()).toEqual([]);
  // Told well before: the reminder leaves as always.
  await db.dba(c => c.query("update app_private.notification_outbox set created_at=now()-interval '5 hours' where reservation_id=$1", [mine]));
  expect((await claim()).map(item => item.kind)).toEqual(['class_reminder']);
});

test('students without an account get the e-mail; the version before this one never receives a kind it cannot write', async () => {
  const offline = await db.command(admin, 'admin.students.create', { fullName: 'TEST Sem Conta', contactEmail: 'sem-conta@example.invalid' });
  const session = await createClass(at(2 * day)); expect((await db.command(admin, 'admin.reserve', { sessionId: session.id, studentId: offline.id }, null, key())).outcome).toBe('applied');
  await move(session.id, at(2 * day + 60 * minute));
  expect(await claim([])).toEqual([]); expect(await claim(KINDS.slice(0, -1))).toEqual([]);
  expect(await claim()).toEqual([expect.objectContaining({ kind: 'session_moved', recipient: expect.objectContaining({ name: 'TEST Sem Conta', email: 'sem-conta@example.invalid' }) })]);
});

test('running the file again is safe and keeps what is waiting; nobody reaches the function by themselves', async () => {
  const ana = await db.actor(); const session = await createClass(at(2 * day)); await reserve(ana, session); await move(session.id, at(2 * day + 60 * minute));
  await db.dba(async c => { await c.query(await readFile(file, 'utf8')); }); expect(await moved(session.id)).toHaveLength(1);
  await move(session.id, at(2 * day + 120 * minute)); expect(await moved(session.id)).toHaveLength(1);
  const [access] = await db.rows<Json>("select has_function_privilege('authenticated','app_private.enqueue_session_moved()','execute') moved, has_function_privilege('authenticated','public.studio_notifications_dispatch(text,jsonb)','execute') claim, has_function_privilege('service_role','public.studio_notifications_dispatch(text,jsonb)','execute') server");
  expect(access).toEqual({ moved: false, claim: false, server: true });
});
