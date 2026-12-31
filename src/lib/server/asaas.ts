import 'server-only';
// Asaas (Pix automático, boleto e cartão). Pix: one static code per order, paid
// inside the app. Boleto/card: the student pays on an Asaas payment link and types
// their own data there: this server never sees a document number or a card.
// Optional integration: everything returns null/false while unconfigured.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { cardInstallments } from '@/lib/pix';
import { ApiError } from './errors';
import { expirePreferences, isMercadoPagoId, mercadoPagoConfig } from './mercadopago';
import { rpc } from './rpc';
import { authAdminClient } from './supabase';

export type AsaasConfig = { apiKey: string; baseUrl: string; sandbox: boolean; webhookToken: string | null };

/**
 * ASAAS_API_KEY: "$aact_hmlg_..." (sandbox) or "$aact_prod_..." (produção).
 * The leading "$" may be omitted: .env files expand "$name", so writing the key
 * without it avoids a silently empty value. A production key is refused outside
 * APP_ENV=production, so local tests can never charge for real.
 */
export function asaasConfig(source: Record<string, string | undefined> = process.env): AsaasConfig | null {
  const raw = source.ASAAS_API_KEY?.trim();
  if (!raw) return null;
  const apiKey = raw.startsWith('aact_') ? `$${raw}` : raw;
  const sandbox = apiKey.startsWith('$aact_hmlg_');
  const production = apiKey.startsWith('$aact_prod_');
  if ((!sandbox && !production) || apiKey.length < 30) return null;
  if (production && source.APP_ENV !== 'production') return null;
  const token = source.ASAAS_WEBHOOK_TOKEN?.trim();
  return { apiKey, sandbox, baseUrl: sandbox ? 'https://api-sandbox.asaas.com/v3' : 'https://api.asaas.com/v3', webhookToken: token && token.length >= 32 ? token : null };
}

type Fetch = typeof fetch;
async function call<T>(config: AsaasConfig, path: string, init: { method: string; body?: unknown }, fetcher: Fetch = fetch): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(`${config.baseUrl}${path}`, {
      method: init.method, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { access_token: config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'studio-spinning-app' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE');
  }
  if (!response.ok) {
    // Never log the key or the payer: only the status and Asaas' error codes.
    const detail = await response.json().catch(() => null) as { errors?: { code?: string }[] } | null;
    console.error(JSON.stringify({ code: 'ASAAS_REQUEST_FAILED', status: response.status, path: path.split('/').slice(0, 2).join('/'), errors: detail?.errors?.map(e => e.code).slice(0, 3) }));
    throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE');
  }
  return response.json() as Promise<T>;
}

export type LinkInput = { method: 'boleto' | 'card'; amountCents: number; planName: string; reference: string; maxInstallments: number; successUrl: string };
/** Payment link of ONE method: boleto always single payment; card up to maxInstallments. */
export function paymentLinkBody(input: LinkInput) {
  const installments = input.method === 'card' ? cardInstallments(input.amountCents, input.maxInstallments) : 1;
  return {
    name: `Sprint Club Holambra · ${input.planName}`.slice(0, 120),
    description: `Plano ${input.planName} (pedido ${input.reference})`.slice(0, 500),
    billingType: input.method === 'boleto' ? 'BOLETO' : 'CREDIT_CARD',
    chargeType: installments > 1 ? 'INSTALLMENT' : 'DETACHED',
    ...(installments > 1 ? { maxInstallmentCount: installments } : {}),
    value: Math.round(input.amountCents) / 100,
    dueDateLimitDays: 3,
    externalReference: input.reference,
    notificationEnabled: false,
    callback: { successUrl: input.successUrl, autoRedirect: true },
  };
}

export async function createPaymentLink(config: AsaasConfig, input: LinkInput, fetcher?: Fetch) {
  const link = await call<{ id?: string; url?: string }>(config, '/paymentLinks', { method: 'POST', body: paymentLinkBody(input) }, fetcher);
  if (typeof link.id !== 'string' || typeof link.url !== 'string' || !/^https:\/\/\S+$/.test(link.url)) throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE');
  return { id: link.id, url: link.url };
}

/**
 * A sandbox key on the real site: anyone could "pay" with test money and get a real
 * plan. There, nothing is offered to the students and no payment notice is accepted.
 */
export function testKeyOnRealSite(config: AsaasConfig | null, appEnv = process.env.APP_ENV) { return !!config?.sandbox && appEnv === 'production'; }
/**
 * Can the students pay through Asaas (Pix, boleto and card)? Only with the webhook, which is
 * what frees the plan: without it the student would pay and stay without a plan.
 */
export function asaasEnabled(config: AsaasConfig | null, appEnv = process.env.APP_ENV): config is AsaasConfig { return !!config?.webhookToken && !testKeyOnRealSite(config, appEnv); }
/**
 * Boleto and card are offered only with ASAAS_BOLETO_CARD=on. Off since 31/12/2026: on the
 * Studio's Asaas account the card was being refused and the boleto failing on the Asaas page. Automatic Pix and the
 * webhook do not depend on it, so a boleto already issued still frees the plan when paid.
 */
export function boletoCardEnabled(config: AsaasConfig | null, flag = process.env.ASAAS_BOLETO_CARD): config is AsaasConfig { return flag?.trim() === 'on' && asaasEnabled(config); }

type PixAddressKey = { key?: string; type?: string; status?: string };
/** The account's Pix key that receives the payments; a random key (EVP) first, since the payer can see it. */
export async function pixAddressKey(config: AsaasConfig, fetcher?: Fetch): Promise<string | null> {
  const { data } = await call<{ data?: PixAddressKey[] }>(config, '/pix/addressKeys?status=ACTIVE&limit=100', { method: 'GET' }, fetcher);
  const keys = (data ?? []).filter(item => typeof item.key === 'string' && item.key && (item.status ?? 'ACTIVE') === 'ACTIVE');
  return (keys.find(item => item.type === 'EVP') ?? keys[0])?.key ?? null;
}

/** One Pix code for ONE order: fixed value, single payment, no payer data needed. */
export async function createPixCode(config: AsaasConfig, input: { amountCents: number; reference: string }, fetcher?: Fetch) {
  const addressKey = await pixAddressKey(config, fetcher);
  if (!addressKey) { console.error(JSON.stringify({ code: 'ASAAS_PIX_KEY_MISSING' })); throw new ApiError(503, 'PAYMENT_PROVIDER_UNCONFIGURED'); }
  const code = await call<{ id?: string; payload?: string }>(config, '/pix/qrCodes/static', { method: 'POST', body: {
    addressKey, description: input.reference, value: Math.round(input.amountCents) / 100, format: 'PAYLOAD', allowsMultiplePayments: false, externalReference: input.reference } }, fetcher);
  if (typeof code.id !== 'string' || !code.id || typeof code.payload !== 'string' || !/^000201/.test(code.payload) || code.payload.length > 1000) throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE');
  return { id: code.id, payload: code.payload };
}

/** Best effort: returns the links that are now inactive (deleted, or already gone: 404). Never throws. */
export async function deactivatePaymentLinks(config: AsaasConfig, ids: string[], fetcher: Fetch = fetch, kind: 'link' | 'pix' = 'link'): Promise<string[]> {
  const results = await Promise.all(ids.map(async id => {
    try {
      const response = await fetcher(`${config.baseUrl}/${kind === 'pix' ? 'pix/qrCodes/static' : 'paymentLinks'}/${encodeURIComponent(id)}`, { method: 'DELETE', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { access_token: config.apiKey, Accept: 'application/json', 'User-Agent': 'studio-spinning-app' } });
      // A Pix code already used may refuse the deletion (400): it is single-use, so it is closed anyway.
      return response.ok || response.status === 404 || (kind === 'pix' && response.status === 400) ? id : null;
    } catch { return null; }
  }));
  return results.filter((id): id is string => id !== null);
}

/**
 * Closes the Asaas links and Mercado Pago pages of orders that left "pending" by any path
 * (paid, confirmed by the admin, rejected, replaced, cancelled, anonymized), so nobody pays
 * an order twice. Runs after each paid webhook and every 5 minutes with the notifications job.
 * Never throws; links that failed stay listed and are retried next time.
 */
export async function closeStaleLinks(config: AsaasConfig | null = asaasConfig(), service?: ReturnType<typeof serviceAsaas>, fetcher?: Fetch, mercadoPago = mercadoPagoConfig()) {
  if (!config && !mercadoPago) return 0; // Without a provider: no database client, nothing to do.
  try {
    service ??= serviceAsaas();
    const { linkIds, pixIds = [] } = await service.stale();
    if (!linkIds.length && !pixIds.length) return 0;
    const pages = linkIds.filter(isMercadoPagoId); const links = linkIds.filter(id => !isMercadoPagoId(id));
    const closed = (await Promise.all([config ? deactivatePaymentLinks(config, links, fetcher) : [], config ? deactivatePaymentLinks(config, pixIds, fetcher, 'pix') : [],
      // Without its key a page can never be closed: leave the list, which is short and shared with the Pix codes.
      mercadoPago ? expirePreferences(mercadoPago, pages, fetcher) : pages])).flat();
    if (closed.length) await service.closed(closed);
    return closed.length;
  } catch { return 0; }
}

/** Asaas sends the token configured in the webhook as the "asaas-access-token" header. */
export function webhookAuthorized(request: Request, config: AsaasConfig | null): 'ok' | 'unauthorized' | 'unconfigured' {
  if (!config?.webhookToken) return 'unconfigured';
  const given = request.headers.get('asaas-access-token') ?? '';
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return given.length > 0 && timingSafeEqual(digest(given), digest(config.webhookToken)) ? 'ok' : 'unauthorized';
}

export type AsaasEvent = { id: string; event: string; payment: { id: string | null; paymentLink: string | null; pixQrCodeId: string | null; externalReference: string | null; billingType: string | null; installment: string | null; value: number | null } };
/** Only the fields we use; Asaas adds fields without notice, so unknown ones are ignored. */
export function parseEvent(value: unknown): AsaasEvent | null {
  if (!value || typeof value !== 'object') return null;
  const body = value as Record<string, unknown>; const payment = (body.payment ?? {}) as Record<string, unknown>;
  // What the database can never store (a NUL character, an absurd amount) counts as missing: refusing the same
  // notice again and again would make Asaas pause the queue, and no plan would be freed.
  const text = (v: unknown, max = 100) => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\u0000') ? v : null;
  const id = text(body.id); const event = text(body.event, 80);
  if (!id || !event) return null;
  return { id, event, payment: { id: text(payment.id), paymentLink: text(payment.paymentLink), pixQrCodeId: text(payment.pixQrCodeId), externalReference: text(payment.externalReference), billingType: text(payment.billingType, 30), installment: text(payment.installment), value: typeof payment.value === 'number' && Math.abs(payment.value) <= 1e9 ? payment.value : null } };
}

const noStore = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache' };
type WebhookDeps = { config?: AsaasConfig | null; record?: (event: AsaasEvent) => Promise<AsaasEventResult>; closeLinks?: (config: AsaasConfig) => Promise<unknown>; afterPaid?: () => Promise<unknown> };
/**
 * POST /api/webhooks/asaas. Asaas only counts HTTP 200 as delivered and pauses
 * the queue after 15 failures in a row, so: 401 only for a wrong token, 200 for
 * anything we understood or deliberately ignore, 503 only when the database
 * could not record it (Asaas retries later). Answers well under 10 s.
 */
export async function asaasWebhookResponse(request: Request, deps: WebhookDeps = {}): Promise<Response> {
  const config = deps.config === undefined ? asaasConfig() : deps.config;
  const auth = webhookAuthorized(request, config);
  if (auth !== 'ok') return Response.json({ ok: false }, { status: auth === 'unconfigured' ? 503 : 401, headers: noStore });
  if (testKeyOnRealSite(config)) { console.warn(JSON.stringify({ code: 'ASAAS_TEST_EVENT_IGNORED' })); return Response.json({ ok: true, ignored: true }, { status: 200, headers: noStore }); }
  const event = parseEvent(await request.json().catch(() => null));
  if (!event) return Response.json({ ok: true, ignored: true }, { status: 200, headers: noStore });
  let result: AsaasEventResult;
  try { result = await (deps.record ?? serviceAsaas().event)(event); }
  catch { console.error(JSON.stringify({ code: 'ASAAS_EVENT_NOT_RECORDED' })); return Response.json({ ok: false }, { status: 503, headers: noStore }); }
  if (result.outcome === 'paid') {
    // Close every link of the order and send the "pagamento confirmado" notice now (both best effort).
    await Promise.allSettled([(deps.closeLinks ?? (c => closeStaleLinks(c)))(config!), deps.afterPaid?.()]);
  }
  if (['paid_twice', 'needs_review', 'unknown_payment', 'not_pending', 'amount_mismatch', 'discount_used'].includes(result.outcome)) console.warn(JSON.stringify({ code: 'ASAAS_EVENT_REVIEW', outcome: result.outcome, event: event.event }));
  return Response.json({ ok: true }, { status: 200, headers: noStore });
}

export type AsaasEventResult = { outcome: string; paymentId?: string; linkIds?: string[] };
export const serviceAsaas = (client: SupabaseClient = authAdminClient()) => ({
  attach: (body: { paymentId: string; linkId: string; url: string; method: 'boleto' | 'card' }) => rpc(client, 'studio_asaas', { p_action: 'checkout.attach', p_body: body }, true),
  attachPix: (body: { paymentId: string; linkId: string; payload: string }) => rpc(client, 'studio_asaas', { p_action: 'checkout.attach', p_body: { ...body, method: 'pix' } }, true),
  event: (body: AsaasEvent) => rpc<AsaasEventResult>(client, 'studio_asaas', { p_action: 'event', p_body: body }, true),
  stale: () => rpc<{ linkIds: string[]; pixIds?: string[] }>(client, 'studio_asaas', { p_action: 'links.stale', p_body: {} }, true),
  closed: (linkIds: string[]) => rpc(client, 'studio_asaas', { p_action: 'links.closed', p_body: { linkIds } }, true),
});
