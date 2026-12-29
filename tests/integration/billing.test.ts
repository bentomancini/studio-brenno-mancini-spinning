import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

const db = new TestPostgres(); let admin: Actor; let teacher: string;
const testPolicies = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const key = () => randomUUID();
const day = 86400000;
const zone = 'America/Sao_Paulo';
const localDay = (value: number) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(value));

function billing(actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null, expected: string | null = actor.userId) {
  return db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) result', [action, id, JSON.stringify(body), version, expected])).rows[0].result as Json);
}
const adminState = () => billing(admin, 'admin.read');
async function setBilling(values: Record<string, unknown>) {
  const current = (await adminState()).billing as Json;
  return billing(admin, 'admin.billing.update', null, { pixKey: current.pixKey, pixName: current.pixName, pixCity: current.pixCity, requirePlan: current.requirePlan, ...values }, current.version as number);
}
const pix = { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo' };
async function createClass(startsAt = new Date(Date.now() + 2 * day).toISOString()) {
  const bike = await db.command(admin, 'admin.bikes.create', { label: `P-${key()}`.slice(0, 40) });
  return db.command(admin, 'admin.sessions.create', { title: 'TEST plan class', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + 3600000).toISOString(), timezone: zone, capacity: 1, bikeMode: 'none', bikeIds: [bike.id], status: 'published' });
}
const reserve = (actor: Actor, session: Json) => db.command(actor, 'reserve', { sessionId: session.id }, null, key());
const error = (code: string, message: string) => ({ code, message });
async function buy(student: Actor, plan: Json) {
  const pending = await billing(student, 'me.checkout', null, { planId: plan.id });
  return billing(admin, 'admin.payments.confirm', pending.id as string, {}, pending.version as number);
}
const membership = async (student: Actor) => (await billing(student, 'me.read')).membership as Json;

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST plan instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies: testPolicies }, null, null, settings.version as number);
});
afterAll(async () => { await db.stop(); });

test('the plans follow the price table of 29/12/2026 and the plan requirement stays off', async () => {
  const state = await adminState();
  expect(state.billing).toMatchObject({ requirePlan: false, pixKey: null });
  expect((state.plans as Json[]).map(p => [p.name, p.kind, p.classCredits, p.priceCents, p.durationDays, p.bookUntilPreviousDay, p.active])).toEqual([
    ['Aula avulsa', 'credits', 1, 6500, 15, false, true],
    ['Pacote de 5 aulas', 'credits', 5, 28000, 30, false, true],
    ['Pacote de 10 aulas', 'credits', 10, 45000, 45, false, true],
    ['Pacote de 20 aulas', 'credits', 20, 70000, 90, false, true],
    ['Mensal ilimitado', 'period', null, 38990, 30, true, true],
  ]);
  const student = await db.actor('student');
  expect(await billing(student, 'me.read')).toMatchObject({ requirePlan: false, membership: { status: 'none', credits: 0, pending: null }, pix: { available: false } });
  expect(((await billing(student, 'me.read')).plans as Json[])).toHaveLength(5);
  expect((await reserve(student, await createClass())).outcome).toBe('applied');
});

test('checkout uses a time-limited launch price and snapshots it', async () => {
  const student = await db.actor('student');
  const pack = ((await adminState()).plans as Json[]).find(p => p.name === 'Pacote de 5 aulas')!;
  // Without a manual Pix key the order is still possible: the server decides if there is a way to pay (automatic Pix).
  await billing(student, 'me.payment.cancel', (await billing(student, 'me.checkout', null, { planId: pack.id })).id as string);
  await setBilling(pix);
  await expect(billing(admin, 'admin.plans.update', pack.id as string, { promoPriceCents: 30000 }, pack.version as number)).rejects.toMatchObject({ code: '23514' });
  const promo = await billing(admin, 'admin.plans.update', pack.id as string, { promoPriceCents: 13995, promoEndsAt: new Date(Date.now() + 10 * day).toISOString() }, pack.version as number);
  expect(promo).toMatchObject({ priceCents: 28000, effectivePriceCents: 13995, onPromo: true });
  const order = await billing(student, 'me.checkout', null, { planId: pack.id });
  expect(order).toMatchObject({ amountCents: 13995, listPriceCents: 28000, kind: 'credits', classCredits: 5 });
  // When the campaign ends, the official price returns by itself; the open order keeps its price.
  const ended = await billing(admin, 'admin.plans.update', pack.id as string, { promoEndsAt: new Date(Date.now() - 1000).toISOString() }, promo.version as number);
  expect(ended).toMatchObject({ effectivePriceCents: 28000, onPromo: false });
  expect((await membership(student)).pending).toMatchObject({ amountCents: 13995 });
  // Checking out again at the new price replaces the stale pending order.
  const repriced = await billing(student, 'me.checkout', null, { planId: pack.id });
  expect(repriced).toMatchObject({ amountCents: 28000 });
  expect(repriced.reference).not.toBe(order.reference);
  await billing(admin, 'admin.plans.update', pack.id as string, { promoPriceCents: null, promoEndsAt: null }, ended.version as number);
  await billing(student, 'me.payment.cancel', repriced.id as string);
});

test('checkout reuses the pending reference and isolates students and admin actions', async () => {
  await setBilling(pix);
  const plan = await billing(admin, 'admin.plans.create', null, { name: 'TEST Mensal', kind: 'period', priceCents: 15000, durationDays: 30, active: true });
  const student = await db.actor('student'); const other = await db.actor('student');
  const first = await billing(student, 'me.checkout', null, { planId: plan.id });
  expect(first).toMatchObject({ status: 'pending', amountCents: 15000, planName: 'TEST Mensal', reference: expect.stringMatching(/^SBM[A-Z0-9]{12}$/) });
  expect((await billing(student, 'me.checkout', null, { planId: plan.id })).reference).toBe(first.reference);
  await expect(billing(other, 'me.payment.cancel', first.id as string)).rejects.toMatchObject(error('PT409', 'PAYMENT_NOT_PENDING'));
  expect((await billing(other, 'me.read')).payments).toEqual([]);
  await expect(billing(student, 'admin.payments')).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
  await expect(billing(student, 'admin.payments.confirm', first.id as string, {}, first.version as number)).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
  await expect(billing(student, 'me.checkout', null, { planId: plan.id }, null, null)).rejects.toMatchObject(error('PT422', 'EXPECTED_ACTOR_REQUIRED'));
  await expect(billing(student, 'me.checkout', null, { planId: plan.id }, null, other.userId)).rejects.toMatchObject(error('PT409', 'ACTOR_CHANGED'));
  expect(await billing(student, 'me.payment.cancel', first.id as string)).toMatchObject({ status: 'cancelled' });
  await expect(billing(admin, 'admin.plans.create', null, { name: 'Sem aulas', kind: 'credits', durationDays: 30 })).rejects.toMatchObject({ code: '23514' });
});

test('unlimited plan: requirement, admin bypass, previous-day rule, early renewal and expiry', async () => {
  await setBilling({ ...pix, requirePlan: true });
  const plan = await billing(admin, 'admin.plans.create', null, { name: 'TEST Trinta', kind: 'period', priceCents: 20000, durationDays: 30, bookUntilPreviousDay: true, active: true });
  const student = await db.actor('student');
  const session = await createClass();
  expect(await reserve(student, session)).toMatchObject({ outcome: 'rejected', error: { code: 'PLAN_REQUIRED' } });
  expect((await db.read(student, 'sessions', session.id as string)).allowedActions).toEqual({ reserve: false, reasonCode: 'PLAN_REQUIRED' });
  expect((await db.command(admin, 'admin.reserve', { sessionId: session.id, studentId: student.studentId }, null, key())).outcome).toBe('applied');

  const paid = await buy(student, plan);
  expect(paid).toMatchObject({ status: 'paid', membership: { status: 'active', planName: 'TEST Trinta', bookUntilPreviousDay: true, credits: 0, pending: null } });
  const firstExpiry = Date.parse(paid.expiresAt as string);
  expect((await reserve(student, await createClass())).outcome).toBe('applied');

  // Same-day classes are refused by the previous-day rule.
  const soon = Date.now() + 15 * 60000;
  if (localDay(soon) === localDay(Date.now())) {
    expect((await reserve(student, await createClass(new Date(soon).toISOString()))).error).toEqual({ code: 'PLAN_PREVIOUS_DAY' });
  }

  const later = await createClass(new Date(firstExpiry + 5 * day).toISOString());
  expect((await reserve(student, later)).error).toEqual({ code: 'PLAN_REQUIRED' });
  const extended = await buy(student, plan);
  expect(Date.parse(extended.startsAt as string)).toBe(firstExpiry);
  expect((await reserve(student, later)).outcome).toBe('applied');

  await db.rows("update app_private.plan_payments set starts_at=now()-interval '90 days', expires_at=now()-interval '1 day' where student_id=$1 and status='paid'", [student.studentId]);
  expect((await reserve(student, await createClass())).error).toEqual({ code: 'PLAN_REQUIRED' });
  const rows = await billing(admin, 'admin.memberships') as unknown as Json[];
  expect(rows.find(row => row.studentId === student.studentId)?.membership).toMatchObject({ status: 'expired', validUntil: null, lastExpiredAt: expect.any(String) });
  await setBilling({ requirePlan: false });
});

test('class packs: each booking spends a credit, cancelling returns it, packs expire, and the unlimited plan takes priority', async () => {
  await setBilling({ ...pix, requirePlan: true });
  const pack = await billing(admin, 'admin.plans.create', null, { name: 'TEST Duas aulas', kind: 'credits', classCredits: 2, priceCents: 9000, durationDays: 10, active: true });
  const student = await db.actor('student');
  const bought = await buy(student, pack);
  expect(bought).toMatchObject({ kind: 'credits', creditsLeft: 2, membership: { status: 'active', credits: 2, validUntil: null } });
  // Packs can be used on the same day: no previous-day rule.
  const soon = await createClass(new Date(Date.now() + 15 * 60000).toISOString());
  const first = await reserve(student, soon);
  expect(first.outcome).toBe('applied');
  expect((await reserve(student, await createClass())).outcome).toBe('applied');
  expect((await membership(student)).credits).toBe(0);
  const third = await createClass();
  expect((await reserve(student, third)).error).toEqual({ code: 'PLAN_REQUIRED' });

  // Cancelling inside the window gives the credit back.
  const reservationId = (first.reference as Json).reservationId as string;
  expect((await db.command(student, 'cancel', {}, reservationId, key())).outcome).toBe('applied');
  expect((await membership(student)).credits).toBe(1);
  expect((await reserve(student, third)).outcome).toBe('applied');
  expect((await membership(student)).credits).toBe(0);

  // Admin bookings without credits pass and never go negative.
  const forced = await createClass();
  expect((await db.command(admin, 'admin.reserve', { sessionId: forced.id, studentId: student.studentId }, null, key())).outcome).toBe('applied');
  expect((await membership(student)).credits).toBe(0);

  // A class after the pack expiry cannot use it.
  const fresh = await db.actor('student');
  const freshPack = await buy(fresh, pack);
  const afterExpiry = await createClass(new Date(Date.parse(freshPack.expiresAt as string) + day).toISOString());
  expect((await reserve(fresh, afterExpiry)).error).toEqual({ code: 'PLAN_REQUIRED' });

  // With an unlimited plan too, bookings it covers do not burn pack credits.
  const monthly = await billing(admin, 'admin.plans.create', null, { name: 'TEST Ilimitado', kind: 'period', priceCents: 30000, durationDays: 30, active: true });
  await buy(fresh, monthly);
  expect((await reserve(fresh, await createClass())).outcome).toBe('applied');
  expect((await membership(fresh)).credits).toBe(2);
  const uses = await db.rows<{ n: string }>('select count(*) n from app_private.credit_uses u join app_private.plan_payments p on p.id=u.payment_id where p.student_id=$1', [fresh.studentId]);
  expect(Number(uses[0].n)).toBe(0);
  await setBilling({ requirePlan: false });
});

test('admin can reject a pending payment and list payments by status', async () => {
  const plan = await billing(admin, 'admin.plans.create', null, { name: 'TEST Rejeitar', priceCents: 5000, durationDays: 7, active: true });
  const student = await db.actor('student', { full_name: 'TEST Pagador' });
  const pending = await billing(student, 'me.checkout', null, { planId: plan.id });
  const list = await billing(admin, 'admin.payments', null, { status: 'pending' });
  expect((list.items as Json[]).find(item => item.id === pending.id)).toMatchObject({ studentName: 'TEST Pagador', amountCents: 5000 });
  await expect(billing(admin, 'admin.payments.reject', pending.id as string, {}, pending.version as number + 1)).rejects.toMatchObject(error('PT409', 'VERSION_CONFLICT'));
  expect(await billing(admin, 'admin.payments.reject', pending.id as string, {}, pending.version as number)).toMatchObject({ status: 'rejected', membership: { status: 'none' } });
  await expect(billing(admin, 'admin.payments', null, { status: 'bogus' })).rejects.toMatchObject(error('PT422', 'INVALID_INPUT'));
  const audit = await db.rows<{ action: string }>('select action from app_private.audit_events where resource_id=$1 order by id', [pending.id]);
  expect(audit.map(row => row.action)).toEqual(['payment.create', 'admin.payments.reject']);
});

test('the billing tables stay private to direct client access', async () => {
  for (const table of ['plans', 'plan_payments', 'billing_settings', 'credit_uses']) {
    await expect(db.as(admin, c => c.query(`select * from app_private.${table}`))).rejects.toMatchObject({ code: '42501' });
  }
  await expect(db.as(null, c => c.query("select public.studio_billing('me.read')"), 'anon')).rejects.toMatchObject({ code: '42501' });
});
