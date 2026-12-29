import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';
import { paymentsCsv, reservationsCsv } from '@/lib/server/billing-extra';

// Migration 202612110001: manual payments, undo, reports, public info, consent and LGPD.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID();
const hour = 3600000; const day = 86400000;
const policies = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const error = (code: string, message: string) => ({ code, message });

const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null) =>
  db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) r', [action, id, JSON.stringify(body), version, actor.userId])).rows[0].r as Json);
const payments = (actor: Actor, action: string, id: string | null, body: unknown, paymentKey: string | null = null, version: number | null = null, expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_payments_admin($1,$2,$3::jsonb,$4,$5,$6) r', [action, id, JSON.stringify(body), paymentKey, version, expected])).rows[0].r as Json);
const pay = (student: string, plan: Json, method: string, extra: Json = {}, paymentKey = key()) =>
  payments(admin, 'admin.payments.create', null, { studentId: student, planId: plan.id, method, ...extra }, paymentKey);
const voidPayment = (payment: Json, reason = 'Lançado errado', actor = admin) => payments(actor, 'admin.payments.void', payment.id as string, { reason }, null, payment.version as number);
const reports = (actor: Actor, action: string, body: unknown) =>
  db.as(actor, async c => (await c.query('select public.studio_reports($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json);
const privacy = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null, expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_privacy($1,$2,$3::jsonb,$4,$5) r', [action, id, JSON.stringify(body), version, expected])).rows[0].r as Json);
const publicInfo = () => db.as(null, async c => (await c.query('select public.studio_public_info() r')).rows[0].r as Json, 'anon');

async function plan(name: string, kind: 'period' | 'credits', priceCents: number, classCredits?: number) {
  return billing(admin, 'admin.plans.create', null, { name, kind, priceCents, durationDays: 30, active: true, ...(classCredits ? { classCredits } : {}) });
}
async function setRequirePlan(requirePlan: boolean) {
  const current = (await billing(admin, 'admin.read')).billing as Json;
  await billing(admin, 'admin.billing.update', null, { pixKey: current.pixKey, pixName: current.pixName, pixCity: current.pixCity, requirePlan }, current.version as number);
}
async function createClass(startsInMs: number, capacity = 2, title = 'TEST report class', status = 'published') {
  const bikes = await Promise.all(Array.from({ length: capacity }, () => db.command(admin, 'admin.bikes.create', { label: `R-${key()}`.slice(0, 40) })));
  const startsAt = new Date(Date.now() + startsInMs).toISOString();
  return db.command(admin, 'admin.sessions.create', { title, instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + hour).toISOString(),
    timezone: 'America/Sao_Paulo', capacity, bikeMode: 'none', bikeIds: bikes.map(b => b.id), status });
}
async function adminReserve(studentId: string, session: Json) {
  const result = await db.command(admin, 'admin.reserve', { sessionId: session.id, studentId }, null, key());
  expect(result.outcome).toBe('applied');
  return result.resource as Json;
}
const preRegistered = async (fullName: string, extra: Json = {}) => (await db.command(admin, 'admin.students.create', { fullName, ...extra })).id as string;
const membershipOf = async (studentId: string) => ((await billing(admin, 'admin.memberships') as unknown as Json[]).find(row => row.studentId === studentId)!.membership) as Json;
// Moves a class to an absolute instant (e.g. a past month), keeping its duration.
const moveClass = (sessionId: string, startsAt: string) =>
  db.rows("update app_private.class_sessions set starts_at=$2::timestamptz, ends_at=$2::timestamptz+interval '1 hour' where id=$1", [sessionId, startsAt]);
const movePayment = (paymentId: string, decidedAt: string) =>
  db.rows("update app_private.plan_payments set decided_at=$2::timestamptz, starts_at=$2::timestamptz, expires_at=$2::timestamptz+interval '30 days' where id=$1", [paymentId, decidedAt]);

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST report instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies }, null, null, settings.version as number);
});
afterAll(async () => { await db.stop(); });

describe('manual payments', () => {
  test('a student without login gets a paid pack and the admin can book it with the plan requirement on', async () => {
    const pack = await plan('TEST Manual 2 aulas', 'credits', 9000, 2);
    const studentId = await preRegistered('TEST Sem Login');
    await setRequirePlan(true);
    const paymentKey = key();
    const paid = await pay(studentId, pack, 'pix', { note: '  pagou na recepção  ' }, paymentKey);
    expect(paid).toMatchObject({ status: 'paid', method: 'pix', amountCents: 9000, listPriceCents: 9000, note: 'pagou na recepção', creditsLeft: 2,
      studentName: 'TEST Sem Login', voidedAt: null, voidReason: null, reference: expect.stringMatching(/^MAN[A-Z0-9]{12}$/), membership: { status: 'active', credits: 2 } });
    expect(paid.startsAt).toEqual(expect.any(String)); expect(new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(paid.expiresAt as string)))
      .toBe(`${new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.parse(paid.startsAt as string) + 30 * day))} 23:59:59`);
    // Same key, same intent: same payment. Same key, other intent: conflict. No key: refused.
    expect((await pay(studentId, pack, 'pix', { note: 'pagou na recepção' }, paymentKey)).id).toBe(paid.id);
    await expect(pay(studentId, pack, 'pix', {}, paymentKey)).rejects.toMatchObject(error('PT409', 'IDEMPOTENCY_CONFLICT'));
    await expect(payments(admin, 'admin.payments.create', null, { studentId, planId: pack.id, method: 'pix' }, null)).rejects.toMatchObject(error('PT422', 'IDEMPOTENCY_KEY_REQUIRED'));
    expect(Number((await db.rows<{ n: string }>("select count(*) n from app_private.plan_payments where student_id=$1", [studentId]))[0].n)).toBe(1);

    const session = await createClass(2 * day);
    const reservation = await adminReserve(studentId, session);
    expect((await membershipOf(studentId)).credits).toBe(1);
    expect(await db.rows('select payment_id from app_private.credit_uses where reservation_id=$1', [reservation.id])).toEqual([{ payment_id: paid.id }]);
    await setRequirePlan(false);
  });

  test('courtesy is always 0, validation and permissions', async () => {
    const monthly = await plan('TEST Manual Mensal', 'period', 15000);
    const studentId = await preRegistered('TEST Cortesia');
    const courtesy = await pay(studentId, monthly, 'courtesy', { amountCents: 15000 });
    expect(courtesy).toMatchObject({ method: 'courtesy', amountCents: 0, listPriceCents: 15000, status: 'paid', membership: { status: 'active' } });
    // Another unlimited plan paid early extends the current one (same rule as confirm).
    const card = await pay(studentId, monthly, 'pix', { amountCents: 16000 });
    expect(card).toMatchObject({ amountCents: 16000, listPriceCents: 16000 });
    expect(card.startsAt).toBe(courtesy.expiresAt);
    const student = await db.actor('student');
    await expect(payments(student, 'admin.payments.create', null, { studentId, planId: monthly.id, method: 'pix' }, key())).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
    await expect(payments(admin, 'admin.payments.create', null, { studentId, planId: monthly.id, method: 'pix' }, key(), null, null)).rejects.toMatchObject(error('PT422', 'EXPECTED_ACTOR_REQUIRED'));
    await expect(pay(studentId, monthly, 'boleto')).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
    await expect(pay(studentId, monthly, 'pix', { amountCents: -1 })).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
    await expect(pay(studentId, monthly, 'pix', { note: 'x'.repeat(201) })).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
    await expect(pay(studentId, monthly, 'pix', { extra: true })).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
    await expect(pay(randomUUID(), monthly, 'pix')).rejects.toMatchObject(error('PT404', 'NOT_FOUND'));
    await expect(pay(studentId, { id: randomUUID() }, 'pix')).rejects.toMatchObject(error('PT409', 'PLAN_UNAVAILABLE'));
    const archived = await db.command(admin, 'admin.students.create', { fullName: 'TEST Arquivado' });
    await db.command(admin, 'admin.students.archive', {}, archived.id as string, null, archived.version as number);
    await expect(pay(archived.id as string, monthly, 'pix')).rejects.toMatchObject(error('PT409', 'STUDENT_INACTIVE'));
  });

  test('a manual payment closes the open Pix order of the same plan', async () => {
    const current = (await billing(admin, 'admin.read')).billing as Json;
    await billing(admin, 'admin.billing.update', null, { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo', requirePlan: false }, current.version as number);
    const monthly = await plan('TEST Pix e dinheiro', 'period', 12000);
    const student = await db.actor('student');
    const order = await billing(student, 'me.checkout', null, { planId: monthly.id });
    await pay(student.studentId, monthly, 'pix');
    expect((await db.rows<{ status: string }>('select status from app_private.plan_payments where id=$1', [order.id]))[0].status).toBe('cancelled');
    expect((await billing(student, 'me.read')).membership).toMatchObject({ status: 'active', pending: null });
  });
});

describe('undo (void)', () => {
  test('a pack in use by a class not ended is refused; after cancelling it can be voided and stops counting', async () => {
    const pack = await plan('TEST Desfazer pacote', 'credits', 8000, 3);
    const studentId = await preRegistered('TEST Desfazer');
    const paid = await pay(studentId, pack, 'pix');
    const future = await createClass(3 * day);
    const reservation = await adminReserve(studentId, future);
    await expect(voidPayment(paid)).rejects.toMatchObject(error('PT409', 'PAYMENT_IN_USE'));
    await expect(voidPayment(paid, 'ok')).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
    const student = await db.actor('student');
    await expect(voidPayment(paid, 'Lançado errado', student)).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
    await expect(payments(admin, 'admin.payments.void', paid.id as string, { reason: 'Lançado errado' }, null, (paid.version as number) + 1)).rejects.toMatchObject(error('PT409', 'VERSION_CONFLICT'));
    expect((await db.command(admin, 'admin.cancel', {}, reservation.id as string, key())).outcome).toBe('applied');
    const voided = await voidPayment(paid, '  Pix não caiu  ');
    expect(voided).toMatchObject({ status: 'voided', voidReason: 'Pix não caiu', voidedAt: expect.any(String), creditsLeft: null, studentName: 'TEST Desfazer', membership: { credits: 0 } });
    expect(voided.startsAt).toBe(paid.startsAt);
    await expect(voidPayment(voided)).rejects.toMatchObject(error('PT409', 'PAYMENT_NOT_PAID'));
    // Admin listing filters voided payments.
    const list = await billing(admin, 'admin.payments', null, { status: 'voided' });
    expect((list.items as Json[]).map(i => i.id)).toContain(paid.id);
  });

  test('credits used in classes that already ended do not block; an unlimited plan can always be voided', async () => {
    const pack = await plan('TEST Desfazer usado', 'credits', 8000, 3);
    const studentId = await preRegistered('TEST Desfazer passado');
    const paid = await pay(studentId, pack, 'pix');
    const session = await createClass(2 * day);
    const reservation = await adminReserve(studentId, session);
    await moveClass(session.id as string, new Date(Date.now() - 3 * hour).toISOString());
    expect(await voidPayment(paid)).toMatchObject({ status: 'voided' });
    // The past reservation stays as it was.
    expect((await db.rows<{ status: string }>('select status from app_private.reservations where id=$1', [reservation.id]))[0].status).toBe('confirmed');

    const monthly = await plan('TEST Desfazer mensal', 'period', 9000);
    const other = await preRegistered('TEST Desfazer mensal');
    const period = await pay(other, monthly, 'pix');
    const booked = await adminReserve(other, await createClass(day));
    expect(await voidPayment(period)).toMatchObject({ status: 'voided', membership: { status: 'none' } });
    expect((await db.rows<{ status: string }>('select status from app_private.reservations where id=$1', [booked.id]))[0].status).toBe('confirmed');
  });
});

describe('reports and export', () => {
  test('the month report adds up a scenario in America/Sao_Paulo time', async () => {
    const pack = await plan('TEST Relatório pacote', 'credits', 10000, 5);
    const monthly = await plan('TEST Relatório mensal', 'period', 20000);
    const s1 = await preRegistered('TEST José; "Zé" Ação', { phone: '(19) 99999-0000' });
    const s2 = await preRegistered('TEST Relatório Dois');
    await db.rows("update app_private.students set created_at='2026-03-10T15:00:00Z' where id = any($1::uuid[])", [[s1, s2]]);
    const p1 = await pay(s1, pack, 'pix', { amountCents: 10000, note: '=1+1; ação "x"' });
    const p2 = await pay(s2, monthly, 'pix', { amountCents: 20000 });
    const p3 = await pay(s1, monthly, 'courtesy');
    const p4 = await pay(s2, pack, 'pix', { amountCents: 5000 });
    const p5 = await pay(s2, pack, 'pix', { amountCents: 3000 });
    const p6 = await pay(s1, pack, 'pix', { amountCents: 7000 });
    await movePayment(p1.id as string, '2026-03-05T13:00:00Z');
    await movePayment(p2.id as string, '2026-03-06T13:00:00Z');
    await movePayment(p3.id as string, '2026-03-07T13:00:00Z');
    await movePayment(p4.id as string, '2026-03-08T13:00:00Z');
    await voidPayment(p4);
    await movePayment(p5.id as string, '2026-04-01T02:30:00Z'); // 31/03 23:30 in Sao Paulo: March.
    await movePayment(p6.id as string, '2026-03-01T02:30:00Z'); // 28/02 23:30 in Sao Paulo: February.

    const c1 = await createClass(4 * day, 2, 'TEST Março A'); const c2 = await createClass(5 * day, 4, 'TEST Março B');
    const c3 = await createClass(6 * day, 2, 'TEST Março cancelada');
    const r1 = await adminReserve(s1, c1); const r2 = await adminReserve(s2, c1); const r3 = await adminReserve(s1, c2);
    await adminReserve(s2, c3);
    // Attendance only after the class starts (202612200001): move the classes to March first.
    await moveClass(c1.id as string, '2026-03-14T21:00:00Z'); await moveClass(c2.id as string, '2026-03-21T21:00:00Z');
    for (const [reservation, status] of [[r1, 'present'], [r2, 'absent'], [r3, 'present']] as const) {
      await db.command(admin, 'admin.attendance.mark', { status }, reservation.id as string, null, reservation.version as number);
    }
    await db.command(admin, 'admin.sessions.archive', {}, c3.id as string, null, c3.version as number);
    await moveClass(c3.id as string, '2026-03-28T21:00:00Z');

    const report = await reports(admin, 'month', { month: '2026-03' });
    expect(report).toEqual({
      month: '2026-03', revenueCents: 33000, revenueByMethod: { pix: 33000, cash: 0, card: 0, boleto: 0, courtesy: 0, other: 0 },
      paymentsCount: 4, courtesyCount: 1, activeStudents: 2, newStudents: 2, classesHeld: 2, reservationsConfirmed: 3,
      attendancePresent: 2, attendanceAbsent: 1, occupancyPct: 62.5, expiringNext7Days: expect.any(Array),
    });
    expect(await reports(admin, 'month', { month: '2026-02' })).toMatchObject({ revenueCents: 7000, paymentsCount: 1, revenueByMethod: { pix: 7000 } });

    // Export: same period, CSV built by the BFF formatter.
    const exported = (await reports(admin, 'export.payments', { from: '2026-03-01', to: '2026-03-31' })).items as Json[];
    expect(exported.map(item => [item.date, item.method, item.status, item.amountCents])).toEqual([
      ['05/03/2026', 'pix', 'paid', 10000], ['06/03/2026', 'pix', 'paid', 20000], ['07/03/2026', 'courtesy', 'paid', 0],
      ['08/03/2026', 'pix', 'voided', 5000], ['31/03/2026', 'pix', 'paid', 3000],
    ]);
    const csv = paymentsCsv(exported as never);
    expect(csv.startsWith('\uFEFFdata;aluno;plano;forma;valor;status;referencia;observacao\r\n')).toBe(true);
    expect(csv).toContain(`05/03/2026;"TEST José; ""Zé"" Ação";TEST Relatório pacote;Pix;100,00;Pago;${p1.reference};"'=1+1; ação ""x"""\r\n`);
    expect(csv).toContain(';Pix;50,00;Desfeito;');
    const rows = (await reports(admin, 'export.reservations', { from: '2026-03-01', to: '2026-03-31' })).items as Json[];
    expect(rows.filter(r => String(r.title).startsWith('TEST Março')).map(r => [r.date, r.time, r.title, r.status, r.attendance])).toEqual([
      ['14/03/2026', '18:00', 'TEST Março A', 'confirmed', 'present'], ['14/03/2026', '18:00', 'TEST Março A', 'confirmed', 'absent'],
      ['21/03/2026', '18:00', 'TEST Março B', 'confirmed', 'present'], ['28/03/2026', '18:00', 'TEST Março cancelada', 'cancelled', 'unmarked'],
    ]);
    expect(reservationsCsv(rows as never)).toContain('14/03/2026;18:00;TEST Março A;"TEST José; ""Zé"" Ação";;Confirmada;Presente\r\n');

    for (const body of [{ from: '2026-03-31', to: '2026-03-01' }, { from: '2025-01-01', to: '2026-01-02' }, { from: '2026-02-30', to: '2026-03-01' }, { from: '2026-03-01' }]) {
      await expect(reports(admin, 'export.payments', body)).rejects.toMatchObject({ code: expect.stringMatching(/^(PT422|22008)$/) });
    }
    expect((await reports(admin, 'export.payments', { from: '2025-01-01', to: '2026-01-01' })).items).toEqual(expect.any(Array)); // 366 days
    await expect(reports(admin, 'month', { month: '2026-13' })).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
    const student = await db.actor('student');
    await expect(reports(student, 'month', { month: '2026-03' })).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
    await expect(reports(student, 'export.payments', { from: '2026-03-01', to: '2026-03-31' })).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
  });

  test('plans expiring in 7 days are listed once, unless the student already has a longer plan', async () => {
    const pack = await plan('TEST Vencendo', 'credits', 5000, 4);
    const ending = await preRegistered('TEST Vence logo', { phone: '19 98888-7777' });
    const renewed = await preRegistered('TEST Já renovou');
    const a = await pay(ending, pack, 'pix'); const b = await pay(renewed, pack, 'pix'); await pay(renewed, pack, 'pix');
    await db.rows("update app_private.plan_payments set expires_at=now()+interval '3 days' where id = any($1::uuid[])", [[a.id, b.id]]);
    const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(new Date());
    const list = (await reports(admin, 'month', { month })).expiringNext7Days as Json[];
    expect(list.filter(item => item.studentId === ending)).toEqual([{ studentId: ending, studentName: 'TEST Vence logo', phone: '19 98888-7777', planName: 'TEST Vencendo', expiresAt: expect.any(String), creditsLeft: 4 }]);
    expect(list.some(item => item.studentId === renewed)).toBe(false);
  });
});

describe('public info', () => {
  test('anon reads rules, active plans and published classes of the next 7 days, with no personal data', async () => {
    const studentId = await preRegistered('TEST Pessoa Secreta', { contactEmail: 'segredo@example.invalid', phone: '19 90000-1111' });
    const session = await createClass(2 * day, 3, 'TEST Pública');
    await adminReserve(studentId, session);
    const draft = await createClass(2 * day, 3, 'TEST Rascunho', 'draft');
    const far = await createClass(9 * day, 3, 'TEST Longe');
    const hidden = await billing(admin, 'admin.plans.create', null, { name: 'TEST Inativo', priceCents: 1000, durationDays: 10, active: false });
    const info = await publicInfo();
    expect(info.policies).toEqual({ bookingMinNoticeMinutes: null, bookingMaxAdvanceMinutes: null, cancellationMinNoticeMinutes: null, maxActiveReservations: null, requirePlan: false });
    const classes = info.nextClasses as Json[];
    expect(classes.find(c => c.id === session.id)).toEqual({ id: session.id, startsAt: expect.any(String), endsAt: expect.any(String), timezone: 'America/Sao_Paulo', title: 'TEST Pública', instructorName: 'TEST report instructor', capacity: 3, available: 2 });
    expect(classes.some(c => c.id === draft.id || c.id === far.id)).toBe(false);
    const plans = info.plans as Json[];
    expect(plans.find(p => p.name === 'Pacote de 5 aulas')).toEqual({ id: expect.any(String), name: 'Pacote de 5 aulas', description: expect.any(String), kind: 'credits', classCredits: 5, durationDays: 30, priceCents: 28000, promoPriceCents: null });
    expect(plans.some(p => p.id === hidden.id)).toBe(false);
    const text = JSON.stringify(info);
    for (const secret of ['TEST Pessoa Secreta', 'segredo@example.invalid', '90000-1111', studentId, '@example.invalid']) expect(text).not.toContain(secret);
    // anon may call nothing else.
    for (const sql of ["select public.studio_reports('month','{}')", "select public.studio_privacy('me.export')", "select public.studio_payments_admin('admin.payments.create')"]) {
      await expect(db.as(null, c => c.query(sql), 'anon')).rejects.toMatchObject({ code: '42501' });
    }
  });
});

describe('migration', () => {
  test('can be applied again without changing the rules (single consent trigger, named checks)', async () => {
    await db.dba(async c => c.query(await readFile(resolve('supabase/migrations/202612110001_payments_reports_privacy.sql'), 'utf8')));
    // 202612110003 (só Pix) restringe o que a 0001 recria: reaplicar sempre nesta ordem.
    await db.dba(async c => c.query(await readFile(resolve('supabase/migrations/202612110003_only_pix_payments.sql'), 'utf8')));
    expect(await db.rows("select tgname from pg_trigger where tgrelid='auth.users'::regclass and not tgisinternal order by tgname"))
      .toEqual([{ tgname: 'studio_auth_user_created' }, { tgname: 'studio_auth_user_terms' }]);
    const checks = await db.rows<{ conname: string }>("select conname from pg_constraint where conrelid='app_private.plan_payments'::regclass and contype='c' and conname like 'plan_payments\\_%\\_valid' order by conname");
    expect(checks.map(row => row.conname)).toEqual(['plan_payments_amount_valid', 'plan_payments_key_valid', 'plan_payments_list_price_valid', 'plan_payments_method_valid',
      'plan_payments_note_valid', 'plan_payments_period_valid', 'plan_payments_provider_payment_valid', 'plan_payments_status_valid', 'plan_payments_void_valid']);
    const studentId = await preRegistered('TEST Depois de reaplicar');
    const monthly = await plan('TEST Reaplicar', 'period', 1000);
    expect(await pay(studentId, monthly, 'courtesy')).toMatchObject({ status: 'paid', amountCents: 0 });
    await expect(db.rows("update app_private.plan_payments set amount_cents=5 where student_id=$1", [studentId])).rejects.toMatchObject({ code: '23514' });
  });
});

describe('consent and LGPD', () => {
  test('sign-up consent is recorded by the trigger; existing accounts accept later', async () => {
    const signed = await db.actor('student', { full_name: 'TEST Aceitou', terms_version: '2026-12-11' });
    const rows = await db.rows<{ terms_version: string; terms_accepted_at: Date }>('select terms_version, terms_accepted_at from app_private.profiles where id=$1', [signed.userId]);
    expect(rows[0].terms_version).toBe('2026-12-11'); expect(rows[0].terms_accepted_at).toBeInstanceOf(Date);
    const bogus = await db.actor('student', { terms_version: "2026-12-11'; drop table x; --" });
    expect(await privacy(bogus, 'me.terms')).toEqual({ termsVersion: null, termsAcceptedAt: null });
    const old = await db.actor('student');
    expect(await privacy(old, 'me.terms')).toEqual({ termsVersion: null, termsAcceptedAt: null });
    await expect(privacy(old, 'me.terms.accept', null, { termsVersion: '2026-12-11' }, null, null)).rejects.toMatchObject(error('PT422', 'EXPECTED_ACTOR_REQUIRED'));
    await expect(privacy(old, 'me.terms.accept', null, { termsVersion: 'ontem' })).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
    const accepted = await privacy(old, 'me.terms.accept', null, { termsVersion: '2026-12-11' });
    expect(accepted).toMatchObject({ termsVersion: '2026-12-11', termsAcceptedAt: expect.any(String) });
    expect(await privacy(old, 'me.terms.accept', null, { termsVersion: '2026-12-11' })).toEqual(accepted);
  });

  test('me.export returns only the caller data', async () => {
    const mine = await db.actor('student', { full_name: 'TEST Meus Dados' });
    const other = await db.actor('student', { full_name: 'TEST Outra Pessoa' });
    const pack = await plan('TEST Export pacote', 'credits', 6000, 2);
    await pay(mine.studentId, pack, 'pix', { note: 'nota minha' }); await pay(other.studentId, pack, 'pix', { note: 'nota alheia' });
    const session = await createClass(day, 3, 'TEST Export aula');
    await adminReserve(mine.studentId, session); await adminReserve(other.studentId, session);
    const data = await privacy(mine, 'me.export');
    expect(data).toMatchObject({ format: 'studio-meus-dados/1', account: { userId: mine.userId, email: `test-${mine.userId}@example.invalid`, fullName: 'TEST Meus Dados', role: 'student' },
      student: { id: mine.studentId }, pushDevices: [] });
    expect((data.payments as Json[]).map(p => p.note)).toEqual(['nota minha']);
    expect((data.reservations as Json[]).map(r => [r.classTitle, r.status, r.attendance])).toEqual([['TEST Export aula', 'confirmed', 'unmarked']]);
    const text = JSON.stringify(data);
    for (const leak of ['TEST Outra Pessoa', other.userId, other.studentId, 'nota alheia']) expect(text).not.toContain(leak);
  });

  test('anonymization removes personal data, blocks the account and keeps payments and past reservations', async () => {
    const target = await db.actor('student', { full_name: 'TEST Apagar' });
    await db.command(admin, 'admin.students.update', { phone: '19 97777-0000' }, target.studentId, null, (await db.read(admin, 'admin.students', target.studentId)).version as number);
    const pack = await plan('TEST LGPD pacote', 'credits', 7000, 3);
    const paid = await pay(target.studentId, pack, 'pix');
    const past = await createClass(2 * day, 3, 'TEST LGPD passada'); const future = await createClass(3 * day, 3, 'TEST LGPD futura');
    const pastReservation = await adminReserve(target.studentId, past); const futureReservation = await adminReserve(target.studentId, future);
    await moveClass(past.id as string, new Date(Date.now() - 5 * hour).toISOString());
    await db.rows("insert into app_private.push_subscriptions(user_id,endpoint,p256dh,auth) values($1,$2,$3,$4)",
      [target.userId, `https://fcm.googleapis.com/fcm/send/test-${key()}`, Buffer.alloc(65, 4).toString('base64url'), Buffer.alloc(16, 7).toString('base64url')]);
    const before = await db.read(admin, 'admin.students', target.studentId);

    const student = await db.actor('student');
    await expect(privacy(student, 'admin.students.anonymize', target.studentId, { confirm: 'ANONIMIZAR' }, before.version as number)).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
    await expect(privacy(admin, 'admin.students.anonymize', target.studentId, { confirm: 'anonimizar' }, before.version as number)).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
    await expect(privacy(admin, 'admin.students.anonymize', target.studentId, { confirm: 'ANONIMIZAR' }, (before.version as number) + 1)).rejects.toMatchObject(error('PT409', 'VERSION_CONFLICT'));
    await expect(privacy(admin, 'admin.students.anonymize', admin.studentId, { confirm: 'ANONIMIZAR' }, 1)).rejects.toMatchObject(error('PT409', 'CANNOT_ANONYMIZE_SELF'));
    const otherAdmin = await db.actor('admin');
    await expect(privacy(admin, 'admin.students.anonymize', otherAdmin.studentId, { confirm: 'ANONIMIZAR' }, 1)).rejects.toMatchObject(error('PT409', 'CANNOT_ANONYMIZE_ADMIN'));

    const result = await privacy(admin, 'admin.students.anonymize', target.studentId, { confirm: 'ANONIMIZAR' }, before.version as number);
    expect(result).toEqual({ anonymized: true, accounts: [target.userId] });
    expect(await db.read(admin, 'admin.students', target.studentId)).toMatchObject({ fullName: 'Aluno removido', contactEmail: null, phone: null, archivedAt: expect.any(String) });
    expect((await db.rows<Json>('select full_name, phone, active from app_private.profiles where id=$1', [target.userId]))[0]).toEqual({ full_name: 'Aluno removido', phone: null, active: false });
    expect(await db.rows('select 1 from app_private.push_subscriptions where user_id=$1', [target.userId])).toEqual([]);
    expect((await db.rows<{ status: string; amount_cents: number }>('select status, amount_cents from app_private.plan_payments where id=$1', [paid.id]))[0]).toEqual({ status: 'paid', amount_cents: 7000 });
    const statuses = await db.rows<{ id: string; status: string }>('select id, status from app_private.reservations where id = any($1::uuid[])', [[pastReservation.id, futureReservation.id]]);
    expect(Object.fromEntries(statuses.map(r => [r.id, r.status]))).toEqual({ [pastReservation.id as string]: 'confirmed', [futureReservation.id as string]: 'cancelled' });
    await expect(db.read(target, 'me')).rejects.toMatchObject({ code: expect.stringMatching(/^PT40[13]$/) });
    // Retried after an Auth failure: still answers with the accounts, whatever the version.
    expect(await privacy(admin, 'admin.students.anonymize', target.studentId, { confirm: 'ANONIMIZAR' }, 1)).toEqual({ anonymized: true, accounts: [target.userId] });
    // No personal data left in the records the Studio keeps.
    const kept = JSON.stringify(await db.rows('select s.*, p.full_name pname, p.phone pphone from app_private.students s left join app_private.profiles p on p.id=s.user_id where s.id=$1', [target.studentId]));
    for (const leak of ['TEST Apagar', '97777-0000']) expect(kept).not.toContain(leak);
  });
});

test('somente Pix e cortesia: o banco recusa dinheiro, cartão e outro', async () => {
  const [definition] = await db.rows<{ d: string }>("select pg_get_constraintdef(oid) d from pg_constraint where conname = 'plan_payments_method_valid'");
  expect(definition.d).toContain('pix'); expect(definition.d).toContain('courtesy');
  for (const method of ['cash', 'card', 'other']) expect(definition.d).not.toContain(method);
});