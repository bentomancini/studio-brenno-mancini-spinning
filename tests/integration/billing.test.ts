import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

const db = new TestPostgres(); let admin: Actor; let teacher: string;
const testPolicies = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const key = () => randomUUID();
const day = 86400000;

function billing(actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null, expected: string | null = actor.userId) {
  return db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) result', [action, id, JSON.stringify(body), version, expected])).rows[0].result as Json);
}
async function adminState() { return billing(admin, 'admin.read'); }
async function setBilling(values: Record<string, unknown>) {
  const current = (await adminState()).billing as Json;
  return billing(admin, 'admin.billing.update', null, { pixKey: current.pixKey, pixName: current.pixName, pixCity: current.pixCity, requirePlan: current.requirePlan, ...values }, current.version as number);
}
async function createClass(startsAt = new Date(Date.now() + 2 * day).toISOString()) {
  const bike = await db.command(admin, 'admin.bikes.create', { label: `P-${key()}`.slice(0, 40) });
  return db.command(admin, 'admin.sessions.create', { title: 'TEST plan class', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + 3600000).toISOString(), timezone: 'America/Sao_Paulo', capacity: 1, bikeMode: 'none', bikeIds: [bike.id], status: 'published' });
}
const reserve = (actor: Actor, session: Json) => db.command(actor, 'reserve', { sessionId: session.id }, null, key());
const error = (code: string, message: string) => ({ code, message });

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST plan instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies: testPolicies }, null, null, settings.version as number);
});
afterAll(async () => { await db.stop(); });

test('seeds three unpriced, inactive plans and keeps the plan requirement off', async () => {
  const state = await adminState();
  expect(state.billing).toMatchObject({ requirePlan: false, pixKey: null });
  expect((state.plans as Json[]).map(plan => [plan.name, plan.priceCents, plan.active])).toEqual([['Plano 1', null, false], ['Plano 2', null, false], ['Plano 3', null, false]]);
  const student = await db.actor('student');
  const mine = await billing(student, 'me.read');
  expect(mine).toMatchObject({ requirePlan: false, plans: [], membership: { status: 'none', validUntil: null, pending: null }, pix: { available: false } });
  // Without the requirement, a student without a plan still books normally.
  expect((await reserve(student, await createClass())).outcome).toBe('applied');
});

test('an unpriced plan cannot be activated or bought, and checkout needs a configured Pix key', async () => {
  const plan = ((await adminState()).plans as Json[])[0];
  await expect(billing(admin, 'admin.plans.update', plan.id as string, { active: true }, plan.version as number)).rejects.toMatchObject({ code: '23514' });
  const student = await db.actor('student');
  await expect(billing(student, 'me.checkout', null, { planId: plan.id })).rejects.toMatchObject(error('PT409', 'PIX_UNCONFIGURED'));
  await setBilling({ pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo' });
  await expect(billing(student, 'me.checkout', null, { planId: plan.id })).rejects.toMatchObject(error('PT409', 'PLAN_UNAVAILABLE'));
});

test('checkout reuses the same pending Pix reference and isolates students and admin actions', async () => {
  await setBilling({ pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo' });
  const plan = await billing(admin, 'admin.plans.create', null, { name: 'TEST Mensal', priceCents: 15000, durationDays: 30, active: true });
  const student = await db.actor('student'); const other = await db.actor('student');
  const first = await billing(student, 'me.checkout', null, { planId: plan.id });
  expect(first).toMatchObject({ status: 'pending', amountCents: 15000, planName: 'TEST Mensal', reference: expect.stringMatching(/^SBM[A-Z0-9]{12}$/) });
  expect((await billing(student, 'me.checkout', null, { planId: plan.id })).reference).toBe(first.reference);
  // A plan edit after checkout never changes the amount already shown in the Pix code.
  await billing(admin, 'admin.plans.update', plan.id as string, { priceCents: 99900 }, plan.version as number);
  expect((await billing(student, 'me.read')).membership).toMatchObject({ pending: { id: first.id, amountCents: 15000 } });
  await expect(billing(other, 'me.payment.cancel', first.id as string)).rejects.toMatchObject(error('PT409', 'PAYMENT_NOT_PENDING'));
  expect((await billing(other, 'me.read')).payments).toEqual([]);
  await expect(billing(student, 'admin.payments')).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
  await expect(billing(student, 'admin.payments.confirm', first.id as string, {}, first.version as number)).rejects.toMatchObject(error('PT403', 'FORBIDDEN'));
  await expect(billing(student, 'me.checkout', null, { planId: plan.id }, null, null)).rejects.toMatchObject(error('PT422', 'EXPECTED_ACTOR_REQUIRED'));
  await expect(billing(student, 'me.checkout', null, { planId: plan.id }, null, other.userId)).rejects.toMatchObject(error('PT409', 'ACTOR_CHANGED'));
  expect(await billing(student, 'me.payment.cancel', first.id as string)).toMatchObject({ status: 'cancelled' });
});

test('with the requirement on, booking needs a paid plan covering the class, admins bypass it and early payment extends', async () => {
  await setBilling({ pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo', requirePlan: true });
  const plan = await billing(admin, 'admin.plans.create', null, { name: 'TEST Trinta', priceCents: 20000, durationDays: 30, active: true });
  const student = await db.actor('student');
  const session = await createClass();
  const blocked = await reserve(student, session);
  expect(blocked).toMatchObject({ outcome: 'rejected', error: { code: 'PLAN_REQUIRED' } });
  expect((await db.read(student, 'sessions', session.id as string)).allowedActions).toEqual({ reserve: false, reasonCode: 'PLAN_REQUIRED' });

  // An administrator booking on behalf of the student is not blocked.
  const onBehalf = await db.command(admin, 'admin.reserve', { sessionId: session.id, studentId: student.studentId }, null, key());
  expect(onBehalf.outcome).toBe('applied');

  const pending = await billing(student, 'me.checkout', null, { planId: plan.id });
  const before = Date.now();
  const paid = await billing(admin, 'admin.payments.confirm', pending.id as string, {}, pending.version as number);
  expect(paid).toMatchObject({ status: 'paid', membership: { status: 'active', planName: 'TEST Trinta', pending: null } });
  const firstExpiry = Date.parse(paid.expiresAt as string);
  expect(firstExpiry - before).toBeGreaterThan(29.9 * day);
  await expect(billing(admin, 'admin.payments.confirm', pending.id as string, {}, paid.version as number)).rejects.toMatchObject(error('PT409', 'PAYMENT_NOT_PENDING'));
  expect((await reserve(student, await createClass())).outcome).toBe('applied');

  // A class after the plan expiry is still blocked until the next payment.
  const later = await createClass(new Date(firstExpiry + 5 * day).toISOString());
  expect((await reserve(student, later)).error).toEqual({ code: 'PLAN_REQUIRED' });
  const renewal = await billing(student, 'me.checkout', null, { planId: plan.id });
  const extended = await billing(admin, 'admin.payments.confirm', renewal.id as string, {}, renewal.version as number);
  expect(Date.parse(extended.startsAt as string)).toBe(firstExpiry);
  expect((await reserve(student, later)).outcome).toBe('applied');

  // Expired plans block again.
  await db.rows("update app_private.plan_payments set starts_at=now()-interval '90 days', expires_at=now()-interval '1 day' where student_id=$1 and status='paid'", [student.studentId]);
  expect((await reserve(student, await createClass())).error).toEqual({ code: 'PLAN_REQUIRED' });
  const memberships = await billing(admin, 'admin.memberships') as unknown as Json[];
  expect(memberships.find(row => row.studentId === student.studentId)?.membership).toMatchObject({ status: 'expired', planName: 'TEST Trinta' });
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
  for (const table of ['plans', 'plan_payments', 'billing_settings']) {
    await expect(db.as(admin, c => c.query(`select * from app_private.${table}`))).rejects.toMatchObject({ code: '42501' });
  }
  await expect(db.as(null, c => c.query("select public.studio_billing('me.read')"), 'anon')).rejects.toMatchObject({ code: '42501' });
});
