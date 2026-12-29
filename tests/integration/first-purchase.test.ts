import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612290001: price table of 29/12/2026, single class and first-purchase discount.
const MIGRATION = 'supabase/migrations/202612290001_prices_first_class.sql';
const db = new TestPostgres(); let admin: Actor; let teacher: string; let student: Actor;
const key = () => randomUUID(); const day = 86400000;
const unrestricted = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null) =>
  db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) r', [action, id, JSON.stringify(body), version, actor.userId])).rows[0].r as Json);
const manual = (action: string, id: string | null, body: unknown, version: number | null = null) =>
  db.as(admin, async c => (await c.query('select public.studio_payments_admin($1,$2,$3::jsonb,$4,$5,$6) r', [action, id, JSON.stringify(body), key(), version, admin.userId])).rows[0].r as Json);
const asaas = (action: string, body: unknown) => db.as(null, async c => (await c.query('select public.studio_asaas($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json, 'service_role');
const reviews = () => db.as(admin, async c => (await c.query("select public.studio_payment_reviews('list',null,$1) r", [admin.userId])).rows[0].r as { items: Json[] });
const allPlans = async () => (await billing(admin, 'admin.read')).plans as Json[];
const named = async (name: string) => (await allPlans()).find(plan => plan.name === name)!;
/** The plan as this student sees it. */
const offer = async (actor: Actor, name = 'Aula avulsa') => ((await billing(actor, 'me.read')).plans as Json[]).find(plan => plan.name === name)!;
const order = async (actor: Actor, name = 'Aula avulsa') => billing(actor, 'me.checkout', null, { planId: (await named(name)).id });
const confirm = (payment: Json) => billing(admin, 'admin.payments.confirm', payment.id as string, {}, payment.version as number);
async function withPix(payment: Json) { const linkId = `qr_${key().slice(0, 12)}`; await asaas('checkout.attach', { paymentId: payment.id, linkId, payload: `000201${key()}`, method: 'pix' }); return linkId; }
const paid = (linkId: string, value: number, billingType = 'PIX') => asaas('event', { id: `evt_${key()}`, event: 'PAYMENT_RECEIVED', payment: { id: `pay_${key().slice(0, 12)}`, billingType, pixQrCodeId: linkId, value } });
const FULL = { effectivePriceCents: 6500, onPromo: false, firstPurchase: false }; const HALF = { effectivePriceCents: 3250, onPromo: true, firstPurchase: true };

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST first purchase' })).id as string;
  const settings = await db.read(admin, 'admin.settings'); await db.command(admin, 'admin.settings.update', { policies: unrestricted }, null, null, settings.version as number);
  const current = (await billing(admin, 'admin.read')).billing as Json;
  await billing(admin, 'admin.billing.update', null, { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Holambra', requirePlan: true }, current.version as number);
});
afterAll(async () => { await db.stop(); });
beforeEach(async () => { student = await db.actor(); });

describe('first purchase', () => {
  test('a new student pays half for one single class; after that the price is the normal one', async () => {
    expect(await offer(student)).toMatchObject({ priceCents: 6500, firstPurchasePercent: 50, ...HALF });
    // Only the single class: the packs and the monthly plan keep their price.
    for (const name of ['Pacote de 5 aulas', 'Pacote de 10 aulas', 'Pacote de 20 aulas', 'Mensal ilimitado']) {
      const plan = await offer(student, name); expect(plan, name).toMatchObject({ firstPurchase: false, onPromo: false, effectivePriceCents: plan.priceCents });
    }
    const first = await order(student); expect(first).toMatchObject({ amountCents: 3250, listPriceCents: 6500, classCredits: 1, durationDays: 15 });
    expect((await order(student)).reference).toBe(first.reference); // Asking again keeps the same Pix.
    expect(await offer(student)).toMatchObject(HALF); // Not paid yet.
    expect(await confirm(first)).toMatchObject({ status: 'paid', membership: { credits: 1 } });
    expect(await offer(student)).toMatchObject(FULL);
    expect(await order(student)).toMatchObject({ amountCents: 6500 });
  });

  test('the single class books one class, for 15 days', async () => {
    const book = async () => { const startsAt = new Date(Date.now() + 2 * day).toISOString();
      const session = await db.command(admin, 'admin.sessions.create', { title: 'TEST avulsa', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + 3600000).toISOString(), timezone: 'America/Sao_Paulo', capacity: 1, bikeMode: 'none', bikeIds: [(await db.command(admin, 'admin.bikes.create', { label: `A-${key()}`.slice(0, 40) })).id], status: 'published' });
      return db.command(student, 'reserve', { sessionId: session.id }, null, key()); };
    expect(await book()).toMatchObject({ outcome: 'rejected', error: { code: 'PLAN_REQUIRED' } });
    const payment = await confirm(await order(student));
    const days = (Date.parse(payment.expiresAt as string) - Date.parse(payment.startsAt as string)) / day; expect(days).toBeGreaterThanOrEqual(15); expect(days).toBeLessThan(16);
    expect((await book()).outcome).toBe('applied');
    expect(await book()).toMatchObject({ outcome: 'rejected', error: { code: 'PLAN_REQUIRED' } });
  });

  test('whoever already bought anything has no discount; a courtesy does not count as a purchase', async () => {
    await confirm(await order(student, 'Pacote de 5 aulas')); expect(await offer(student)).toMatchObject(FULL);
    const guest = await db.actor(); await manual('admin.payments.create', null, { studentId: guest.studentId, planId: (await named('Aula avulsa')).id, method: 'courtesy' });
    expect(await offer(guest)).toMatchObject(HALF);
  });

  test('an order made before another purchase loses the discount when asked again', async () => {
    expect(await order(student)).toMatchObject({ amountCents: 3250 });
    await manual('admin.payments.create', null, { studentId: student.studentId, planId: (await named('Pacote de 5 aulas')).id, method: 'pix', amountCents: 28000 });
    expect(await order(student)).toMatchObject({ amountCents: 6500 });
  });

  test('the discount paid at the Studio also counts, and the admin list says who still has it', async () => {
    const has = async () => (await billing(admin, 'admin.memberships') as unknown as Json[]).find(row => row.studentId === student.studentId)!.firstPurchase;
    expect(await has()).toBe(true); const open = await order(student); expect(open.amountCents).toBe(3250);
    await manual('admin.payments.create', null, { studentId: student.studentId, planId: (await named('Aula avulsa')).id, method: 'pix', amountCents: 3250 });
    expect(await has()).toBe(false); expect(await offer(student)).toMatchObject(FULL);
    expect(((await billing(student, 'me.read')).membership as Json).pending).toBeNull(); // The open order was closed.
  });

  test('a payment undone by the admin gives the discount back', async () => {
    const payment = await confirm(await order(student)); expect(await offer(student)).toMatchObject(FULL);
    await manual('admin.payments.void', payment.id as string, { reason: 'lançado errado' }, payment.version as number);
    expect(await offer(student)).toMatchObject(HALF);
  });
});

describe('the discount is worth one class only', () => {
  test('saving several discounted codes does not free a second class', async () => {
    const links: string[] = [];
    for (let i = 0; i < 3; i++) { const payment = await order(student); expect(payment.amountCents).toBe(3250); links.push(await withPix(payment)); if (i < 2) await billing(student, 'me.payment.cancel', payment.id as string); }
    // The oldest code is paid first: the order still open at half price is closed.
    expect((await paid(links[0], 32.5)).outcome).toBe('paid');
    expect(await billing(student, 'me.read')).toMatchObject({ membership: { credits: 1, pending: null } });
    expect((await paid(links[1], 32.5)).outcome).toBe('discount_used'); expect((await paid(links[2], 32.5, 'BOLETO')).outcome).toBe('discount_used');
    expect((await billing(student, 'me.read')).membership).toMatchObject({ credits: 1 });
    // The money came in, so the admin is told.
    const mine = (await reviews()).items.filter(item => item.studentId === student.studentId);
    expect(mine).toHaveLength(2); expect(mine[0]).toMatchObject({ outcome: 'discount_used', planName: 'Aula avulsa', paidCents: 3250 });
  });

  test('two notices at the same time: one class', async () => {
    const one = await order(student); const first = await withPix(one); await billing(student, 'me.payment.cancel', one.id as string);
    const second = await withPix(await order(student));
    const outcomes = await Promise.all([paid(first, 32.5), paid(second, 32.5)]);
    expect(outcomes.map(item => item.outcome).sort()).toEqual(['discount_used', 'paid']);
    expect((await billing(student, 'me.read')).membership).toMatchObject({ credits: 1, pending: null });
  });

  test('a discounted boleto that clears after another plan was bought still frees its class', async () => {
    const boleto = await withPix(await order(student)); await confirm(await order(student, 'Pacote de 5 aulas'));
    expect((await paid(boleto, 32.5, 'BOLETO')).outcome).toBe('paid');
    expect((await billing(student, 'me.read')).membership).toMatchObject({ credits: 6 });
  });
});

describe('admin settings', () => {
  test('the discount can be changed, removed and used in another plan; a better launch price wins', async () => {
    const single = await named('Aula avulsa'); const set = async (body: Json) => billing(admin, 'admin.plans.update', single.id as string, body, (await named('Aula avulsa')).version as number);
    expect(await set({ firstPurchasePercent: 20 })).toMatchObject({ firstPurchasePercent: 20, firstPurchasePriceCents: 5200, effectivePriceCents: 6500 }); expect((await offer(student)).effectivePriceCents).toBe(5200);
    expect(await set({ promoPriceCents: 4000 })).toMatchObject({ firstPurchasePriceCents: null }); expect(await offer(student)).toMatchObject({ effectivePriceCents: 4000, onPromo: true, firstPurchase: false });
    await set({ promoPriceCents: null, firstPurchasePercent: null }); expect(await offer(student)).toMatchObject({ firstPurchasePercent: null, ...FULL });
    for (const bad of [0, 91, 100]) await expect(set({ firstPurchasePercent: bad })).rejects.toMatchObject({ code: '23514' });
    await expect(set({ firstPurchasePercent: '50' })).rejects.toMatchObject({ code: 'PT422', message: 'INVALID_INPUT' });
    await set({ firstPurchasePercent: 50 });
    const other = await billing(admin, 'admin.plans.create', null, { name: 'TEST semana', kind: 'period', durationDays: 7, priceCents: 9999, active: true, firstPurchasePercent: 50 });
    expect(await offer(student, 'TEST semana')).toMatchObject({ effectivePriceCents: 5000, firstPurchase: true });
    await billing(admin, 'admin.plans.update', other.id as string, { active: false }, other.version as number);
  });

  test('running the migration again changes nothing, not even prices edited later', async () => {
    const pack = await named('Pacote de 10 aulas'); await billing(admin, 'admin.plans.update', pack.id as string, { priceCents: 47000 }, pack.version as number);
    const before = await allPlans(); await db.rows(await readFile(MIGRATION, 'utf8')); expect(await allPlans()).toEqual(before);
  });
});
