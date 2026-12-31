import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { paymentEvent } from '@/lib/server/mercadopago';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Boleto and card on Mercado Pago use the database functions of Asaas as they are (no migration):
// what the server sends must be understood by them, next to an automatic Pix of the same order.
const db = new TestPostgres(); let admin: Actor; let payments = 1000;
const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}) =>
  db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,null,$4) result', [action, id, JSON.stringify(body), actor.userId])).rows[0].result as Json);
const asaas = (action: string, body: unknown) => db.as(null, async c => (await c.query('select public.studio_asaas($1,$2::jsonb) result', [action, JSON.stringify(body)])).rows[0].result as Json, 'service_role');
const reviews = async (action: string, event: string | null = null) => db.as(admin, async c => (await c.query('select public.studio_payment_reviews($1,$2,$3) result', [action, event, admin.userId])).rows[0].result as Json);
const order = async (student: Actor, name = 'Pacote de 5 aulas', method: 'card' | 'boleto' = 'card') => {
  const plan = ((await billing(admin, 'admin.read')).plans as Json[]).find(item => item.name === name)!; const pending = await billing(student, 'me.checkout', null, { planId: plan.id });
  const linkId = `mp_${randomUUID()}`; const url = `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${linkId}`;
  return { ...await asaas('checkout.attach', { paymentId: pending.id, linkId, url, method }), linkId, url } as Json;
};
/** The payment as the Mercado Pago API answers, through the same translation the server uses. */
const pay = (pending: Json, over: Record<string, unknown> = {}) => asaas('event', paymentEvent({ id: ++payments, status: 'approved', status_detail: 'accredited', external_reference: pending.reference, payment_type_id: 'credit_card', transaction_amount: Number(pending.amountCents) / 100, currency_id: 'BRL', ...over }));
const status = async (student: Actor) => ((await billing(student, 'me.read')).membership as Json).status;

beforeAll(async () => { await db.start(); admin = await db.actor('admin'); });
afterAll(async () => { await db.stop(); });

describe('Mercado Pago on the database of today', () => {
  test('the page belongs to the order, the payment frees the plan once and the page goes to the closing list', async () => {
    const student = await db.actor(); const pending = await order(student); expect(pending.checkoutLinks).toEqual({ card: pending.url });
    expect(await pay(pending, { id: 55 })).toMatchObject({ outcome: 'paid', paymentId: pending.id }); expect(await pay(pending, { id: 55 })).toEqual({ outcome: 'duplicate' });
    expect((await billing(student, 'me.read')).payments).toMatchObject([{ status: 'paid', method: 'card', checkoutLinks: null }]); expect(await status(student)).toBe('active');
    expect((await db.rows<{ n: string }>("select count(*) n from app_private.notification_outbox where kind='payment_confirmed' and payment_id=$1", [pending.id]))[0].n).toBe('1');
    expect((await asaas('links.stale', {})).linkIds).toContain(pending.linkId); await asaas('links.closed', { linkIds: [pending.linkId] }); expect((await asaas('links.stale', {})).linkIds).not.toContain(pending.linkId);
  });
  test('boleto is recorded as boleto', async () => {
    const student = await db.actor(); const pending = await order(student, 'Pacote de 10 aulas', 'boleto'); expect((await pay(pending, { payment_type_id: 'ticket' })).outcome).toBe('paid');
    expect((await billing(student, 'me.read')).payments).toMatchObject([{ status: 'paid', method: 'boleto' }]);
  });
  test('card and automatic Pix of the same order: whichever comes second is money to give back, never a second plan', async () => {
    for (const first of ['card', 'pix'] as const) {
      const student = await db.actor(); const pending = await order(student); const code = `qr_${randomUUID()}`; await asaas('checkout.attach', { paymentId: pending.id, linkId: code, payload: '000201TESTE', method: 'pix' });
      const pix = () => asaas('event', { id: `evt_${randomUUID()}`, event: 'PAYMENT_RECEIVED', payment: { id: `pay_${randomUUID()}`, pixQrCodeId: code, billingType: 'PIX', value: Number(pending.amountCents) / 100 } }); const card = () => pay(pending);
      expect((await (first === 'card' ? card() : pix())).outcome).toBe('paid'); expect((await (first === 'card' ? pix() : card())).outcome).toBe('paid_twice');
      const stale = await asaas('links.stale', {}); expect(stale.linkIds).toContain(pending.linkId); expect(stale.pixIds).toContain(code);
      expect(((await billing(student, 'me.read')).membership as Json).credits).toBe(5);
    }
  });
  test('refund: the plan stays, the owners see it once and close it', async () => {
    const student = await db.actor(); const pending = await order(student); await pay(pending, { id: 77 }); expect((await pay(pending, { id: 77, status: 'refunded' })).outcome).toBe('needs_review'); expect((await pay(pending, { id: 77, status: 'refunded' })).outcome).toBe('duplicate');
    const mine = async () => ((await reviews('list')).items as Json[]).filter(item => item.reference === pending.reference);
    expect(await mine()).toMatchObject([{ id: 'mp_77_PAYMENT_REFUNDED', outcome: 'needs_review', event: 'PAYMENT_REFUNDED' }]); expect(await status(student)).toBe('active');
    await reviews('resolve', 'mp_77_PAYMENT_REFUNDED'); expect(await mine()).toEqual([]);
  });
  test('a boleto paid after the student changed plans still counts; a reference that does not exist frees nothing', async () => {
    const student = await db.actor(); const old = await order(student, 'Pacote de 5 aulas', 'boleto'); await order(student, 'Pacote de 10 aulas'); expect((await pay(old, { payment_type_id: 'ticket' })).outcome).toBe('paid');
    expect((await pay({ ...old, reference: 'SBM000000000000' })).outcome).toBe('unknown_payment');
  });
});
