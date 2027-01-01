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
// The report counts in the Studio's time zone: in UTC the last evening of the month is already the next month.
const month = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7); const DENIED = { code: 'PT403', message: 'FORBIDDEN' };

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

  test('books only for a student with a valid plan or classes left (202612300001); the owners book for anybody', async () => {
    const NEEDS = 'supabase/migrations/202612300001_teacher_needs_plan.sql'; const refused = { outcome: 'rejected', error: { code: 'PLAN_REQUIRED' } };
    const plans = (await billing(owner, 'admin.read')).plans as Json[]; const idOf = (name: string) => plans.find(plan => plan.name === name)!.id as string;
    const give = (who: Actor, name: string) => manual(owner, 'admin.payments.create', null, { studentId: who.studentId, planId: idOf(name), method: 'courtesy' });
    const instructor = await db.command(owner, 'admin.instructors.create', { name: 'TEST Prof do plano' }); const bike = await db.command(owner, 'admin.bikes.create', { label: 'P-2' }); let hours = 72;
    const lesson = async (startsAt = new Date(Date.now() + (hours += 2) * 3600000)) => (await db.command(owner, 'admin.sessions.create', { title: 'TEST aula com plano', instructorId: instructor.id, startsAt: startsAt.toISOString(), endsAt: new Date(startsAt.getTime() + 1800000).toISOString(), timezone: 'America/Sao_Paulo', capacity: 1, bikeMode: 'none', bikeIds: [bike.id], status: 'published' })).id as string;
    const book = (who: Actor, sessionId: string, by = teacher) => db.command(by, 'admin.reserve', { sessionId, studentId: who.studentId }, null, randomUUID());
    const nobody = await db.actor('student', { full_name: 'TEST Sem Plano' }); const single = await db.actor('student', { full_name: 'TEST Avulsa' }); const monthly = await db.actor('student', { full_name: 'TEST Mensal' });
    // While the Studio does not ask for a plan, nothing changes.
    expect((await book(nobody, await lesson())).outcome).toBe('applied');
    await db.rows('update app_private.billing_settings set require_plan=true');
    try {
      const empty = await lesson(); expect(await book(nobody, empty)).toMatchObject(refused); expect((await db.read(owner, 'admin.reservations', null, { sessionId: empty })).items).toEqual([]);
      expect((await book(nobody, empty, owner)).outcome).toBe('applied');
      // One class: the first booking spends it, the second is refused, and cancelling gives it back.
      await give(single, 'Aula avulsa'); const first = await book(single, await lesson()); expect(first.outcome).toBe('applied'); expect(((await billing(single, 'me.read')).membership as Json).credits).toBe(0);
      const second = await lesson(); expect(await book(single, second)).toMatchObject(refused);
      expect((await db.command(teacher, 'admin.cancel', {}, (first.reference as Json).reservationId as string, randomUUID())).outcome).toBe('applied'); expect((await book(single, second)).outcome).toBe('applied');
      // An expired plan is no plan.
      const late = await db.actor('student', { full_name: 'TEST Vencido' }); const old = await give(late, 'Mensal ilimitado'); await db.rows("update app_private.plan_payments set starts_at=now()-interval '40 days', expires_at=now()-interval '1 day' where id=$1", [old.id]); expect(await book(late, await lesson())).toMatchObject(refused);
      // The monthly plan: any day, also today, when the student can no longer book.
      await give(monthly, 'Mensal ilimitado'); expect((await book(monthly, await lesson())).outcome).toBe('applied');
      const soon = new Date(Date.now() + 1200000); const day = (date: Date) => date.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      if (day(soon) === day(new Date())) { const today = await lesson(soon); expect(await db.command(monthly, 'reserve', { sessionId: today }, null, randomUUID())).toMatchObject({ outcome: 'rejected', error: { code: 'PLAN_PREVIOUS_DAY' } }); expect((await book(monthly, today)).outcome).toBe('applied'); }
      // Classes received from somebody count, one by one.
      const family = await db.actor('student', { full_name: 'TEST Familia' }); const pack = await give(monthly, 'Pacote de 20 aulas'); const email = (await db.rows<{ email: string }>('select email from auth.users where id=$1', [family.userId]))[0].email;
      expect(await book(family, await lesson())).toMatchObject(refused);
      await call(monthly, "public.studio_credits('share',$1::jsonb,$2,$3)", [JSON.stringify({ paymentId: pack.id, email, credits: 1 }), randomUUID(), monthly.userId]);
      expect((await book(family, await lesson())).outcome).toBe('applied'); expect(await book(family, await lesson())).toMatchObject(refused);
      // Running the file again changes nothing.
      await db.dba(async c => { await c.query(readFileSync(NEEDS, 'utf8')); await c.query(readFileSync(NEEDS, 'utf8')); }); expect(await book(nobody, await lesson())).toMatchObject(refused); expect((await book(nobody, await lesson(), owner)).outcome).toBe('applied');
    } finally { await db.rows('update app_private.billing_settings set require_plan=false'); }
  });

  test('nobody calls the new functions nor reads the list from outside', async () => {
    for (const role of ['anon', 'authenticated', 'service_role'] as const) for (const sql of ['select * from app_private.staff_admins', `select app_private.staff_admin('x')`, `select app_private.sees_finance('${teacher.userId}')`, 'select app_private.finance_actor()'])
      await expect(db.as(role === 'authenticated' ? teacher : null, c => c.query(sql), role), `${role}: ${sql}`).rejects.toMatchObject({ code: '42501' });
  });
});
