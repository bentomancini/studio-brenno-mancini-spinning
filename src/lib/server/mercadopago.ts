import 'server-only';
// Mercado Pago (Checkout Pro): boleto and card, paid on a Mercado Pago page. The student types
// their own data there: this server never sees a document number or a card. Pix stays on Asaas.
// Optional integration: everything returns null/false while unconfigured.
//
// The database functions are the ones Asaas already uses (studio_asaas): a page of Mercado Pago is
// recorded with the "mp_" prefix, and its payments arrive there with the same event names. That is
// why turning this on or off needs no migration and changes nothing in the automatic Pix.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { cardInstallments } from '@/lib/pix';
import type { MercadoPagoStatusDTO } from '@/contracts';
import type { AsaasEvent, LinkInput } from './asaas';
import { ApiError } from './errors';

const API = 'https://api.mercadopago.com';
const PREFIX = 'mp_';
/** Who sees boleto and card: nobody, only the owners of the Studio (a real payment before opening), or everyone. */
type Audience = 'off' | 'owners' | 'everyone';
export type MercadoPagoConfig = { accessToken: string; webhookSecret: string | null; audience: Audience };

export function mercadoPagoConfig(source: Record<string, string | undefined> = process.env): MercadoPagoConfig | null {
  const accessToken = source.MERCADOPAGO_ACCESS_TOKEN?.trim() ?? '';
  if (!/^(APP_USR|TEST)-[\w-]{20,300}$/.test(accessToken)) return null;
  const secret = source.MERCADOPAGO_WEBHOOK_SECRET?.trim() ?? ''; const flag = source.MERCADOPAGO_BOLETO_CARD?.trim().toLowerCase();
  return { accessToken, webhookSecret: secret.length >= 16 ? secret : null, audience: flag === 'on' ? 'everyone' : flag === 'teste' ? 'owners' : 'off' };
}
/** Offered to this person? Only with the webhook secret: its notice is what frees the plan. */
export function mercadoPagoEnabled(config: MercadoPagoConfig | null, owner: boolean): config is MercadoPagoConfig {
  return !!config?.webhookSecret && (config.audience === 'everyone' || config.audience === 'owners' && owner);
}

export const isMercadoPagoId = (linkId: string) => linkId.startsWith(PREFIX);
export function isMercadoPagoUrl(url: string) {
  try { const { protocol, hostname } = new URL(url); return protocol === 'https:' && /(^|\.)mercadopago\.com(\.br)?$/.test(hostname); } catch { return false; }
}

type Fetch = typeof fetch;
const request = (config: MercadoPagoConfig, path: string, init: { method: string; body?: unknown; timeout?: number }, fetcher: Fetch) =>
  fetcher(`${API}${path}`, { method: init.method, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(init.timeout ?? 8000),
    headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'studio-spinning-app' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body) });
/** Never logs the key or the payer: only the status and the error code of Mercado Pago. */
async function failed(response: Response, path: string) {
  const detail = await response.json().catch(() => null) as { error?: unknown; cause?: { code?: unknown }[] } | null;
  console.error(JSON.stringify({ code: 'MERCADOPAGO_REQUEST_FAILED', status: response.status, path, error: String(detail?.error ?? '').slice(0, 60), causes: Array.isArray(detail?.cause) ? detail.cause.map(item => item?.code).slice(0, 3) : undefined }));
}
async function call<T>(config: MercadoPagoConfig, path: string, init: { method: string; body?: unknown; timeout?: number }, fetcher: Fetch = fetch): Promise<T> {
  let response: Response;
  try { response = await request(config, path, init, fetcher); } catch { throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE'); }
  if (!response.ok) { await failed(response, path.split(/[?/]/).slice(1, 3).join('/')); throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE'); }
  try { return await response.json() as T; } catch { throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE'); }
}

const checkedAccounts = new Map<string, boolean>();
/** Test accounts have keys that look like the real ones (APP_USR-), so only the account itself tells. */
async function isTestAccount(config: MercadoPagoConfig, fetcher?: Fetch) {
  if (config.accessToken.startsWith('TEST-')) return true;
  const known = checkedAccounts.get(config.accessToken); if (known !== undefined) return known;
  const me = await call<{ tags?: unknown; email?: unknown }>(config, '/users/me', { method: 'GET' }, fetcher);
  const test = Array.isArray(me.tags) && me.tags.includes('test_user') || typeof me.email === 'string' && /@testuser\.com$/i.test(me.email);
  checkedAccounts.set(config.accessToken, test); return test;
}
/** Test money must never buy a real plan, and a local test must never charge for real. */
async function rightAccount(config: MercadoPagoConfig, fetcher?: Fetch) { return await isTestAccount(config, fetcher) !== (process.env.APP_ENV === 'production'); }

/** Payment page of ONE method. Boleto is always a single payment; card goes up to maxInstallments. */
export function preferenceBody(input: LinkInput & { failureUrl: string; webhookUrl: string }) {
  const { successUrl, failureUrl, webhookUrl } = input;
  const excluded = ['bank_transfer', ...(input.method === 'card' ? ['ticket'] : ['credit_card', 'debit_card', 'prepaid_card'])];
  return {
    items: [{ id: input.reference, title: `Sprint Club Holambra · ${input.planName}`.slice(0, 120), description: `Plano ${input.planName} (pedido ${input.reference})`.slice(0, 250),
      quantity: 1, currency_id: 'BRL', unit_price: Math.round(input.amountCents) / 100 }],
    external_reference: input.reference,
    payment_methods: { excluded_payment_types: excluded.map(id => ({ id })), installments: input.method === 'card' ? cardInstallments(input.amountCents, input.maxInstallments) : 1 },
    back_urls: { success: successUrl, pending: successUrl, failure: failureUrl },
    // Mercado Pago refuses both with an address of this computer (local tests).
    ...(successUrl.startsWith('https://') ? { auto_return: 'approved' } : {}),
    ...(webhookUrl.startsWith('https://') ? { notification_url: `${webhookUrl}?source_news=webhooks` } : {}),
  };
}
export async function createPreference(config: MercadoPagoConfig, input: Parameters<typeof preferenceBody>[0], fetcher?: Fetch) {
  if (!await rightAccount(config, fetcher)) { console.error(JSON.stringify({ code: 'MERCADOPAGO_WRONG_ACCOUNT' })); throw new ApiError(503, 'PAYMENT_PROVIDER_UNCONFIGURED'); }
  const page = await call<{ id?: unknown; init_point?: unknown }>(config, '/checkout/preferences', { method: 'POST', body: preferenceBody(input) }, fetcher);
  if (typeof page.id !== 'string' || !/^[\w-]{1,90}$/.test(page.id) || typeof page.init_point !== 'string' || page.init_point.length > 500 || !isMercadoPagoUrl(page.init_point)) throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE');
  return { id: `${PREFIX}${page.id}`, url: page.init_point };
}

const brasilia = (time: number) => new Date(time - 3 * 3600000).toISOString().replace('Z', '-03:00');
/** Best effort: a page cannot be deleted, so it expires. Returns the ones that are done. Never throws. */
export async function expirePreferences(config: MercadoPagoConfig, linkIds: string[], fetcher: Fetch = fetch, now = Date.now()): Promise<string[]> {
  const results = await Promise.all(linkIds.map(async linkId => {
    try {
      const response = await request(config, `/checkout/preferences/${encodeURIComponent(linkId.slice(PREFIX.length))}`, { method: 'PUT',
        body: { expires: true, expiration_date_from: brasilia(now - 86400000), expiration_date_to: brasilia(now + 60000) } }, fetcher);
      if (response.ok) return linkId;
      await failed(response, 'checkout/preferences');
      // Refused for good: trying again every 5 minutes would only hold the queue of the others.
      return response.status === 400 || response.status === 404 ? linkId : null;
    } catch { return null; }
  }));
  return results.filter((id): id is string => id !== null);
}

export type MercadoPagoPayment = { id?: unknown; status?: unknown; status_detail?: unknown; external_reference?: unknown; payment_type_id?: unknown; transaction_amount?: unknown; currency_id?: unknown };
/** The payment as Mercado Pago has it now; null = there is no such payment (e.g. the "simulate" button of their panel). */
export async function getPayment(config: MercadoPagoConfig, id: string, fetcher: Fetch = fetch): Promise<MercadoPagoPayment | null> {
  let response: Response;
  try { response = await request(config, `/v1/payments/${encodeURIComponent(id)}`, { method: 'GET' }, fetcher); } catch { throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE'); }
  if (response.status === 404) return null;
  if (!response.ok) { await failed(response, 'v1/payments'); throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE'); }
  return await response.json().catch(() => { throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE'); }) as MercadoPagoPayment;
}
/** Everything that changed in the last day, newest first. */
export async function recentPayments(config: MercadoPagoConfig, fetcher?: Fetch): Promise<MercadoPagoPayment[]> {
  const query = new URLSearchParams({ sort: 'date_last_updated', criteria: 'desc', range: 'date_last_updated', begin_date: 'NOW-1DAYS', end_date: 'NOW', limit: '50' });
  const { results } = await call<{ results?: unknown }>(config, `/v1/payments/search?${query}`, { method: 'GET', timeout: 5000 }, fetcher);
  return Array.isArray(results) ? results as MercadoPagoPayment[] : [];
}

/**
 * The payment in the words the database already knows (Asaas' event names); null = nothing to do:
 * still waiting, refused, or a sale that did not come from this site (e.g. the card machine).
 * One id per payment and situation, so a repeated notice counts once.
 */
export function paymentEvent(payment: MercadoPagoPayment): AsaasEvent | null {
  const id = String(payment.id ?? ''); const reference = payment.external_reference;
  if (!/^\d{1,30}$/.test(id) || typeof reference !== 'string' || !/^SBM[0-9A-F]{12}$/.test(reference) || (payment.currency_id ?? 'BRL') !== 'BRL') return null;
  const event = payment.status === 'approved' ? payment.status_detail === 'partially_refunded' ? 'PAYMENT_PARTIALLY_REFUNDED' : 'PAYMENT_CONFIRMED'
    : payment.status === 'refunded' ? 'PAYMENT_REFUNDED' : payment.status === 'charged_back' ? 'PAYMENT_CHARGEBACK_REQUESTED' : payment.status === 'in_mediation' ? 'PAYMENT_CHARGEBACK_DISPUTE' : null;
  if (!event) return null;
  const value = payment.transaction_amount;
  return { id: `${PREFIX}${id}_${event}`, event, payment: { id: `${PREFIX}${id}`, paymentLink: null, pixQrCodeId: null, externalReference: reference, installment: null,
    billingType: payment.payment_type_id === 'ticket' ? 'BOLETO' : payment.payment_type_id === 'bank_transfer' ? 'PIX' : 'CREDIT_CARD',
    value: typeof value === 'number' && Math.abs(value) <= 1e9 ? value : null } };
}

/** x-signature: "ts=...,v1=<hmac-sha256 of id;request-id;ts with the secret of the panel>". */
export function webhookAuthorized(request: Request, config: MercadoPagoConfig | null): 'ok' | 'unauthorized' | 'unconfigured' {
  if (!config?.webhookSecret) return 'unconfigured';
  const parts = new Map((request.headers.get('x-signature') ?? '').split(',').map(part => { const [name, ...rest] = part.split('='); return [name.trim().toLowerCase(), rest.join('=').trim()] as const; }));
  const ts = parts.get('ts') ?? ''; const given = parts.get('v1') ?? '';
  if (!/^\d{1,20}$/.test(ts) || !/^[0-9a-f]{64}$/i.test(given)) return 'unauthorized';
  const id = new URL(request.url).searchParams.get('data.id'); const requestId = request.headers.get('x-request-id');
  const expected = createHmac('sha256', config.webhookSecret).update(`${id ? `id:${id};` : ''}${requestId ? `request-id:${requestId};` : ''}ts:${ts};`).digest();
  return timingSafeEqual(expected, Buffer.from(given, 'hex')) ? 'ok' : 'unauthorized';
}

/** For the owners' screen: ready, or what is missing. */
export async function mercadoPagoStatus(source: Record<string, string | undefined> = process.env, fetcher?: Fetch): Promise<MercadoPagoStatusDTO['status']> {
  if (!source.MERCADOPAGO_ACCESS_TOKEN?.trim()) return 'off';
  const config = mercadoPagoConfig(source); if (!config) return 'bad_key';
  if (!config.webhookSecret) return 'no_webhook';
  try { if (!await rightAccount(config, fetcher)) return 'wrong_account'; } catch { return 'unavailable'; }
  return config.audience === 'everyone' ? 'ready' : config.audience === 'owners' ? 'testing' : 'hidden';
}
