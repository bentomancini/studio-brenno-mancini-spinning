import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612290002: a teacher signs up normally and is an administrator of everything except money.
const db = new TestPostgres(); let owner: Actor; let teacher: Actor; let student: Actor; let planId: string;
const FILE = 'supabase/migrations/202612290002_teacher_admin.sql'; const EMAIL = 'professor-novo@example.invalid';
const hashOf = (email: string) => createHash('sha256').update(email.toLowerCase()).digest('hex');
const call = (actor: Actor, sql: string, args: unknown[]) => db.as(actor, async c => (await c.query(`select ${sql} r`, args)).rows[0].r as Json);
const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null) => call(actor, 'public.studio_billing($1,$2,$3::jsonb,$4,$5)', [action, id, JSON.stringify(body), version, actor.userId]);
const manual = (actor: Actor, action: string, id: string | null, body: unknown, version: number | null = null) => call(actor, 'public.studio_payments_admin($1,$2,$3::jsonb,$4,$5,$6)', [action, id, JSON.stringify(body), randomUUID(), version, actor.userId]);
const reports = (actor: Actor, action: string, body: unknown) => call(actor, 'public.studio_reports($1,$2::jsonb)', [action, JSON.stringify(body)]);
const signUp = async (email: string, metadata: Json = {}): Promise<Actor> => {
  const actor: Actor = { userId: randomUUID(), sessionId: randomUUID(), studentId: '' };
  await db.rows('insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values($1,$2,now(),$3)', [actor.userId, email, JSON.stringify(metadata)]);
  await db.rows('insert into auth.sessions(id,user_id) values($1,$2)', [actor.sessionId, actor.userId]);
  actor.studentId = (await db.session(actor, 'register')).studentId as string; return actor;
};
const month = new Date().toISOString().slice(0, 7); const DENIED = { code: 'PT403', message: 'FORBIDDEN' };

beforeAll(async () => {
  await db.start(); owner = await db.actor('admin'); student = await db.actor('student', { full_name: 'TEST Aluna' });
  const settings = await db.read(owner, 'admin.settings'); const open = { mode: 'unrestricted' };
  await db.command(owner, 'admin.settings.update', { policies: { bookingWindow: open, cancellation: open, eligibility: open, adminOnBehalf: open } }, null, null, settings.version as number);
  await db.rows('insert into app_private.staff_admins(email_hash) values($1)', [hashOf(EMAIL)]);
  teacher = await signUp(EMAIL, { full_name: 'TEST Professor' });
  planId = ((await billing(owner, 'admin.read')).plans as Json[]).find(plan => plan.name === 'Aula avulsa')!.id as string;
});
afterAll(async () => { await db.stop(); });

describe('who becomes a teacher', () => {
  test('the account created with that e-mail is already an administrator, with the name that was typed', async () => {
    expect(await db.session(teacher, 'check')).toMatchObject({ role: 'admin' }); expect(await db.read(teacher, 'me')).toMatchObject({ fullName: 'TEST Professor' });
    const upper = 'Professor-Maiusculo@Example.invalid'; await db.rows('insert into app_private.staff_admins(email_hash) values($1)', [hashOf(upper)]);
    expect(await db.session(await signUp(upper), 'check')).toMatchObject({ role: 'admin' });
  });
  test('any other e-mail is a student, even a very similar one', async () => {
    for (const email of ['professor-novo@example.invalid.evil.example', 'xprofessor-novo@example.invalid', 'professor.novo@example.invalid']) {
      const other = await signUp(email); expect(await db.session(other, 'check')).toMatchObject({ role: 'student' }); await expect(db.read(other, 'admin.students')).rejects.toMatchObject(DENIED);
    }
  });
  test('an account that existed before the migration is promoted when it runs, and running it again changes nothing', async () => {
    const early = await signUp('professor-antigo@example.invalid'); expect(await db.session(early, 'check')).toMatchObject({ role: 'student' });
    await db.rows('insert into app_private.staff_admins(email_hash) values($1)', [hashOf('professor-antigo@example.invalid')]);
    await db.dba(async c => { await c.query(readFileSync(FILE, 'utf8')); await c.query(readFileSync(FILE, 'utf8')); });
    expect(await db.session(early, 'check')).toMatchObject({ role: 'admin' }); await expect(billing(early, 'admin.read')).rejects.toMatchObject(DENIED);
  });
  test('taken out of the list, the teacher loses the panel at once', async () => {
    const gone = 'temporario@studio.example'; await db.rows('insert into app_private.staff_admins(email_hash) values($1)', [hashOf(gone)]);
    const person = await signUp(gone); await db.read(person, 'admin.students');
    await db.rows('delete from app_private.staff_admins where email_hash=$1', [hashOf(gone)]); await expect(db.read(person, 'admin.students')).rejects.toMatchObject(DENIED);
  });
  test('the site and the database have the same list, and the e-mail itself is in neither (public repository)', () => {
    const hashes = (file: string) => [...readFileSync(file, 'utf8').matchAll(/'([0-9a-f]{64})'/g)].map(match => match[1]).sort();
    expect(hashes('src/lib/server/admins.ts')).toEqual(hashes(FILE)); expect(hashes(FILE)).toHaveLength(1);
    const emails = [...`${readFileSync(FILE, 'utf8')}${readFileSync('src/lib/server/admins.ts', 'utf8')}`.matchAll(/[\w.]+@gmail\.com/g)].map(match => match[0]);
    expect(new Set(emails)).toEqual(new Set(['bentomancini@gmail.com', 'brenno.mancini@gmail.com']));
  });
});

describe('what a teacher does', () => {
  test('classes, bikes, teachers, students, bookings, attendance and rules work', async () => {
    const instructor = await db.command(teacher, 'admin.instructors.create', { name: 'TEST Prof' }); const bike = await db.command(teacher, 'admin.bikes.create', { label: 'P-1' });
    const startsAt = new Date(Date.now() + 172800000).toISOString();
    const session = await db.command(teacher, 'admin.sessions.create', { title: 'TEST aula', instructorId: instructor.id, startsAt, endsAt: new Date(Date.parse(startsAt) + 3600000).toISOString(), timezone: 'America/Sao_Paulo', capacity: 1, bikeMode: 'none', bikeIds: [bike.id], status: 'published' });
    const made = await db.command(teacher, 'admin.reserve', { sessionId: session.id, studentId: student.studentId }, null, randomUUID()); expect(made.outcome).toBe('applied');
    expect((await db.read(teacher, 'admin.reservations')).items).toHaveLength(1); expect(((await db.read(teacher, 'admin.students')).items as Json[]).length).toBeGreaterThan(1);
    expect((await db.command(teacher, 'admin.cancel', {}, (made.reference as Json).reservationId as string, randomUUID())).outcome).toBe('applied');
    await db.command(teacher, 'admin.students.create', { fullName: 'TEST Cadastro do professor' }); expect((await db.read(teacher, 'admin.settings')).policies).toBeTruthy();
  });

  test('payments, plans, prices, Pix, instalments and notices to check are refused by the database', async () => {
    const order = await billing(student, 'me.checkout', null, { planId }); const plan = ((await billing(owner, 'admin.read')).plans as Json[]).find(item => item.id === planId)!;
    const attempts: [string, () => Promise<unknown>][] = [
      ['read', () => billing(teacher, 'admin.read')], ['memberships', () => billing(teacher, 'admin.memberships')], ['payments', () => billing(teacher, 'admin.payments', null, { limit: 20 })],
      ['billing.update', () => billing(teacher, 'admin.billing.update', null, { pixKey: 'x@example.invalid', pixName: 'X', pixCity: 'Y', requirePlan: false }, 1)],
      ['plans.create', () => billing(teacher, 'admin.plans.create', null, { name: 'X', kind: 'period', priceCents: 1, durationDays: 30 })], ['plans.update', () => billing(teacher, 'admin.plans.update', planId, { priceCents: 1 }, plan.version as number)],
      ['confirm', () => billing(teacher, 'admin.payments.confirm', order.id as string, {}, order.version as number)], ['reject', () => billing(teacher, 'admin.payments.reject', order.id as string, {}, order.version as number)],
      ['create', () => manual(teacher, 'admin.payments.create', null, { studentId: student.studentId, planId, method: 'courtesy' })], ['void', () => manual(teacher, 'admin.payments.void', order.id as string, { reason: 'teste' }, 1)],
      ['reviews', () => call(teacher, "public.studio_payment_reviews('list')", [])], ['resolve', () => call(teacher, "public.studio_payment_reviews('resolve','evt_x',$1)", [teacher.userId])],
      ['instalments', () => call(teacher, 'public.studio_asaas_settings(12,$1)', [teacher.userId])],
      ['export', () => reports(teacher, 'export.payments', { from: `${month}-01`, to: `${month}-02` })],
    ];
    for (const [name, attempt] of attempts) await expect(attempt(), name).rejects.toMatchObject(DENIED);
    // Nothing changed, and the owner goes on as before.
    const after = (await billing(owner, 'admin.payments', null, { limit: 20 })).items as Json[]; expect(after).toHaveLength(1); expect(after[0]).toMatchObject({ id: order.id, status: 'pending', amountCents: 3250 });
    expect(await billing(owner, 'admin.payments.confirm', order.id as string, {}, order.version as number)).toMatchObject({ status: 'paid' }); expect(await call(owner, "public.studio_payment_reviews('list')", [])).toEqual({ items: [] });
  });

  test('the month report has classes and students, without revenue nor plans; the bookings file works', async () => {
    const full = await reports(owner, 'month', { month }); expect(full).toMatchObject({ revenueCents: 3250, paymentsCount: 1 });
    const mine = await reports(teacher, 'month', { month });
    expect(Object.keys(mine).sort()).toEqual(['activeStudents', 'attendanceAbsent', 'attendancePresent', 'classesHeld', 'month', 'newStudents', 'occupancyPct', 'reservationsConfirmed']);
    for (const [name, value] of Object.entries(mine)) expect(value, name).toEqual(full[name]);
    expect(await reports(teacher, 'export.reservations', { from: `${month}-01`, to: `${month}-28` })).toHaveProperty('items');
  });

  test('as a student the teacher sees only their own plan, like anybody', async () => {
    expect((await billing(teacher, 'me.read')).payments).toEqual([]);
    expect(await call(teacher, 'public.studio_asaas_settings(null,null)', [])).toHaveProperty('cardMaxInstallments');
  });

  test('nobody calls the new functions nor reads the list from outside', async () => {
    for (const role of ['anon', 'authenticated', 'service_role'] as const) for (const sql of ['select * from app_private.staff_admins', `select app_private.staff_admin('x')`, `select app_private.sees_finance('${teacher.userId}')`, 'select app_private.finance_actor()'])
      await expect(db.as(role === 'authenticated' ? teacher : null, c => c.query(sql), role), `${role}: ${sql}`).rejects.toMatchObject({ code: '42501' });
  });
});
