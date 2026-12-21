import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612100001: active reservations ignore ended classes, admin
// cancellation ignores the notice window, cancelUntil/bikeLabel DTO fields,
// studio_health() and housekeeping().
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID();
const minute = 60000; const day = 86400000;
const items = (v: Json) => v.items as Json[];
const resourceId = (v: Json) => (v.reference as { reservationId: string }).reservationId;
const unrestricted = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
// Same rules as production (2026-12-10).
const production = { bookingWindow: { mode: 'restricted', minNoticeMinutes: 10, maxAdvanceMinutes: 10080 }, cancellation: { mode: 'restricted', minNoticeMinutes: 200 },
  eligibility: { mode: 'restricted', maxActiveReservations: 4 }, adminOnBehalf: { mode: 'unrestricted' } };
async function configure(policies: unknown) {
  const current = await db.read(admin, 'admin.settings');
  return db.command(admin, 'admin.settings.update', { policies }, null, null, current.version as number);
}
async function createClass(startsInMs: number, bikeMode: 'none' | 'required' = 'none') {
  const bike = await db.command(admin, 'admin.bikes.create', { label: `A-${key()}`.slice(0, 40) });
  const startsAt = new Date(Date.now() + startsInMs).toISOString();
  const session = await db.command(admin, 'admin.sessions.create', { title: 'TEST active', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + 3600000).toISOString(),
    timezone: 'America/Sao_Paulo', capacity: 1, bikeMode, bikeIds: [bike.id], status: 'published' });
  return { ...session, bike } as Json & { bike: Json };
}
const reserve = (actor: Actor, session: Json, bikeId?: string) => db.command(actor, 'reserve', { sessionId: session.id, ...(bikeId ? { bikeId } : {}) }, null, key());
// Past classes are closed to the student (SESSION_STARTED, 202612200001): fixtures of past bookings go through the admin.
const adminReserve = (actor: Actor, session: Json) => db.command(admin, 'admin.reserve', { sessionId: session.id, studentId: actor.studentId }, null, key());

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST active instructor' })).id as string;
  await configure(unrestricted);
});
afterAll(async () => { await db.stop(); });

describe('active reservations', () => {
  test('confirmed reservations of ended classes do not count toward the limit', async () => {
    const student = await db.actor();
    // Four past classes, booked while the policy was unrestricted (as happened in production before the limit).
    for (let i = 0; i < 4; i++) expect((await adminReserve(student, await createClass(-(i + 2) * day))).outcome).toBe('applied');
    await configure(production);
    const next = await createClass(2 * day);
    expect((await db.read(student, 'sessions', next.id as string)).allowedActions).toEqual({ reserve: true, reasonCode: null });
    expect((await reserve(student, next)).outcome).toBe('applied');
    await configure(unrestricted);
  });

  test('four confirmed future classes still block a fifth', async () => {
    const student = await db.actor();
    await configure(production);
    for (let i = 0; i < 4; i++) expect((await reserve(student, await createClass(day + i * 2 * 3600000))).outcome).toBe('applied');
    expect((await reserve(student, await createClass(3 * day))).error).toEqual({ code: 'RESERVATION_LIMIT' });
    await configure(unrestricted);
  });

  test('history=false lists only classes not ended; history=true includes ended published classes', async () => {
    const student = await db.actor();
    const past = await adminReserve(student, await createClass(-day));
    const future = await reserve(student, await createClass(day));
    const cancelled = await reserve(student, await createClass(2 * day));
    expect((await db.command(student, 'cancel', {}, resourceId(cancelled), key())).outcome).toBe('applied');
    const ids = (list: Json[]) => list.map(r => r.id).sort();
    expect(ids(items(await db.read(student, 'reservations', null, { history: false })))).toEqual([resourceId(future)]);
    expect(ids(items(await db.read(student, 'reservations', null, { history: true })))).toEqual([resourceId(past), resourceId(cancelled)].sort());
    expect(ids(items(await db.read(student, 'reservations', null, {})))).toEqual([resourceId(past), resourceId(future), resourceId(cancelled)].sort());
    expect(ids(items(await db.read(admin, 'admin.reservations', null, { history: false, studentId: student.studentId })))).toEqual([resourceId(future)]);
    expect(ids(items(await db.read(admin, 'admin.reservations', null, { history: true, studentId: student.studentId })))).toEqual([resourceId(past), resourceId(cancelled)].sort());
  });
});

describe('cancellation window', () => {
  test('binds the student but not the administrator', async () => {
    await configure(production);
    try {
      const student = await db.actor();
      const session = await createClass(100 * minute); // bookable (>=10 min), inside the 200-minute notice
      const created = await reserve(student, session); expect(created.outcome).toBe('applied');
      const rid = resourceId(created);
      expect((await db.command(student, 'cancel', {}, rid, key())).error).toEqual({ code: 'CANCELLATION_WINDOW' });
      expect((await db.read(student, 'reservations', rid)).status).toBe('confirmed');
      const cancelled = await db.command(admin, 'admin.cancel', {}, rid, key());
      expect(cancelled.outcome).toBe('applied');
      expect((await db.read(student, 'reservations', rid)).status).toBe('cancelled');
      // The administrator still needs on-behalf permission.
      const other = await reserve(await db.actor(), await createClass(120 * minute));
      await configure({ ...production, adminOnBehalf: { mode: 'restricted', allowed: false } });
      expect((await db.command(admin, 'admin.cancel', {}, resourceId(other), key())).error).toEqual({ code: 'ADMIN_ON_BEHALF_UNCONFIGURED_OR_DENIED' });
    } finally { await configure(unrestricted); }
  });
});

describe('DTO fields', () => {
  test('cancelUntil follows the cancellation policy', async () => {
    const student = await db.actor(); const session = await createClass(2 * day);
    await configure(production);
    const restricted = await db.read(student, 'sessions', session.id as string);
    expect(Date.parse(restricted.cancelUntil as string)).toBe(Date.parse(session.startsAt as string) - 200 * minute);
    await configure(unrestricted);
    expect((await db.read(student, 'sessions', session.id as string)).cancelUntil).toBeNull();
    const list = items(await db.read(student, 'sessions', null, { from: new Date(Date.parse(session.startsAt as string) - 1000).toISOString(), to: new Date(Date.parse(session.startsAt as string) + 1000).toISOString() }));
    expect(list.find(s => s.id === session.id)).toMatchObject({ cancelUntil: null });
  });

  test('reservations carry the bike label, or null without a bike', async () => {
    const student = await db.actor(); const withBike = await createClass(2 * day, 'required');
    const created = await reserve(student, withBike, withBike.bike.id as string); expect(created.outcome).toBe('applied');
    expect(created.resource).toMatchObject({ bikeId: withBike.bike.id, bikeLabel: withBike.bike.label });
    expect(await db.read(student, 'reservations', resourceId(created))).toMatchObject({ bikeLabel: withBike.bike.label });
    expect(((await db.read(student, 'sessions', withBike.id as string)).myReservation as Json).bikeLabel).toBe(withBike.bike.label);
    const plain = await reserve(student, await createClass(3 * day));
    expect(plain.resource).toMatchObject({ bikeId: null, bikeLabel: null });
  });
});

describe('operations', () => {
  test('the migration re-applies cleanly and keeps the restricted owner and grants', async () => {
    const sql = await readFile(resolve('supabase/migrations/202612100001_active_reservations_health_housekeeping.sql'), 'utf8');
    const notices: string[] = [];
    await db.dba(async c => { c.on('notice', n => notices.push(n.message ?? '')); await c.query(sql); });
    expect(notices.some(n => n.includes('pg_cron not available'))).toBe(true);
    const owners = await db.rows<{ name: string; owner: string }>(`select p.proname name, pg_get_userbyid(p.proowner) owner from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='app_private' and p.proname='housekeeping') or (n.nspname='public' and p.proname='studio_health')`);
    expect(owners.map(o => o.owner)).toEqual(['studio_owner', 'studio_owner']);
    const grants = await db.rows<{ anon: boolean; auth: boolean; svc: boolean }>(`select has_function_privilege('anon','public.studio_health()','execute') anon,
      has_function_privilege('authenticated','app_private.housekeeping()','execute') auth, has_function_privilege('service_role','public.studio_health()','execute') svc`);
    expect(grants[0]).toEqual({ anon: true, auth: false, svc: false });
  });

  test('studio_health answers anonymous and authenticated callers', async () => {
    const health = (role: 'anon' | 'authenticated') => db.as(role === 'anon' ? null : admin, async c => (await c.query('select public.studio_health() result')).rows[0].result as Json, role);
    expect(await health('anon')).toMatchObject({ ok: true, at: expect.any(String) });
    expect(await health('authenticated')).toMatchObject({ ok: true });
  });

  test('housekeeping is private and deletes only expired operational rows', async () => {
    for (const role of ['anon', 'authenticated', 'service_role'] as const) {
      await expect(db.as(role === 'authenticated' ? admin : null, c => c.query('select app_private.housekeeping()'), role)).rejects.toMatchObject({ code: '42501' });
    }
    const owner = await db.actor(); const u = owner.userId;
    const ids = { oldGuard: randomUUID(), liveAuthGuard: randomUUID(), grantedGuard: randomUUID(), expiredGrantGuard: randomUUID(), newGuard: randomUUID() };
    const keys = { old: `old-${key()}`, fresh: `new-${key()}` }; const buckets = { old: `old:${key()}`, fresh: `new:${key()}` };
    await db.dba(async c => {
      await c.query("insert into app_private.rate_limits(bucket,window_at,hits) values($1,now()-interval '2 days',3),($2,now()-interval '1 hour',3)", [buckets.old, buckets.fresh]);
      await c.query('insert into auth.sessions(id,user_id) values($1,$2)', [ids.liveAuthGuard, u]);
      await c.query(`insert into app_private.session_guards(session_id,user_id,created_at) values
        ($1,$6,now()-interval '61 days'),($2,$6,now()-interval '61 days'),($3,$6,now()-interval '61 days'),($4,$6,now()-interval '61 days'),($5,$6,now()-interval '59 days')`,
        [ids.oldGuard, ids.liveAuthGuard, ids.grantedGuard, ids.expiredGrantGuard, ids.newGuard, u]);
      await c.query("insert into app_private.recovery_grants(session_id,user_id,expires_at) values($1,$3,now()+interval '10 minutes'),($2,$3,now()-interval '3 days')", [ids.grantedGuard, ids.expiredGrantGuard, u]);
      await c.query(`insert into app_private.idempotency_operations(actor_id,key,request,created_at) values
        ($1,$2,'{}',now()-interval '91 days'),($1,$3,'{}',now()-interval '89 days')`, [u, keys.old, keys.fresh]);
      await c.query("insert into app_private.audit_events(actor_id,action,created_at) values($1,'test.old',now()-interval '400 days')", [u]);
    });
    const audits = async () => Number((await db.rows<{ n: string }>('select count(*) n from app_private.audit_events'))[0].n);
    const auditsBefore = await audits();
    const result = (await db.rows<{ r: Json }>('select app_private.housekeeping() r'))[0].r;
    expect(result).toMatchObject({ rateLimits: 1, recoveryGrants: 1, idempotencyOperations: 1, sessionGuards: 2 });
    const has = async (sql: string, arg: string) => (await db.rows(sql, [arg])).length === 1;
    expect(await has('select 1 from app_private.rate_limits where bucket=$1', buckets.old)).toBe(false);
    expect(await has('select 1 from app_private.rate_limits where bucket=$1', buckets.fresh)).toBe(true);
    expect(await has('select 1 from app_private.idempotency_operations where key=$1', keys.old)).toBe(false);
    expect(await has('select 1 from app_private.idempotency_operations where key=$1', keys.fresh)).toBe(true);
    const guard = (id: string) => has('select 1 from app_private.session_guards where session_id=$1', id);
    expect(await guard(ids.oldGuard)).toBe(false);
    expect(await guard(ids.expiredGrantGuard)).toBe(false);
    expect(await guard(ids.liveAuthGuard)).toBe(true);
    expect(await guard(ids.grantedGuard)).toBe(true);
    expect(await guard(ids.newGuard)).toBe(true);
    expect(await guard(owner.sessionId)).toBe(true); // the actor's live session
    expect(await audits()).toBe(auditsBefore);
    // The live actor keeps working afterwards.
    expect((await db.read(owner, 'me')).id).toBe(u);
  });
});
