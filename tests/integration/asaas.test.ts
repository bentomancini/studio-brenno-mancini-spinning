import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612150001: boleto/cartão pelo Asaas. The webhook RPC is
// service_role only; it frees the plan once per event, like the admin confirm.
const db = new TestPostgres(); let admin: Actor;
const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null, expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) result', [action, id, JSON.stringify(body), version, expected])).rows[0].result as Json);
const asaas = (action: string, body: unknown) => db.as(null, async c => (await c.query('select public.studio_asaas($1,$2::jsonb) result', [action, JSON.stringify(body)])).rows[0].result as Json, 'service_role');
const installments = (actor: Actor, value: number | null = null, expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_asaas_settings($1,$2) result', [value, expected])).rows[0].result as Json);
const plans = async () => ((await billing(admin, 'admin.read')).plans as Json[]);
const event = (payment: Json, type: string, extra: Json = {}) => ({ id: `evt_${randomUUID()}`, event: type,
  payment: { id: `pay_${randomUUID().slice(0, 12)}`, paymentLink: payment.linkId, externalReference: payment.reference, billingType: 'BOLETO', value: 280, ...extra } });

async function checkoutWithLink(student: Actor, planName: string, method: 'boleto' | 'card' = 'boleto') {
  const plan = (await plans()).find(p => p.name === planName)!;
  const pending = await billing(student, 'me.checkout', null, { planId: plan.id });
  const linkId = `lnk_${randomUUID().slice(0, 12)}`;
  const attached = await asaas('checkout.attach', { paymentId: pending.id, linkId, url: `https://sandbox.asaas.com/c/${linkId}`, method });
  return { ...attached, linkId } as Json;
}

async function checkoutWithPix(student: Actor, planName: string) {
  const plan = (await plans()).find(p => p.name === planName)!; const pending = await billing(student, 'me.checkout', null, { planId: plan.id });
  const linkId = `qr_${randomUUID().slice(0, 12)}`; const payload = `000201${randomUUID()}6304ABCD`;
  return { ...await asaas('checkout.attach', { paymentId: pending.id, linkId, payload, method: 'pix' }), linkId, payload } as Json;
}
const pixEvent = (pix: Json, value: number | null, extra: Json = {}) => ({ id: `evt_${randomUUID()}`, event: 'PAYMENT_RECEIVED',
  payment: { id: `pay_${randomUUID().slice(0, 12)}`, paymentLink: null, pixQrCodeId: pix.linkId, externalReference: null, billingType: 'PIX', installment: null, value, ...extra } });

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  const current = (await billing(admin, 'admin.read')).billing as Json;
  await billing(admin, 'admin.billing.update', null, { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Sao Paulo', requirePlan: false }, current.version as number);
});
afterAll(async () => { await db.stop(); });

describe('Asaas checkout and webhook', () => {
  test('attach stores the link on the pending payment; the student sees checkoutUrl while it is pending', async () => {
    const student = await db.actor();
    const pay = await checkoutWithLink(student, 'Pacote de 5 aulas');
    expect(pay).toMatchObject({ status: 'pending', checkoutLinks: { boleto: `https://sandbox.asaas.com/c/${pay.linkId}` } });
    const mine = (await billing(student, 'me.read')).payments as Json[];
    expect(mine[0]).toMatchObject({ id: pay.id, checkoutLinks: pay.checkoutLinks });
    // Same plan again: same pending payment, link kept (the server reuses it).
    expect((await billing(student, 'me.checkout', null, { planId: pay.planId })).checkoutLinks).toEqual(pay.checkoutLinks);
  });

  test('PAYMENT_CONFIRMED frees the plan once, records boleto, and the redelivery is a duplicate', async () => {
    const student = await db.actor();
    const pay = await checkoutWithLink(student, 'Pacote de 5 aulas');
    const confirmed = event(pay, 'PAYMENT_CONFIRMED');
    expect(await asaas('event', confirmed)).toMatchObject({ outcome: 'paid', paymentId: pay.id, linkIds: [pay.linkId] });
    expect(await asaas('event', confirmed)).toEqual({ outcome: 'duplicate' });
    // RECEIVED for the same Asaas payment later (balance available): nothing changes.
    expect((await asaas('event', { ...event(pay, 'PAYMENT_RECEIVED'), payment: confirmed.payment })).outcome).toBe('already_paid');
    const state = await billing(student, 'me.read');
    expect((state.membership as Json).status).toBe('active');
    const paid = (state.payments as Json[]).find(p => p.id === pay.id)!;
    expect(paid).toMatchObject({ status: 'paid', method: 'boleto', checkoutLinks: null });
    expect((await db.rows<{ n: string }>("select count(*) n from app_private.notification_outbox where kind='payment_confirmed' and payment_id=$1", [pay.id]))[0].n).toBe('1');
  });

  test('card payment is recorded as card; paying a link twice is flagged, not double-counted', async () => {
    const student = await db.actor();
    const pay = await checkoutWithLink(student, 'Mensal ilimitado', 'card');
    expect((await asaas('event', event(pay, 'PAYMENT_CONFIRMED', { billingType: 'CREDIT_CARD' }))).outcome).toBe('paid');
    expect((await asaas('event', event(pay, 'PAYMENT_CONFIRMED', { billingType: 'CREDIT_CARD' }))).outcome).toBe('paid_twice');
    const rows = await db.rows<{ method: string; status: string }>('select method, status from app_private.plan_payments where student_id=$1', [student.studentId]);
    expect(rows).toEqual([{ method: 'card', status: 'paid' }]);
  });

  test('paid after the student switched plans: the money counts, the payment is freed', async () => {
    const student = await db.actor();
    const old = await checkoutWithLink(student, 'Pacote de 5 aulas');
    const other = (await plans()).find(p => p.name === 'Pacote de 10 aulas')!;
    await billing(student, 'me.checkout', null, { planId: other.id }); // replaces (cancels) the old pending
    expect((await asaas('event', event(old, 'PAYMENT_RECEIVED', { billingType: 'PIX' }))).outcome).toBe('paid');
    const rows = await db.rows<{ plan_name: string; status: string; method: string }>('select plan_name, status, method from app_private.plan_payments where student_id=$1 order by plan_name', [student.studentId]);
    expect(rows).toEqual([{ plan_name: 'Pacote de 10 aulas', status: 'pending', method: 'pix' }, { plan_name: 'Pacote de 5 aulas', status: 'paid', method: 'pix' }]);
  });

  test('automatic Pix: the code stays with the order, the payment frees the plan alone, and the code is closed after', async () => {
    const student = await db.actor(); const pix = await checkoutWithPix(student, 'Pacote de 5 aulas');
    expect(pix.checkoutLinks).toEqual({ pix: pix.payload });
    const paid = await asaas('event', pixEvent(pix, Number(pix.amountCents) / 100));
    expect(paid).toMatchObject({ outcome: 'paid', paymentId: pix.id });
    const state = await billing(student, 'me.read');
    expect((state.membership as Json).status).toBe('active');
    expect((state.payments as Json[]).find(p => p.id === pix.id)).toMatchObject({ status: 'paid', method: 'pix', checkoutLinks: null });
    expect((await asaas('links.stale', {})).pixIds).toContain(pix.linkId);
    expect((await asaas('links.stale', {})).linkIds).not.toContain(pix.linkId);
    await asaas('links.closed', { linkIds: [pix.linkId] });
    expect((await asaas('links.stale', {})).pixIds).not.toContain(pix.linkId);
  });

  test('automatic Pix with a smaller or missing value never frees the plan; the right value later does', async () => {
    const student = await db.actor(); const pix = await checkoutWithPix(student, 'Pacote de 5 aulas');
    expect((await asaas('event', pixEvent(pix, 0.01))).outcome).toBe('amount_mismatch');
    expect((await asaas('event', pixEvent(pix, null))).outcome).toBe('amount_mismatch');
    // Same rule when the order is found only by its reference.
    expect((await asaas('event', pixEvent(pix, Number(pix.amountCents) / 100 - 0.01, { pixQrCodeId: null, externalReference: pix.reference }))).outcome).toBe('amount_mismatch');
    expect(((await billing(student, 'me.read')).membership as Json).status).toBe('none');
    expect((await db.rows<{ n: string }>("select count(*) n from app_private.audit_events where action='payment.asaas.review' and resource_id=$1", [pix.id]))[0].n).toBe('3');
    expect((await asaas('event', pixEvent(pix, Number(pix.amountCents) / 100))).outcome).toBe('paid');
  });

  test('a Pix link needs a Pix payload, and boleto/card still need a page address', async () => {
    const student = await db.actor(); const pix = await checkoutWithPix(student, 'Pacote de 5 aulas');
    await expect(asaas('checkout.attach', { paymentId: pix.id, linkId: 'qr_bad', payload: 'https://evil.example', method: 'pix' })).rejects.toBeTruthy();
    await expect(asaas('checkout.attach', { paymentId: pix.id, linkId: 'qr_bad', url: 'https://evil.example', method: 'pix' })).rejects.toBeTruthy();
    await expect(asaas('checkout.attach', { paymentId: pix.id, linkId: 'lnk_bad', payload: pix.payload, method: 'card' })).rejects.toBeTruthy();
  });

  test('refunds and chargebacks are only flagged; unknown links and other events are ignored', async () => {
    const student = await db.actor();
    const pay = await checkoutWithLink(student, 'Pacote de 5 aulas');
    await asaas('event', event(pay, 'PAYMENT_CONFIRMED'));
    expect((await asaas('event', event(pay, 'PAYMENT_REFUNDED'))).outcome).toBe('needs_review');
    expect((await db.rows<{ status: string }>('select status from app_private.plan_payments where id=$1', [pay.id]))[0].status).toBe('paid');
    expect((await asaas('event', event({ linkId: 'lnk_nope', reference: 'NOPE00000000' }, 'PAYMENT_CONFIRMED'))).outcome).toBe('unknown_payment');
    const other = await checkoutWithLink(await db.actor(), 'Pacote de 5 aulas');
    expect((await asaas('event', event(other, 'PAYMENT_CREATED'))).outcome).toBe('ignored');
    expect((await asaas('event', event(other, 'PAYMENT_OVERDUE'))).outcome).toBe('ignored');
  });

  test('switching from boleto to card keeps both links; paying the old boleto still frees the plan', async () => {
    const student = await db.actor();
    const boleto = await checkoutWithLink(student, 'Pacote de 5 aulas', 'boleto');
    const cardLink = `lnk_${randomUUID().slice(0, 12)}`;
    const both = await asaas('checkout.attach', { paymentId: boleto.id, linkId: cardLink, url: `https://sandbox.asaas.com/c/${cardLink}`, method: 'card' });
    expect(both.checkoutLinks).toEqual({ boleto: `https://sandbox.asaas.com/c/${boleto.linkId}`, card: `https://sandbox.asaas.com/c/${cardLink}` });
    // Old boleto link paid, without externalReference: found by the link id.
    const paid = await asaas('event', { id: `evt_${randomUUID()}`, event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_old_boleto', paymentLink: boleto.linkId, billingType: 'BOLETO' } });
    expect(paid).toMatchObject({ outcome: 'paid', paymentId: boleto.id, linkIds: [boleto.linkId, cardLink] });
  });

  test('only the server (service_role) can call studio_asaas; attach needs a pending payment', async () => {
    const student = await db.actor();
    await expect(db.as(student, async c => c.query("select public.studio_asaas('event','{}'::jsonb)"))).rejects.toMatchObject({ code: '42501' });
    const pay = await checkoutWithLink(student, 'Pacote de 5 aulas');
    await billing(student, 'me.payment.cancel', pay.id as string, {});
    await expect(asaas('checkout.attach', { paymentId: pay.id, linkId: 'lnk_x', url: 'https://sandbox.asaas.com/c/x', method: 'card' })).rejects.toMatchObject({ code: 'PT409', message: 'PAYMENT_NOT_PENDING' });
    await expect(asaas('checkout.attach', { paymentId: pay.id, linkId: 'lnk_x', url: 'javascript:alert(1)', method: 'card' })).rejects.toBeTruthy();
  });

  test('card installments: everyone logged in reads, only the admin changes (1 to 12)', async () => {
    const student = await db.actor();
    expect(await installments(student)).toEqual({ cardMaxInstallments: 1 });
    await expect(installments(student, 3)).rejects.toMatchObject({ code: 'PT403' });
    await expect(installments(admin, 13)).rejects.toMatchObject({ code: 'PT422' });
    await expect(installments(admin, 3, null)).rejects.toMatchObject({ code: 'PT422', message: 'EXPECTED_ACTOR_REQUIRED' });
    expect(await installments(admin, 3)).toEqual({ cardMaxInstallments: 3 });
    expect(await installments(student)).toEqual({ cardMaxInstallments: 3 });
  });

  test('the month report counts boleto revenue separately', async () => {
    const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(new Date());
    const report = await db.as(admin, async c => (await c.query("select public.studio_reports('month',$1::jsonb) result", [JSON.stringify({ month })])).rows[0].result as Json);
    const byMethod = report.revenueByMethod as Record<string, number>;
    expect(byMethod.boleto).toBeGreaterThan(0);
    expect(byMethod.card).toBeGreaterThan(0);
  });
});
