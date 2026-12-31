import 'server-only';
// What happens when a Mercado Pago payment changes: the plan is freed, or the owners are told.
import { closeStaleLinks, serviceAsaas, type AsaasEvent, type AsaasEventResult } from './asaas';
import { getPayment, mercadoPagoConfig, paymentEvent, recentPayments, webhookAuthorized, type MercadoPagoConfig, type MercadoPagoPayment } from './mercadopago';

const noStore = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache' };
type Deps = {
  config?: MercadoPagoConfig | null;
  payment?: (config: MercadoPagoConfig, id: string) => Promise<MercadoPagoPayment | null>;
  recent?: (config: MercadoPagoConfig) => Promise<MercadoPagoPayment[]>;
  record?: (event: AsaasEvent) => Promise<AsaasEventResult>;
  closeLinks?: () => Promise<unknown>;
  afterPaid?: () => Promise<unknown>;
};

/** Records it once; true = a plan was freed now. Throws only when the database did not answer. */
async function settle(payment: MercadoPagoPayment, record: NonNullable<Deps['record']>) {
  const event = paymentEvent(payment); if (!event) return false;
  const { outcome } = await record(event);
  if (['paid_twice', 'needs_review', 'unknown_payment', 'not_pending', 'amount_mismatch', 'discount_used'].includes(outcome)) console.warn(JSON.stringify({ code: 'MERCADOPAGO_EVENT_REVIEW', outcome, event: event.event }));
  return outcome === 'paid';
}
/** Close every other way of paying the order and send the "pagamento confirmado" notice now (both best effort). */
const finish = (deps: Deps) => Promise.allSettled([(deps.closeLinks ?? (() => closeStaleLinks()))(), deps.afterPaid?.()]);

/**
 * POST /api/webhooks/mercadopago. The notice only says WHICH payment changed; its situation and value are
 * read from Mercado Pago with the Studio's key. 401 for a wrong signature, 200 for anything understood or
 * deliberately ignored, 503 when it could not be read or recorded (Mercado Pago tries again).
 */
export async function mercadoPagoWebhookResponse(request: Request, deps: Deps = {}): Promise<Response> {
  const answer = (status: number, body: Record<string, unknown> = { ok: status === 200 }) => Response.json(body, { status, headers: noStore });
  const config = deps.config === undefined ? mercadoPagoConfig() : deps.config;
  const auth = webhookAuthorized(request, config);
  if (auth !== 'ok') return answer(auth === 'unconfigured' ? 503 : 401);
  const query = new URL(request.url).searchParams; const body = await request.json().catch(() => null) as { type?: unknown; data?: { id?: unknown } } | null;
  const type = query.get('type') ?? query.get('topic') ?? body?.type; const id = query.get('data.id') ?? String(body?.data?.id ?? '');
  if (type !== 'payment' || !/^\d{1,30}$/.test(id)) return answer(200, { ok: true, ignored: true });
  try {
    const payment = await (deps.payment ?? getPayment)(config!, id);
    if (payment && await settle(payment, deps.record ?? serviceAsaas().event)) await finish(deps);
  } catch { console.error(JSON.stringify({ code: 'MERCADOPAGO_EVENT_NOT_RECORDED' })); return answer(503); }
  return answer(200);
}

/**
 * Safety net, with the 5-minute job: a notice that never arrived (or was refused) must not leave a student
 * who paid without a plan. Looks at the payments of the last day; the ones already recorded count once.
 * Never throws.
 */
export async function syncMercadoPago(deps: Deps = {}): Promise<number> {
  const config = deps.config === undefined ? mercadoPagoConfig() : deps.config;
  if (!config) return 0; // Without Mercado Pago: no database client, nothing to do.
  let freed = 0;
  try {
    const payments = await (deps.recent ?? recentPayments)(config); if (!payments.length) return 0;
    const record = deps.record ?? serviceAsaas().event;
    // One that fails does not hold the others.
    for (const payment of payments) { try { if (await settle(payment, record)) freed++; } catch { console.error(JSON.stringify({ code: 'MERCADOPAGO_EVENT_NOT_RECORDED' })); } }
    if (freed) await finish(deps);
  } catch { /* Mercado Pago did not answer: next time. */ }
  return freed;
}
