import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612140001: bikes "indisponíveis" (in the class map, never bookable),
// the one-time top-up to 12 bikes and its class inventory/capacity changes.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID();
const day = 86400000;
const MIGRATION = resolve('supabase/migrations/202612140001_bike_unavailable.sql');
const unrestricted = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const items = (v: Json) => v.items as Json[];
const availability = (actor: Actor, id: string, unavailable: boolean, version: number, expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_bike_availability($1,$2,$3,$4) result', [id, unavailable, version, expected])).rows[0].result as Json);
const createSession = (startsAt: number, bikeIds: string[], capacity: number, status = 'published', bikeMode = 'required') => db.command(admin, 'admin.sessions.create', {
  title: 'TEST bikes', instructorId: teacher, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(startsAt + 2700000).toISOString(),
  timezone: 'America/Sao_Paulo', capacity, bikeMode, bikeIds, status });
const sessionBikes = (sessionId: string) => db.rows<{ label: string; unavailable: boolean }>(
  'select b.label, b.unavailable from app_private.session_bikes sb join app_private.bikes b on b.id=sb.bike_id where sb.session_id=$1 order by b.label', [sessionId]);
const capacityOf = async (sessionId: string) => (await db.rows<{ capacity: number }>('select capacity from app_private.class_sessions where id=$1', [sessionId]))[0].capacity;

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST bikes instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies: unrestricted }, null, null, settings.version as number);
});
afterAll(async () => { await db.stop(); });

describe('one-time top-up to 12 bikes (production data path)', () => {
  let future: Json; let past: Json; let draft: Json;

  test('a fresh database gets only the column (no invented inventory)', async () => {
    expect(await db.rows('select 1 from app_private.bikes')).toEqual([]);
  });

  test('5 bikes "01".."05" become "01".."12", "12" unavailable; future classes get them and capacity 11', async () => {
    // Simulate production before the migration: the Studio's 5 bikes, classes using them, no column.
    const five: string[] = [];
    for (let i = 1; i <= 5; i++) five.push((await db.command(admin, 'admin.bikes.create', { label: `0${i}` })).id as string);
    future = await createSession(Date.now() + 2 * day, five, 5);
    draft = await createSession(Date.now() + 9 * day, five, 5, 'draft');
    past = await createSession(Date.now() + 3 * day, five, 5);
    await db.rows("update app_private.class_sessions set starts_at=now()-interval '2 days', ends_at=now()-interval '2 days'+interval '45 minutes' where id=$1", [past.id]);
    await db.rows('alter table app_private.bikes drop column unavailable');

    await db.dba(async c => { await c.query(await readFile(MIGRATION, 'utf8')); });

    const bikes = await db.rows<{ label: string; unavailable: boolean }>('select label, unavailable from app_private.bikes where archived_at is null order by label');
    expect(bikes.map(b => b.label)).toEqual(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12']);
    expect(bikes.filter(b => b.unavailable).map(b => b.label)).toEqual(['12']);
    for (const session of [future, draft]) {
      expect((await sessionBikes(session.id as string)).length).toBe(12);
      expect(await capacityOf(session.id as string)).toBe(11);
    }
    expect((await sessionBikes(past.id as string)).length).toBe(5);
    expect(await capacityOf(past.id as string)).toBe(5);
  });

  test('re-running changes nothing (admin choices are kept)', async () => {
    const twelve = (await db.rows<{ id: string; version: string }>("select id, version from app_private.bikes where label='12'"))[0];
    await availability(admin, twelve.id, false, Number(twelve.version));
    await db.dba(async c => { await c.query(await readFile(MIGRATION, 'utf8')); });
    expect((await db.rows<{ n: string }>('select count(*) n from app_private.bikes'))[0].n).toBe('12');
    expect((await db.rows<{ unavailable: boolean }>("select unavailable from app_private.bikes where label='12'"))[0].unavailable).toBe(false);
    const again = (await db.rows<{ version: string }>("select version from app_private.bikes where label='12'"))[0];
    await availability(admin, twelve.id, true, Number(again.version));
  });

  test('the class map lists bikes by number and marks 12 as unavailable', async () => {
    const student = await db.actor();
    const map = items(await db.read(student, 'session_bikes', future.id as string));
    expect(map.map(b => b.label)).toEqual(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12']);
    expect(map.find(b => b.label === '12')).toMatchObject({ unavailable: true, available: false });
    expect(map.find(b => b.label === '11')).toMatchObject({ unavailable: false, available: true });
  });
});

describe('unavailable bikes', () => {
  async function bikesNamed(labels: string[]) {
    return Promise.all(labels.map(async label => (await db.command(admin, 'admin.bikes.create', { label })) as Json));
  }

  test('students and admins cannot book an unavailable bike; other bikes still work', async () => {
    const [free, blocked] = await bikesNamed([`U-${key()}`.slice(0, 40), `U-${key()}`.slice(0, 40)]);
    const session = await createSession(Date.now() + 20 * day, [free.id as string, blocked.id as string], 1);
    await availability(admin, blocked.id as string, true, blocked.version as number);
    const student = await db.actor();
    expect((await db.command(student, 'reserve', { sessionId: session.id, bikeId: blocked.id }, null, key())).error).toEqual({ code: 'BIKE_UNAVAILABLE' });
    expect((await db.command(admin, 'admin.reserve', { sessionId: session.id, studentId: student.studentId, bikeId: blocked.id }, null, key())).error).toEqual({ code: 'BIKE_UNAVAILABLE' });
    expect((await db.command(student, 'reserve', { sessionId: session.id, bikeId: free.id }, null, key())).outcome).toBe('applied');
  });

  test('freeing the bike makes it bookable again; existing reservations are never cancelled', async () => {
    const [bike] = await bikesNamed([`V-${key()}`.slice(0, 40)]);
    const session = await createSession(Date.now() + 22 * day, [bike.id as string], 1);
    const student = await db.actor();
    expect((await db.command(student, 'reserve', { sessionId: session.id, bikeId: bike.id }, null, key())).outcome).toBe('applied');
    const marked = await availability(admin, bike.id as string, true, bike.version as number);
    expect(marked).toMatchObject({ unavailable: true, version: (bike.version as number) + 1 });
    expect((await db.rows<{ n: string }>("select count(*) n from app_private.reservations where session_id=$1 and status='confirmed'", [session.id]))[0].n).toBe('1');
    const freed = await availability(admin, bike.id as string, false, marked.version as number);
    expect(freed.unavailable).toBe(false);
    expect((await db.read(admin, 'admin.bikes', bike.id as string)).unavailable).toBe(false);
  });

  test('version conflict, students, and a foreign expected actor are refused', async () => {
    const [bike] = await bikesNamed([`W-${key()}`.slice(0, 40)]);
    await expect(availability(admin, bike.id as string, true, (bike.version as number) + 5)).rejects.toMatchObject({ code: 'PT409', message: 'VERSION_CONFLICT' });
    const student = await db.actor();
    await expect(availability(student, bike.id as string, true, bike.version as number)).rejects.toMatchObject({ code: 'PT403' });
    await expect(availability(admin, bike.id as string, true, bike.version as number, randomUUID())).rejects.toMatchObject({ code: 'PT409' });
  });

  test('admin lists sort by number (2 before 10) and carry "unavailable"', async () => {
    const list = items(await db.read(admin, 'admin.bikes', null, { limit: 100 }));
    const numbered = list.map(b => b.label as string).filter(label => /^\d+$/.test(label));
    expect(numbered).toEqual([...numbered].sort((a, b) => Number(a) - Number(b)));
    expect(list.every(b => typeof b.unavailable === 'boolean')).toBe(true);
    const search = await db.as(admin, async c => (await c.query("select public.studio_catalog_search('bikes','1',100,0) result")).rows[0].result as Json);
    expect(items(search).find(b => b.label === '12')).toMatchObject({ unavailable: true });
  });
});
