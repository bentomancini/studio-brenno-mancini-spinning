import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612220001: the Studio has 10 bikes; bikes 11 and 12 leave future classes and are archived.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID();
const day = 86400000;
const MIGRATION = resolve('supabase/migrations/202612220001_ten_bikes.sql');
const unrestricted = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const run = () => db.dba(async c => { await c.query(await readFile(MIGRATION, 'utf8')); });
const createSession = (startsAt: number, bikeIds: string[], capacity: number, status = 'published') => db.command(admin, 'admin.sessions.create', {
  title: 'TEST ten bikes', instructorId: teacher, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(startsAt + 2700000).toISOString(),
  timezone: 'America/Sao_Paulo', capacity, bikeMode: 'required', bikeIds, status });
const labelsOf = async (sessionId: string) => (await db.rows<{ label: string }>(
  'select b.label from app_private.session_bikes sb join app_private.bikes b on b.id=sb.bike_id where sb.session_id=$1 order by b.label', [sessionId])).map(b => b.label);
const sessionRow = async (sessionId: string) => (await db.rows<{ capacity: number; version: string }>('select capacity, version from app_private.class_sessions where id=$1', [sessionId]))[0];
const reservationLabel = async (id: string) => (await db.rows<{ label: string }>(
  'select b.label from app_private.reservations r join app_private.bikes b on b.id=r.bike_id where r.id=$1', [id]))[0].label;

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST ten bikes instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies: unrestricted }, null, null, settings.version as number);
});
afterAll(async () => { await db.stop(); });

describe('Studio back to 10 bikes', () => {
  const ids: Record<string, string> = {};
  let full: Json; let withCancelled: Json; let draft: Json; let past: Json; let reservedOn11: string; let reservedOn02: string; let cancelledOn12: string;

  test('on a database without the 12-bike inventory nothing changes', async () => {
    await db.command(admin, 'admin.bikes.create', { label: 'X1' });
    await run();
    expect(await db.rows('select label from app_private.bikes where archived_at is null')).toEqual([{ label: 'X1' }]);
    await db.rows("delete from app_private.bikes where label='X1'");
  });

  test('bikes "01".."12" (12 unavailable) become "01".."10"; reservations on 11 move; capacity 10', async () => {
    for (let i = 1; i <= 12; i++) {
      const label = String(i).padStart(2, '0');
      ids[label] = (await db.command(admin, 'admin.bikes.create', { label })).id as string;
    }
    await db.rows("update app_private.bikes set unavailable=true where label='12'");
    const all = Object.values(ids);
    full = await createSession(Date.now() + 2 * day, all, 11);
    withCancelled = await createSession(Date.now() + 3 * day, all, 11);
    draft = await createSession(Date.now() + 9 * day, all, 11, 'draft');
    past = await createSession(Date.now() + 4 * day, all, 11);

    const a = await db.actor(); const b = await db.actor(); const c = await db.actor();
    reservedOn02 = ((await db.command(a, 'reserve', { sessionId: full.id, bikeId: ids['02'] }, null, key())).reference as Json).reservationId as string;
    reservedOn11 = ((await db.command(b, 'reserve', { sessionId: full.id, bikeId: ids['11'] }, null, key())).reference as Json).reservationId as string;
    await db.command(c, 'reserve', { sessionId: past.id, bikeId: ids['11'] }, null, key());
    // Cancelled history on bike 12 of another class (12 is freed only to create it).
    await db.rows("update app_private.bikes set unavailable=false where label='12'");
    cancelledOn12 = ((await db.command(c, 'reserve', { sessionId: withCancelled.id, bikeId: ids['12'] }, null, key())).reference as Json).reservationId as string;
    await db.command(c, 'cancel', {}, cancelledOn12, key());
    await db.rows("update app_private.bikes set unavailable=true where label='12'");
    await db.rows("update app_private.class_sessions set starts_at=now()-interval '2 days', ends_at=now()-interval '2 days'+interval '45 minutes' where id=$1", [past.id]);
    const before = await sessionRow(full.id as string);

    await run();

    const active = await db.rows<{ label: string }>('select label from app_private.bikes where archived_at is null order by label');
    expect(active.map(x => x.label)).toEqual(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10']);
    expect(await db.rows("select label, unavailable from app_private.bikes where archived_at is not null order by label"))
      .toEqual([{ label: '11', unavailable: true }, { label: '12', unavailable: true }]);

    // Reservation on 11 goes to the lowest free bike (01); the one on 02 stays.
    expect(await reservationLabel(reservedOn11)).toBe('01');
    expect(await reservationLabel(reservedOn02)).toBe('02');
    expect(await labelsOf(full.id as string)).toEqual(active.map(x => x.label));
    expect(await labelsOf(draft.id as string)).toEqual(active.map(x => x.label));
    const after = await sessionRow(full.id as string);
    expect(after.capacity).toBe(10);
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    expect((await sessionRow(draft.id as string)).capacity).toBe(10);

    // Cancelled history keeps its link: 12 stays in that class, but unavailable.
    expect(await reservationLabel(cancelledOn12)).toBe('12');
    expect(await labelsOf(withCancelled.id as string)).toEqual([...active.map(x => x.label), '12']);
    expect((await sessionRow(withCancelled.id as string)).capacity).toBe(10);
    const student = await db.actor();
    expect((await db.command(student, 'reserve', { sessionId: withCancelled.id, bikeId: ids['12'] }, null, key())).error).toEqual({ code: 'BIKE_UNAVAILABLE' });

    // Classes that already started are history: untouched.
    expect((await labelsOf(past.id as string)).length).toBe(12);
    expect((await sessionRow(past.id as string)).capacity).toBe(11);
  });

  test('re-running changes nothing', async () => {
    const before = await db.rows('select id, version from app_private.bikes order by id');
    const session = await sessionRow(full.id as string);
    await run();
    expect(await db.rows('select id, version from app_private.bikes order by id')).toEqual(before);
    expect(await sessionRow(full.id as string)).toEqual(session);
  });
});

describe('a class with no free bike for the move', () => {
  test('the whole migration is undone with a clear error', async () => {
    // Fresh 12-bike inventory under another prefix, after archiving the previous one.
    await db.rows('update app_private.bikes set archived_at=now() where archived_at is null');
    const bikes: string[] = [];
    for (let i = 1; i <= 12; i++) bikes.push((await db.command(admin, 'admin.bikes.create', { label: `Bike ${i}` })).id as string);
    // Class with only bikes 1 and 11: bike 1 taken, the reservation on 11 has nowhere to go.
    const session = await createSession(Date.now() + 30 * day, [bikes[0], bikes[10]], 2);
    await db.command(await db.actor(), 'reserve', { sessionId: session.id, bikeId: bikes[0] }, null, key());
    await db.command(await db.actor(), 'reserve', { sessionId: session.id, bikeId: bikes[10] }, null, key());

    await expect(run()).rejects.toThrow(/nenhuma bike de 1 a 10 livre/);
    expect((await db.rows<{ n: string }>('select count(*) n from app_private.bikes where archived_at is null'))[0].n).toBe('12');
    expect((await labelsOf(session.id as string)).length).toBe(2);
  });
});
