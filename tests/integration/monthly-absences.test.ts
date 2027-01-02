import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202701010001: on the unlimited plan, two absences of the month are warned about and the third one pauses the bookings for 7 days.
const db = new TestPostgres(); let owner: Actor; let teacher: Actor; let instructor: string;
const key = () => randomUUID(); const minute = 60000; const day = 86400000; const week = 7 * day;
const file = 'supabase/migrations/202701010001_monthly_absences.sql';
const KINDS = ['session_cancelled', 'class_reminder', 'payment_confirmed', 'plan_expiring', 'waitlist_spot', 'class_message', 'classes_received', 'session_moved', 'absence_notice'];
type Item = Json & { id: string; kind: string; recipient: Json; session: Json; absence: { number: number; pausedUntil: string | null; afterPause: boolean } | null };

const call = (actor: Actor, sql: string, args: unknown[]) => db.as(actor, async c => (await c.query(`select ${sql} r`, args)).rows[0].r as Json);
const billing = (actor: Actor, action: string, body: unknown = {}, version: number | null = null) => call(actor, 'public.studio_billing($1,null,$2::jsonb,$3,$4)', [action, JSON.stringify(body), version, actor.userId]);
const dispatch = (action: string, body: unknown) => db.as(null, async c => (await c.query('select public.studio_notifications_dispatch($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json, 'service_role');
const claim = async (kinds = KINDS) => (await dispatch('claim', { limit: 50, kinds })).items as Item[];
const settle = (items: Item[], state = 'sent') => dispatch('ack', { items: items.map(item => ({ id: item.id, email: state, push: 'skipped' })) });
/** Everything that is waiting leaves now; only the absence notices matter here. */
const notices = async () => { const items = await claim(); await settle(items); return items.filter(item => item.kind === 'absence_notice'); };
const waited = (minutes = 11) => db.rows("update app_private.notification_outbox set created_at=created_at-make_interval(mins=>$1) where kind='absence_notice' and done_at is null", [minutes]);
const queued = (reservation: string) => db.rows<Json>("select * from app_private.notification_outbox where kind='absence_notice' and reservation_id=$1", [reservation]);

async function give(student: Actor, name: string) {
  const plan = ((await billing(owner, 'admin.read')).plans as Json[]).find(item => item.name === name)!;
  const paid = await call(owner, 'public.studio_payments_admin($1,null,$2::jsonb,$3,null,$4)', ['admin.payments.create', JSON.stringify({ studentId: student.studentId, planId: plan.id, method: 'courtesy' }), key(), owner.userId]);
  await db.rows("update app_private.plan_payments set starts_at=now()-interval '50 days' where id=$1", [paid.id]); return paid.id as string;
}
const monthly = async () => { const student = await db.actor(); await give(student, 'Mensal ilimitado'); return student; };
async function lesson(startsIn = 2 * day, capacity = 1) {
  const bikes = await Promise.all(Array.from({ length: capacity }, async () => (await db.command(owner, 'admin.bikes.create', { label: `F-${key()}`.slice(0, 40) })).id));
  const startsAt = new Date(Date.now() + startsIn).toISOString();
  return (await db.command(owner, 'admin.sessions.create', { title: 'TEST aula com falta', instructorId: instructor, startsAt, endsAt: new Date(Date.parse(startsAt) + 45 * minute).toISOString(), timezone: 'America/Sao_Paulo', capacity, bikeMode: 'none', bikeIds: bikes, status: 'published' })).id as string;
}
const reserve = (student: Actor, sessionId: string) => db.command(student, 'reserve', { sessionId }, null, key());
const book = (by: Actor, student: Actor, sessionId: string) => db.command(by, 'admin.reserve', { sessionId, studentId: student.studentId }, null, key());
const idOf = (result: Json) => { expect(result.outcome).toBe('applied'); return (result.reference as { reservationId: string }).reservationId; };
const mark = async (reservation: string, status: 'present' | 'absent' | null, by = owner) => {
  const [{ version }] = await db.rows<{ version: string }>('select version from app_private.reservations where id=$1', [reservation]);
  return db.command(by, status ? 'admin.attendance.mark' : 'admin.attendance.clear', status ? { status } : {}, reservation, null, Number(version));
};
/** Booked while it was still to come; the class started 60 minutes ago (all in the same month, whatever the day of the test) and is over. */
async function attended(student: Actor, { ago = 60, over = true } = {}) {
  const session = await lesson(); const reservation = idOf(await book(owner, student, session));
  await db.rows('update app_private.class_sessions set starts_at=now()-make_interval(mins=>$2), ends_at=now()+make_interval(mins=>$3) where id=$1', [session, ago, over ? 15 - ago : 20]);
  return { session, reservation };
}
async function missed(student: Actor, options: { ago?: number; over?: boolean } = {}) { const made = await attended(student, options); await mark(made.reservation, 'absent'); return made; }
const pausedUntil = async (student: Actor) => ((await billing(student, 'me.read')).membership as Json).pausedUntil as string | null;
const PAUSED = { outcome: 'rejected', error: { code: 'ABSENCE_PAUSE' } };

beforeAll(async () => {
  await db.start(); owner = await db.actor('admin');
  const email = 'professor-faltas@example.invalid'; await db.rows('insert into app_private.staff_admins(email_hash) values($1)', [createHash('sha256').update(email).digest('hex')]);
  teacher = { userId: randomUUID(), sessionId: randomUUID(), studentId: '' };
  await db.rows("insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,$2,now(),'{}')", [teacher.userId, email]); await db.rows('insert into auth.sessions(id,user_id) values($1,$2)', [teacher.sessionId, teacher.userId]);
  await db.session(teacher, 'register');
  instructor = (await db.command(owner, 'admin.instructors.create', { name: 'TEST professor' })).id as string;
  const settings = await db.read(owner, 'admin.settings'); const open = { mode: 'unrestricted' };
  await db.command(owner, 'admin.settings.update', { policies: { bookingWindow: open, cancellation: open, eligibility: open, adminOnBehalf: open } }, null, null, settings.version as number);
  // The rule is as old as the migration, run a moment ago: the classes of these tests are older.
  await db.rows("update app_private.billing_settings set absence_rule_since=now()-interval '45 days', require_plan=true");
});
beforeEach(async () => { await waited(); for (;;) { const items = await claim(); if (!items.length) return; await settle(items, 'skipped'); } });
afterAll(async () => { await db.stop(); });

test('two warnings, and the third absence of the month pauses new bookings for 7 days; what was booked stays', async () => {
  const ana = await monthly(); const kept = idOf(await reserve(ana, await lesson())); const next = await lesson(3 * day);
  await missed(ana); await waited(); const [first] = await notices();
  expect(first).toMatchObject({ absence: { number: 1, pausedUntil: null }, session: { title: 'TEST aula com falta' }, recipient: { email: `test-${ana.userId}@example.invalid`, emailOptOut: false } });
  await missed(ana); await waited(); expect((await notices()).map(item => item.absence)).toEqual([{ number: 2, pausedUntil: null, afterPause: false }]);
  expect(await pausedUntil(ana)).toBeNull(); expect(((await db.read(ana, 'sessions', next)).allowedActions as Json)).toEqual({ reserve: true, reasonCode: null });

  await missed(ana); const until = (await pausedUntil(ana))!; expect(Math.abs(Date.parse(until) - Date.now() - week)).toBeLessThan(minute);
  await waited(); const [third] = await notices(); expect(third.absence!.number).toBe(3); expect(Date.parse(third.absence!.pausedUntil!)).toBe(Date.parse(until));
  expect(await reserve(ana, next)).toMatchObject(PAUSED); expect(await book(teacher, ana, next)).toMatchObject(PAUSED);
  expect((await db.read(ana, 'sessions', next)).allowedActions).toEqual({ reserve: false, reasonCode: 'ABSENCE_PAUSE' });
  expect(await db.rows('select status from app_private.reservations where id=$1', [kept])).toEqual([{ status: 'confirmed' }]);
  // The owners may let the student in; cancelling still works for the student.
  expect((await db.command(owner, 'admin.cancel', {}, idOf(await book(owner, ana, next)), key())).outcome).toBe('applied');
  expect((await db.command(ana, 'cancel', {}, kept, key())).outcome).toBe('applied');

  // One more during the pause says nothing and does not make it longer.
  const fourth = await missed(ana); expect(await queued(fourth.reservation)).toEqual([]); expect(await pausedUntil(ana)).toBe(until);
  // One minute before the 7 days, still paused; after them, free again.
  const age = (span: string) => db.rows(`update app_private.attendance a set marked_at=marked_at-$2::interval from app_private.reservations r where r.id=a.reservation_id and r.student_id=$1`, [ana.studentId, span]);
  await age('6 days 23 hours 59 minutes'); expect(await reserve(ana, next)).toMatchObject(PAUSED);
  await age('2 minutes'); expect(await pausedUntil(ana)).toBeNull(); expect((await reserve(ana, next)).outcome).toBe('applied');
});

test('after the pause the count starts again: three more absences, 7 more days, as many times as it happens', async () => {
  const hugo = await monthly(); const next = await lesson(3 * day); const numbers = async () => (await db.rows<{ n: number }>('select n from app_private.monthly_absences($1)', [hugo.studentId])).map(row => row.n);
  /** The pause ended 5 minutes before the classes missed next (60 minutes ago), all still in the same month. */
  const pauseOver = async () => { const ids = (await db.rows<{ id: string }>('select reservation_id id from app_private.monthly_absences($1)', [hugo.studentId])).map(row => row.id);
    await db.rows("update app_private.attendance set marked_at=least(marked_at,now()-interval '7 days 65 minutes') where reservation_id=any($1)", [ids]); };
  for (let n = 0; n < 3; n++) await missed(hugo);
  await waited(); expect((await notices()).map(item => [item.absence!.number, item.absence!.afterPause]).sort()).toEqual([[1, false], [2, false], [3, false]]);
  // Booked before the pause and missed during it: out of this count and of the next one.
  const during = await missed(hugo); await pauseOver(); await db.rows("update app_private.class_sessions set starts_at=starts_at-interval '1 day', ends_at=ends_at-interval '1 day' where id=$1", [during.session]);
  expect(await numbers()).toEqual([1, 2, 3]); expect(await pausedUntil(hugo)).toBeNull(); expect(await queued(during.reservation)).toEqual([]);

  await missed(hugo); await missed(hugo); await waited();
  expect((await notices()).map(item => item.absence).sort((a, b) => a!.number - b!.number)).toEqual([{ number: 1, pausedUntil: null, afterPause: true }, { number: 2, pausedUntil: null, afterPause: true }]);
  expect(await pausedUntil(hugo)).toBeNull(); expect((await db.read(hugo, 'sessions', next)).allowedActions).toEqual({ reserve: true, reasonCode: null });
  const sixth = await missed(hugo); const until = (await pausedUntil(hugo))!; expect(Math.abs(Date.parse(until) - Date.now() - week)).toBeLessThan(minute); expect(await reserve(hugo, next)).toMatchObject(PAUSED);
  await waited(); const [told] = await notices(); expect(told.absence).toMatchObject({ number: 3, afterPause: true }); expect(Date.parse(told.absence!.pausedUntil!)).toBe(Date.parse(until));
  // Clearing one of the last three frees the student again; the pause that is over does not come back.
  await mark(sixth.reservation, null); expect(await pausedUntil(hugo)).toBeNull(); await mark(sixth.reservation, 'absent'); expect(await pausedUntil(hugo)).not.toBeNull();
  // And a third round.
  await pauseOver(); expect(await pausedUntil(hugo)).toBeNull(); for (let n = 0; n < 3; n++) await missed(hugo);
  expect(await numbers()).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3]); expect(await reserve(hugo, next)).toMatchObject(PAUSED);
});

test('the notice waits for the end of the class and 10 minutes after the mark; taken back in time, it never leaves', async () => {
  const bia = await monthly();
  const going = await missed(bia, { ago: 10, over: false }); await waited(); expect(await notices()).toEqual([]);
  // She arrived late: "Veio" instead of "Faltou".
  await mark(going.reservation, 'present'); expect(await queued(going.reservation)).toEqual([]);

  const slip = await missed(bia); expect(await notices()).toEqual([]); // just marked
  await mark(slip.reservation, null); await waited(); expect(await notices()).toEqual([]);
  await mark(slip.reservation, 'absent'); await waited(); expect((await notices()).map(item => item.absence!.number)).toEqual([1]);
  // Already told: marking the same absence again does not repeat it.
  await mark(slip.reservation, null); await mark(slip.reservation, 'absent'); await waited(); expect(await notices()).toEqual([]);

  // Cancelled by the Studio before the notice left: it is no longer an absence.
  const gone = await missed(bia); expect((await db.command(owner, 'admin.cancel', {}, gone.reservation, key())).outcome).toBe('applied');
  await waited(); expect(await notices()).toEqual([]); expect((await queued(gone.reservation))[0]).toMatchObject({ last_error: 'stale', email_state: 'skipped' });
});

test('clearing one of the three absences ends the pause at once', async () => {
  const caio = await monthly(); const next = await lesson(3 * day); const made = [await missed(caio), await missed(caio), await missed(caio)];
  expect(await reserve(caio, next)).toMatchObject(PAUSED);
  await mark(made[0].reservation, null, teacher); expect(await pausedUntil(caio)).toBeNull(); expect((await reserve(caio, next)).outcome).toBe('applied');
});

test('only absences of the unlimited plan, of the same month and after the rule count', async () => {
  // Classes of a pack are already charged.
  const pack = await db.actor(); await give(pack, 'Pacote de 5 aulas'); for (let n = 0; n < 3; n++) expect(await queued((await missed(pack)).reservation)).toEqual([]);
  expect((await reserve(pack, await lesson(3 * day))).outcome).toBe('applied');
  // Nor does who the owners let in without a plan.
  const guest = await db.actor(); for (let n = 0; n < 3; n++) expect(await queued((await missed(guest)).reservation)).toEqual([]);

  // Two last month (35 days ago is always another month) and two this month: no pause.
  const dani = await monthly(); const month = 35 * 24 * 60;
  await missed(dani, { ago: month }); await missed(dani, { ago: month }); await missed(dani); await missed(dani); await waited();
  expect((await notices()).map(item => item.absence!.number).sort()).toEqual([1, 1, 2, 2]); expect(await pausedUntil(dani)).toBeNull();
  // Classes attended, or not marked, are not absences.
  await mark((await attended(dani)).reservation, 'present'); await attended(dani); expect(await pausedUntil(dani)).toBeNull();

  // Absences from before the rule stay out, also when one more is marked today.
  const eva = await monthly(); await missed(eva); await missed(eva); await missed(eva); expect(await pausedUntil(eva)).not.toBeNull();
  const [{ since }] = await db.rows<{ since: Date }>('select absence_rule_since since from app_private.billing_settings');
  try { await db.rows("update app_private.billing_settings set absence_rule_since=now()-interval '30 minutes'"); expect(await pausedUntil(eva)).toBeNull(); expect((await reserve(eva, await lesson(3 * day))).outcome).toBe('applied'); }
  finally { await db.rows('update app_private.billing_settings set absence_rule_since=$1', [since]); }
});

test('the pause is of the unlimited plan: once it ends, a pack is used as always', async () => {
  const fabi = await db.actor(); const plan = await give(fabi, 'Mensal ilimitado'); const pack = await give(fabi, 'Pacote de 5 aulas');
  for (let n = 0; n < 3; n++) await missed(fabi);
  const next = await lesson(3 * day); expect(await reserve(fabi, next)).toMatchObject(PAUSED);
  // It ends before the class: the class comes out of the pack.
  await db.rows("update app_private.plan_payments set expires_at=now()+interval '1 day' where id=$1", [plan]);
  const reservation = idOf(await reserve(fabi, next)); expect(await db.rows('select payment_id from app_private.credit_uses where reservation_id=$1', [reservation])).toEqual([{ payment_id: pack }]);
});

test('who is paused is not called for a spot; the others on the list are', async () => {
  const holder = await monthly(); const paused = await monthly(); const other = await monthly(); const full = await lesson(3 * day); const place = idOf(await reserve(holder, full));
  const join = (actor: Actor) => call(actor, "public.studio_waitlist('join',$1,$2)", [full, actor.userId]); await join(paused); await join(other);
  for (let n = 0; n < 3; n++) await missed(paused);
  expect((await db.read(paused, 'sessions', full)).allowedActions).toMatchObject({ reasonCode: 'ABSENCE_PAUSE' }); expect((await db.read(other, 'sessions', full)).allowedActions).toMatchObject({ reasonCode: 'SESSION_FULL' });
  expect((await db.command(holder, 'cancel', {}, place, key())).outcome).toBe('applied');
  const told = (await claim()).filter(item => item.kind === 'waitlist_spot'); expect(told.map(item => item.recipient.email)).toEqual([`test-${other.userId}@example.invalid`]);
});

test('running the file again keeps the date of the rule, the pause and what is waiting; nobody reaches the functions by themselves', async () => {
  const gil = await monthly(); await missed(gil); await missed(gil); const last = await missed(gil); const until = await pausedUntil(gil);
  const since = () => db.rows('select absence_rule_since from app_private.billing_settings'); const before = await since();
  await db.dba(async c => { const sql = await readFile(file, 'utf8'); await c.query(sql); await c.query(sql); });
  expect(await since()).toEqual(before); expect(await pausedUntil(gil)).toBe(until); expect(await queued(last.reservation)).toHaveLength(1);
  // The site of before this migration never receives a notice it cannot write.
  await waited(); expect((await claim(KINDS.slice(0, -1))).filter(item => item.kind === 'absence_notice')).toEqual([]); expect(await notices()).toHaveLength(3);
  for (const sql of [`select * from app_private.monthly_absences('${gil.studentId}')`, `select app_private.booking_paused_until('${gil.studentId}')`, `select app_private.booking_paused('${gil.studentId}',now(),'UTC')`, 'select app_private.enqueue_absence_notice()', "select public.studio_notifications_dispatch('claim','{}')"])
    await expect(db.as(gil, c => c.query(sql)), sql).rejects.toMatchObject({ code: '42501' });
});
