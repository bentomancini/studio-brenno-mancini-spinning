import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612200001: fixes found in the general check of 20/12/2026.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const key = () => randomUUID();
const hour = 3600000; const day = 86400000;
const unrestricted = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const error = (code: string, message: string) => ({ code, message });
const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null, expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) r', [action, id, JSON.stringify(body), version, expected])).rows[0].r as Json);
const payments = (actor: Actor, action: string, id: string | null, body: unknown, paymentKey: string | null = null, version: number | null = null) =>
  db.as(actor, async c => (await c.query('select public.studio_payments_admin($1,$2,$3::jsonb,$4,$5,$6) r', [action, id, JSON.stringify(body), paymentKey, version, actor.userId])).rows[0].r as Json);
const asaas = (action: string, body: unknown) => db.as(null, async c => (await c.query('select public.studio_asaas($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json, 'service_role');
const availability = (id: string, unavailable: boolean, version: number) =>
  db.as(admin, async c => (await c.query('select public.studio_bike_availability($1,$2,$3,$4) r', [id, unavailable, version, admin.userId])).rows[0].r as Json);
const bikes = (n: number) => Promise.all(Array.from({ length: n }, () => db.command(admin, 'admin.bikes.create', { label: `F-${key()}`.slice(0, 40) })));
async function session(bikeIds: string[], capacity: number, startsIn = 2 * day, bikeMode = 'required', status = 'published') {
  const startsAt = new Date(Date.now() + startsIn).toISOString();
  return db.command(admin, 'admin.sessions.create', { title: 'TEST fix', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + hour).toISOString(),
    timezone: 'America/Sao_Paulo', capacity, bikeMode, bikeIds, status });
}
const moveToPast = (id: string, hoursAgo = 3) => db.rows("update app_private.class_sessions set starts_at=now()-make_interval(hours=>$2), ends_at=now()-make_interval(hours=>$2)+interval '45 minutes' where id=$1", [id, hoursAgo]);
const reserve = (actor: Actor, s: Json, bikeId?: string) => db.command(actor, 'reserve', { sessionId: s.id, ...(bikeId ? { bikeId } : {}) }, null, key());
const plans = async () => (await billing(admin, 'admin.read')).plans as Json[];

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST fix instructor' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies: unrestricted }, null, null, settings.version as number);
  const current = (await billing(admin, 'admin.read')).billing as Json;
  await billing(admin, 'admin.billing.update', null, { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo', requirePlan: false }, current.version as number);
});
afterAll(async () => { await db.stop(); });

describe('1. unavailable bike never leaves a spot nobody can book', () => {
  test('marking a bike unavailable lowers the capacity of future classes (never below confirmed bookings)', async () => {
    const [a, b, c] = await bikes(3);
    const s = await session([a.id, b.id, c.id] as string[], 3);
    const result = await availability(c.id as string, true, c.version as number);
    expect(result.adjustedClasses).toBe(1);
    const read = await db.read(await db.actor(), 'sessions', s.id as string);
    expect(read).toMatchObject({ capacity: 2, availability: 2 });
    // Two bookings fill it: full, so the waitlist works (no phantom spot).
    const s1 = await db.actor(); const s2 = await db.actor();
    expect((await reserve(s1, s, a.id as string)).outcome).toBe('applied');
    expect((await reserve(s2, s, b.id as string)).outcome).toBe('applied');
    expect((await db.read(await db.actor(), 'sessions', s.id as string)).availability).toBe(0);
  });

  test('a booked bike marked unavailable keeps its booking; capacity does not drop below bookings', async () => {
    const [a, b] = await bikes(2);
    const s = await session([a.id, b.id] as string[], 2);
    expect((await reserve(await db.actor(), s, b.id as string)).outcome).toBe('applied');
    expect((await reserve(await db.actor(), s, a.id as string)).outcome).toBe('applied');
    await availability(b.id as string, true, b.version as number);
    expect((await db.read(admin, 'admin.sessions', s.id as string)).capacity).toBe(2);
  });

  test('publishing or raising capacity above the bookable bikes is refused', async () => {
    const [a, b] = await bikes(2);
    await availability(b.id as string, true, b.version as number);
    await expect(session([a.id, b.id] as string[], 2)).rejects.toMatchObject(error('PT409', 'BIKE_CAPACITY_CONFLICT'));
    const ok = await session([a.id, b.id] as string[], 1);
    await expect(db.command(admin, 'admin.sessions.update', { capacity: 2 }, ok.id as string, null, ok.version as number)).rejects.toMatchObject(error('PT409', 'BIKE_CAPACITY_CONFLICT'));
    // Drafts and past classes are not checked.
    expect((await session([a.id, b.id] as string[], 2, 3 * day, 'required', 'draft')).sessionStatus).toBe('draft');
  });
});

describe('2/3. a started class cannot be booked or cancelled by the student (Studio decision)', () => {
  test('even with "Sem restrição": SESSION_STARTED for the student; the admin still can', async () => {
    const [a, b] = await bikes(2);
    const s = await session([a.id, b.id] as string[], 2, 2 * day, 'none');
    const student = await db.actor();
    const booked = await reserve(student, s);
    expect(booked.outcome).toBe('applied');
    await moveToPast(s.id as string);
    const reservationId = (booked.reference as Json).reservationId as string;
    expect((await db.command(student, 'cancel', {}, reservationId, key())).error).toEqual({ code: 'SESSION_STARTED' });
    expect((await reserve(await db.actor(), s)).error).toEqual({ code: 'SESSION_STARTED' });
    const other = await db.actor();
    expect((await db.command(admin, 'admin.reserve', { sessionId: s.id, studentId: other.studentId }, null, key())).outcome).toBe('applied');
    expect((await db.command(admin, 'admin.cancel', {}, reservationId, key())).outcome).toBe('applied');
  });
});

describe('4. Asaas edge cases', () => {
  async function pendingWithLink(student: Actor, planName = 'Pacote de 5 aulas') {
    const plan = (await plans()).find(p => p.name === planName)!;
    const pending = await billing(student, 'me.checkout', null, { planId: plan.id });
    const linkId = `lnk_${key().slice(0, 12)}`;
    await asaas('checkout.attach', { paymentId: pending.id, linkId, url: `https://sandbox.asaas.com/c/${linkId}`, method: 'boleto' });
    return { ...pending, linkId } as Json;
  }
  const paidEvent = (p: Json) => ({ id: `evt_${key()}`, event: 'PAYMENT_RECEIVED', payment: { id: `pay_${key().slice(0, 10)}`, paymentLink: p.linkId, externalReference: p.reference, billingType: 'BOLETO' } });

  test('confirmed by the admin (Pix) and then paid on Asaas: paid_twice, not silently "already_paid"', async () => {
    const student = await db.actor(); const p = await pendingWithLink(student);
    await billing(admin, 'admin.payments.confirm', p.id as string, {}, p.version as number);
    expect((await asaas('event', paidEvent(p))).outcome).toBe('paid_twice');
  });

  test('rejected by the admin and then paid on Asaas: the plan is freed (the money is in)', async () => {
    const student = await db.actor(); const p = await pendingWithLink(student);
    await billing(admin, 'admin.payments.reject', p.id as string, {}, p.version as number);
    expect((await asaas('event', paidEvent(p))).outcome).toBe('paid');
    expect(((await billing(student, 'me.read')).membership as Json).status).toBe('active');
  });

  test('links of orders that left pending are listed once, until closed', async () => {
    const student = await db.actor(); const p = await pendingWithLink(student);
    expect(((await asaas('links.stale', {})).linkIds as string[])).not.toContain(p.linkId);
    await billing(student, 'me.payment.cancel', p.id as string, {});
    expect(((await asaas('links.stale', {})).linkIds as string[])).toContain(p.linkId);
    await asaas('links.closed', { linkIds: [p.linkId] });
    expect(((await asaas('links.stale', {})).linkIds as string[])).not.toContain(p.linkId);
  });

  test('anonymized student: pending orders are cancelled, and a later Asaas payment goes to review', async () => {
    const student = await db.actor(); const p = await pendingWithLink(student);
    await db.rows('update app_private.students set anonymized_at=now() where id=$1', [student.studentId]);
    expect((await db.rows<{ status: string }>('select status from app_private.plan_payments where id=$1', [p.id]))[0].status).toBe('cancelled');
    expect((await asaas('event', paidEvent(p))).outcome).toBe('not_pending');
  });
});

describe('5. undoing a monthly plan pulls the chained ones back', () => {
  test('two chained monthly plans; voiding the first leaves the second covering now', async () => {
    const student = await db.actor();
    const monthly = (await plans()).find(p => p.name === 'Mensal ilimitado')!;
    const first = await payments(admin, 'admin.payments.create', null, { studentId: student.studentId, planId: monthly.id, method: 'pix' }, key());
    const second = await payments(admin, 'admin.payments.create', null, { studentId: student.studentId, planId: monthly.id, method: 'pix' }, key());
    const rows = await db.rows<{ id: string; starts_at: Date; version: string }>("select id, starts_at, version from app_private.plan_payments where student_id=$1 and status='paid' order by starts_at", [student.studentId]);
    expect(rows).toHaveLength(2);
    expect(rows[1].starts_at.getTime()).toBeGreaterThan(Date.now() + 25 * day);
    await payments(admin, 'admin.payments.void', rows[0].id, { reason: 'Duplicado' }, null, Number(rows[0].version));
    const after = await db.rows<{ starts_at: Date; expires_at: Date }>("select starts_at, expires_at from app_private.plan_payments where student_id=$1 and status='paid'", [student.studentId]);
    expect(after).toHaveLength(1);
    expect(after[0].starts_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(after[0].expires_at.getTime()).toBeGreaterThan(Date.now() + 29 * day);
    expect(first).toBeTruthy(); expect(second).toBeTruthy();
  });
});

describe('7. only a published class that already started can be completed', () => {
  test('draft → completed and future published → completed are refused; a past published class can be completed', async () => {
    const [a] = await bikes(1);
    const draft = await session([a.id] as string[], 1, 5 * day, 'none', 'draft');
    await expect(db.command(admin, 'admin.sessions.update', { status: 'completed' }, draft.id as string, null, draft.version as number)).rejects.toMatchObject(error('PT409', 'INVALID_TRANSITION'));
    const [b] = await bikes(1);
    const future = await session([b.id] as string[], 1, 6 * day, 'none');
    await expect(db.command(admin, 'admin.sessions.update', { status: 'completed' }, future.id as string, null, future.version as number)).rejects.toMatchObject(error('PT409', 'INVALID_TRANSITION'));
    await moveToPast(future.id as string);
    const current = await db.read(admin, 'admin.sessions', future.id as string);
    expect((await db.command(admin, 'admin.sessions.update', { status: 'completed' }, future.id as string, null, current.version as number)).sessionStatus).toBe('completed');
  });
});
