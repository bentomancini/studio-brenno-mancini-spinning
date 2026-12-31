import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeStaleLinks, type AsaasConfig } from '@/lib/server/asaas';
import { createPreference, expirePreferences, getPayment, isMercadoPagoUrl, mercadoPagoConfig, mercadoPagoEnabled, mercadoPagoStatus, paymentEvent, preferenceBody, recentPayments, webhookAuthorized, type MercadoPagoConfig } from '@/lib/server/mercadopago';
import { mercadoPagoWebhookResponse, syncMercadoPago } from '@/lib/server/mercadopago-webhook';

const SECRET = 'assinatura-secreta-de-teste-0123456789'; const REFERENCE = 'SBMABC123456DEF';
let keys = 0; // The account of each key is looked up once: a new key per test.
const token = () => `APP_USR-${String(++keys).padStart(16, '0')}-010101-${'a'.repeat(32)}-1`;
const config = (over: Partial<MercadoPagoConfig> = {}): MercadoPagoConfig => ({ accessToken: token(), webhookSecret: SECRET, audience: 'everyone', ...over });
const input = { method: 'card' as const, amountCents: 28000, planName: 'Pacote de 5 aulas', reference: REFERENCE, maxInstallments: 3,
  successUrl: 'https://studio.example/aluno/planos?pagamento=mercadopago', failureUrl: 'https://studio.example/aluno/planos?pagamento=nao-concluido', webhookUrl: 'https://studio.example/api/webhooks/mercadopago' };
const PAGE = { id: '123-abc', init_point: 'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=123-abc' };
type Reply = Response | (() => Response);
const provider = (replies: Record<string, Reply>) => vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url, init) => {
  const reply = replies[`${init?.method} ${new URL(url).pathname}`]; if (!reply) throw new Error(`unexpected ${init?.method} ${url}`);
  return typeof reply === 'function' ? reply() : reply.clone();
});
const as = (fetcher: unknown) => fetcher as typeof fetch;
const paid = (over: Record<string, unknown> = {}) => ({ id: 987654321, status: 'approved', status_detail: 'accredited', external_reference: REFERENCE, payment_type_id: 'credit_card', transaction_amount: 280, currency_id: 'BRL', ...over });

beforeEach(() => { vi.stubEnv('APP_ENV', 'test'); vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('configuration', () => {
  test('off by default; needs a whole key and the webhook secret; "teste" shows it only to the owners', () => {
    expect(mercadoPagoConfig({})).toBeNull(); expect(mercadoPagoConfig({ MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-curta' })).toBeNull(); expect(mercadoPagoConfig({ MERCADOPAGO_ACCESS_TOKEN: 'outra coisa qualquer' })).toBeNull();
    const env = { MERCADOPAGO_ACCESS_TOKEN: ` ${token()} `, MERCADOPAGO_WEBHOOK_SECRET: SECRET };
    const seen = (flag?: string, over = {}) => { const found = mercadoPagoConfig({ ...env, MERCADOPAGO_BOLETO_CARD: flag, ...over }); return [mercadoPagoEnabled(found, true), mercadoPagoEnabled(found, false)]; };
    expect(seen()).toEqual([false, false]); expect(seen('off')).toEqual([false, false]); expect(seen('sim')).toEqual([false, false]);
    expect(seen('teste')).toEqual([true, false]); expect(seen(' ON ')).toEqual([true, true]);
    expect(seen('on', { MERCADOPAGO_WEBHOOK_SECRET: '' })).toEqual([false, false]); expect(seen('on', { MERCADOPAGO_WEBHOOK_SECRET: 'curta' })).toEqual([false, false]);
    expect(mercadoPagoEnabled(null, true)).toBe(false);
  });
  test('what the owners read about it', async () => {
    const real = () => provider({ 'GET /users/me': Response.json({ tags: ['normal'], email: 'studio@example.invalid' }) }); const fake = () => provider({ 'GET /users/me': Response.json({ tags: ['normal', 'test_user'] }) });
    const status = (over: Record<string, string>, fetcher = real()) => mercadoPagoStatus({ MERCADOPAGO_ACCESS_TOKEN: token(), MERCADOPAGO_WEBHOOK_SECRET: SECRET, ...over }, as(fetcher));
    expect(await mercadoPagoStatus({})).toBe('off'); expect(await status({ MERCADOPAGO_ACCESS_TOKEN: 'x' })).toBe('bad_key'); expect(await status({ MERCADOPAGO_WEBHOOK_SECRET: '' })).toBe('no_webhook');
    vi.stubEnv('APP_ENV', 'production');
    expect(await status({})).toBe('hidden'); expect(await status({ MERCADOPAGO_BOLETO_CARD: 'teste' })).toBe('testing'); expect(await status({ MERCADOPAGO_BOLETO_CARD: 'on' })).toBe('ready');
    expect(await status({ MERCADOPAGO_BOLETO_CARD: 'on' }, fake())).toBe('wrong_account'); expect(await status({ MERCADOPAGO_ACCESS_TOKEN: `TEST-${'1'.repeat(40)}` })).toBe('wrong_account');
    expect(await status({}, provider({ 'GET /users/me': Response.json({}, { status: 401 }) }))).toBe('unavailable');
  });
});

describe('payment page', () => {
  test('card: no boleto and no Pix, up to the installments of the admin; boleto: only boleto, single payment', () => {
    const excluded = (method: 'card' | 'boleto') => preferenceBody({ ...input, method }).payment_methods.excluded_payment_types.map(item => item.id);
    expect(excluded('card')).toEqual(['bank_transfer', 'ticket']); expect(excluded('boleto')).toEqual(['bank_transfer', 'credit_card', 'debit_card', 'prepaid_card']);
    expect(preferenceBody(input).payment_methods.installments).toBe(3); expect(preferenceBody({ ...input, method: 'boleto' }).payment_methods.installments).toBe(1);
    expect(preferenceBody({ ...input, amountCents: 900, maxInstallments: 12 }).payment_methods.installments).toBe(1);
  });
  test('exact value, order reference, the way back and the notice address; nothing about the student', () => {
    const body = preferenceBody({ ...input, amountCents: 38990 });
    expect(body).toMatchObject({ external_reference: REFERENCE, auto_return: 'approved', notification_url: 'https://studio.example/api/webhooks/mercadopago?source_news=webhooks', back_urls: { success: input.successUrl, pending: input.successUrl, failure: input.failureUrl } });
    expect(body.items).toEqual([{ id: REFERENCE, title: 'Sprint Club Holambra · Pacote de 5 aulas', description: `Plano Pacote de 5 aulas (pedido ${REFERENCE})`, quantity: 1, currency_id: 'BRL', unit_price: 389.9 }]);
    expect(body).not.toHaveProperty('payer');
    // Mercado Pago refuses addresses of this computer.
    const local = preferenceBody({ ...input, successUrl: 'http://localhost:3000/aluno/planos', webhookUrl: 'http://localhost:3000/api/webhooks/mercadopago' });
    expect(local).not.toHaveProperty('auto_return'); expect(local).not.toHaveProperty('notification_url');
  });
  test('creates it with the key in Authorization and records it with the mp_ prefix; the account is looked up once', async () => {
    const fetcher = provider({ 'GET /users/me': Response.json({ tags: ['test_user'] }), 'POST /checkout/preferences': Response.json(PAGE, { status: 201 }) }); const current = config();
    expect(await createPreference(current, input, as(fetcher))).toEqual({ id: 'mp_123-abc', url: PAGE.init_point }); await createPreference(current, input, as(fetcher));
    expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/users/me', '/checkout/preferences', '/checkout/preferences']);
    expect(fetcher.mock.calls[1][1]?.headers).toMatchObject({ Authorization: `Bearer ${current.accessToken}` }); expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual(preferenceBody(input));
  });
  test('test money never on the real site, real money never outside it: no page is created', async () => {
    const account = (tags: string[], email = 'x@example.invalid') => provider({ 'GET /users/me': Response.json({ tags, email }) });
    for (const [env, fetcher] of [['production', account(['test_user'])], ['production', account(['normal'], 'test_user_1@testuser.com')], ['test', account(['normal'])]] as const) {
      vi.stubEnv('APP_ENV', env); await expect(createPreference(config(), input, as(fetcher))).rejects.toMatchObject({ status: 503, code: 'PAYMENT_PROVIDER_UNCONFIGURED' }); expect(fetcher).toHaveBeenCalledTimes(1);
    }
    vi.stubEnv('APP_ENV', 'production'); const none = provider({}); await expect(createPreference(config({ accessToken: `TEST-${'1'.repeat(40)}` }), input, as(none))).rejects.toMatchObject({ status: 503 }); expect(none).not.toHaveBeenCalled();
  });
  test('an error or a strange address is a safe 502, and the log never has the key', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {}); const me = { 'GET /users/me': Response.json({ tags: ['test_user'] }) }; const current = config();
    for (const reply of [Response.json({ error: 'invalid_token', cause: [{ code: 1, description: 'x' }] }, { status: 401 }), new Response('<html>', { status: 200 }), Response.json({ ...PAGE, init_point: 'https://mercadopago.com.br.evil.example/x' }), Response.json({ ...PAGE, init_point: 'javascript:alert(1)' }), Response.json({ ...PAGE, id: 5 })])
      await expect(createPreference(current, input, as(provider({ ...me, 'POST /checkout/preferences': reply })))).rejects.toMatchObject({ status: 502, code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
    expect(JSON.stringify(log.mock.calls)).toContain('invalid_token'); expect(JSON.stringify(log.mock.calls)).not.toContain(current.accessToken);
    expect(isMercadoPagoUrl('https://sandbox.asaas.com/c/1')).toBe(false); expect(isMercadoPagoUrl('nada')).toBe(false); expect(isMercadoPagoUrl(PAGE.init_point)).toBe(true);
  });
});

describe('closing the pages of finished orders', () => {
  const asaas: AsaasConfig = { apiKey: '$aact_hmlg_000000000000000000000000000000', baseUrl: 'https://api-sandbox.asaas.com/v3', sandbox: true, webhookToken: null };
  const service = (linkIds: string[], pixIds: string[] = []) => ({ stale: vi.fn(async () => ({ linkIds, pixIds })), closed: vi.fn(async () => ({ ok: true })) });
  test('a page expires in a minute; refused for good counts as done, no answer is tried again', async () => {
    const fetcher = provider({ 'PUT /checkout/preferences/ok': Response.json({}), 'PUT /checkout/preferences/gone': Response.json({}, { status: 404 }), 'PUT /checkout/preferences/bad': Response.json({}, { status: 400 }), 'PUT /checkout/preferences/busy': Response.json({}, { status: 500 }) });
    expect(await expirePreferences(config(), ['mp_ok', 'mp_gone', 'mp_bad', 'mp_busy', 'mp_offline'], as(fetcher), Date.UTC(2027, 0, 5, 12))).toEqual(['mp_ok', 'mp_gone', 'mp_bad']);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ expires: true, expiration_date_from: '2027-01-04T09:00:00.000-03:00', expiration_date_to: '2027-01-05T09:01:00.000-03:00' });
  });
  test('each link goes to its own company; Asaas links and Pix codes are closed exactly as before', async () => {
    const list = service(['lnk_1', 'mp_page'], ['qr_1']); const fetcher = vi.fn(async () => new Response('{}'));
    expect(await closeStaleLinks(asaas, list as never, as(fetcher), config())).toBe(3); expect(list.closed).toHaveBeenCalledWith(['lnk_1', 'qr_1', 'mp_page']);
    expect((fetcher.mock.calls as unknown as [string, RequestInit][]).map(([url, init]) => `${init.method} ${url}`)).toEqual(['DELETE https://api-sandbox.asaas.com/v3/paymentLinks/lnk_1', 'DELETE https://api-sandbox.asaas.com/v3/pix/qrCodes/static/qr_1', 'PUT https://api.mercadopago.com/checkout/preferences/page']);
  });
  test('without the Mercado Pago key its pages never hold the Pix queue; without Asaas its links wait', async () => {
    const fetcher = vi.fn(async () => new Response('{}')); const list = service(['mp_page'], ['qr_1']);
    expect(await closeStaleLinks(asaas, list as never, as(fetcher), null)).toBe(2); expect(fetcher).toHaveBeenCalledTimes(1); expect(list.closed).toHaveBeenCalledWith(['qr_1', 'mp_page']);
    const other = service(['lnk_1', 'mp_page']); expect(await closeStaleLinks(null, other as never, as(fetcher), config())).toBe(1); expect(other.closed).toHaveBeenCalledWith(['mp_page']);
  });
});

describe('what a payment means', () => {
  test('approved frees the plan; refunds and disputes are for the owners to check; the rest is nothing', () => {
    expect(paymentEvent(paid())).toEqual({ id: 'mp_987654321_PAYMENT_CONFIRMED', event: 'PAYMENT_CONFIRMED', payment: { id: 'mp_987654321', paymentLink: null, pixQrCodeId: null, externalReference: REFERENCE, installment: null, billingType: 'CREDIT_CARD', value: 280 } });
    expect(paymentEvent(paid({ payment_type_id: 'ticket' }))?.payment.billingType).toBe('BOLETO'); expect(paymentEvent(paid({ payment_type_id: 'account_money' }))?.payment.billingType).toBe('CREDIT_CARD'); expect(paymentEvent(paid({ payment_type_id: 'bank_transfer' }))?.payment.billingType).toBe('PIX');
    const event = (over: Record<string, unknown>) => paymentEvent(paid(over))?.event ?? null;
    expect(event({ status_detail: 'partially_refunded' })).toBe('PAYMENT_PARTIALLY_REFUNDED'); expect(event({ status: 'refunded' })).toBe('PAYMENT_REFUNDED'); expect(event({ status: 'charged_back' })).toBe('PAYMENT_CHARGEBACK_REQUESTED'); expect(event({ status: 'in_mediation' })).toBe('PAYMENT_CHARGEBACK_DISPUTE');
    for (const status of ['pending', 'in_process', 'authorized', 'rejected', 'cancelled', undefined]) expect(event({ status }), String(status)).toBeNull();
  });
  test('a sale that is not from this site, another currency or a strange id is ignored', () => {
    for (const over of [{ external_reference: null }, { external_reference: 'venda-na-maquininha' }, { external_reference: `${REFERENCE}x` }, { currency_id: 'ARS' }, { id: null }, { id: '1;drop' }]) expect(paymentEvent(paid(over)), JSON.stringify(over)).toBeNull();
    expect(paymentEvent(paid({ transaction_amount: '280' }))?.payment.value).toBeNull();
    expect(paymentEvent(paid())!.id).toMatch(/^[\w-]{1,100}$/); // The address of "Já resolvi" accepts it.
  });
});

describe('webhook', () => {
  const hook = (over: { id?: string; type?: string; secret?: string; signature?: string | null; requestId?: string; body?: string } = {}) => {
    const id = over.id ?? '987654321'; const requestId = over.requestId ?? 'req-1'; const ts = '1798700000';
    const v1 = createHmac('sha256', over.secret ?? SECRET).update(`id:${id};request-id:${requestId};ts:${ts};`).digest('hex'); const signature = over.signature === undefined ? `ts=${ts},v1=${v1}` : over.signature;
    return new Request(`https://studio.example/api/webhooks/mercadopago?source_news=webhooks&data.id=${id}&type=${over.type ?? 'payment'}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': requestId, ...(signature === null ? {} : { 'x-signature': signature }) },
      body: over.body ?? JSON.stringify({ type: over.type ?? 'payment', action: 'payment.updated', data: { id } }) });
  };
  test('signature of the official example format; anything else is refused before reading or recording', async () => {
    const current = config(); const payment = vi.fn(); const record = vi.fn();
    expect(webhookAuthorized(hook(), current)).toBe('ok');
    for (const request of [hook({ signature: null }), hook({ secret: 'outra-assinatura-qualquer' }), hook({ signature: 'ts=1,v1=abc' }), hook({ signature: `v1=${'0'.repeat(64)}` }), hook({ signature: `ts=1798700000,v1=${'0'.repeat(64)}` })]) expect((await mercadoPagoWebhookResponse(request, { config: current, payment, record })).status).toBe(401);
    expect((await mercadoPagoWebhookResponse(hook(), { config: null, payment, record })).status).toBe(503); expect((await mercadoPagoWebhookResponse(hook(), { config: { ...current, webhookSecret: null }, payment, record })).status).toBe(503);
    expect(payment).not.toHaveBeenCalled(); expect(record).not.toHaveBeenCalled();
  });
  test('paid: the situation comes from Mercado Pago, not from the notice; closes the other ways and sends the e-mail', async () => {
    const payment = vi.fn(async () => paid()); const record = vi.fn(async () => ({ outcome: 'paid' })); const closeLinks = vi.fn(async () => 1); const afterPaid = vi.fn(async () => { throw new Error('mail'); }); const current = config();
    expect((await mercadoPagoWebhookResponse(hook({ body: JSON.stringify({ status: 'approved', data: { id: '1' } }) }), { config: current, payment, record, closeLinks, afterPaid })).status).toBe(200);
    expect(payment).toHaveBeenCalledWith(current, '987654321'); expect(record).toHaveBeenCalledWith(paymentEvent(paid())); expect(closeLinks).toHaveBeenCalledTimes(1); expect(afterPaid).toHaveBeenCalledTimes(1);
  });
  test('waiting, refused, unknown, repeated and other subjects answer 200 and free nothing', async () => {
    const record = vi.fn(async () => ({ outcome: 'duplicate' })); const closeLinks = vi.fn(async () => 0); const run = (request: Request, found: unknown) => mercadoPagoWebhookResponse(request, { config: config(), payment: async () => found as never, record, closeLinks });
    for (const [request, found] of [[hook(), paid({ status: 'pending' })], [hook(), paid({ status: 'rejected' })], [hook(), null], [hook({ type: 'merchant_order' }), paid()], [hook({ id: 'abc' }), paid()]] as const) expect((await run(request, found)).status).toBe(200);
    expect(record).not.toHaveBeenCalled(); expect((await run(hook(), paid())).status).toBe(200); expect(record).toHaveBeenCalledTimes(1); expect(closeLinks).not.toHaveBeenCalled();
  });
  test('Mercado Pago or the database did not answer: 503, so the notice comes again', async () => {
    const down = async () => { throw new Error('down'); };
    expect((await mercadoPagoWebhookResponse(hook(), { config: config(), payment: down })).status).toBe(503); expect((await mercadoPagoWebhookResponse(hook(), { config: config(), payment: async () => paid(), record: down })).status).toBe(503);
  });
  test('reading a payment: 404 is "none" (the panel simulates with an id that does not exist), other errors are errors', async () => {
    expect(await getPayment(config(), '123456', as(provider({ 'GET /v1/payments/123456': Response.json({}, { status: 404 }) })))).toBeNull();
    await expect(getPayment(config(), '1', as(provider({ 'GET /v1/payments/1': Response.json({}, { status: 500 }) })))).rejects.toMatchObject({ status: 502 }); await expect(getPayment(config(), '1', as(provider({ 'GET /v1/payments/1': new Response('x') })))).rejects.toMatchObject({ status: 502 });
    expect(await getPayment(config(), '1', as(provider({ 'GET /v1/payments/1': Response.json(paid()) })))).toEqual(paid());
  });
});

describe('safety net of the 5-minute job', () => {
  test('frees who paid without the notice arriving; one failure does not hold the others', async () => {
    const record = vi.fn(async (event: { id: string }) => { if (event.id.startsWith('mp_1_')) throw new Error('db'); return { outcome: event.id.startsWith('mp_2_') ? 'duplicate' : 'paid' }; }); const closeLinks = vi.fn(async () => 1); const afterPaid = vi.fn(async () => {});
    expect(await syncMercadoPago({ config: config(), recent: async () => [paid({ id: 1 }), paid({ id: 2 }), paid({ id: 3 }), paid({ id: 4, status: 'pending' })], record, closeLinks, afterPaid })).toBe(1);
    expect(record).toHaveBeenCalledTimes(3); expect(closeLinks).toHaveBeenCalledTimes(1); expect(afterPaid).toHaveBeenCalledTimes(1);
  });
  test('nothing to do without Mercado Pago, and it never throws', async () => {
    const recent = vi.fn(async () => { throw new Error('down'); }); expect(await syncMercadoPago({ config: null, recent })).toBe(0); expect(recent).not.toHaveBeenCalled(); expect(await syncMercadoPago({ config: config(), recent })).toBe(0);
  });
  test('asks for what changed in the last day', async () => {
    const fetcher = provider({ 'GET /v1/payments/search': Response.json({ results: [paid()] }) }); expect(await recentPayments(config(), as(fetcher))).toEqual([paid()]);
    expect(Object.fromEntries(new URL(fetcher.mock.calls[0][0]).searchParams)).toEqual({ sort: 'date_last_updated', criteria: 'desc', range: 'date_last_updated', begin_date: 'NOW-1DAYS', end_date: 'NOW', limit: '50' });
    expect(await recentPayments(config(), as(provider({ 'GET /v1/payments/search': Response.json({}) })))).toEqual([]);
  });
});
