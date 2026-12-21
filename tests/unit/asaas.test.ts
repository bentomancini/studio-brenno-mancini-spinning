import { describe, expect, test, vi } from 'vitest';
import { asaasConfig, asaasWebhookResponse, closeStaleLinks, createPaymentLink, deactivatePaymentLinks, parseEvent, paymentLinkBody, webhookAuthorized, type AsaasConfig } from '@/lib/server/asaas';

const SANDBOX = '$aact_hmlg_000000000000000000000000000000';
const TOKEN = 'webhook-token-for-tests-0123456789abcdef';
const config: AsaasConfig = { apiKey: SANDBOX, baseUrl: 'https://api-sandbox.asaas.com/v3', sandbox: true, webhookToken: TOKEN };
const hook = (body: unknown, token: string | null = TOKEN) => new Request('https://studio.example/api/webhooks/asaas', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'asaas-access-token': token } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const paidEvent = { id: 'evt_1', event: 'PAYMENT_CONFIRMED', dateCreated: '2026-12-15', payment: { id: 'pay_1', paymentLink: 'lnk_1', externalReference: 'SBMABC123456DEF', billingType: 'CREDIT_CARD', value: 279.9, newField: { anything: true } } };

describe('configuration', () => {
  test('sandbox key, with or without the leading "$"; production key only in production', () => {
    expect(asaasConfig({ ASAAS_API_KEY: SANDBOX })).toMatchObject({ sandbox: true, baseUrl: 'https://api-sandbox.asaas.com/v3', webhookToken: null });
    expect(asaasConfig({ ASAAS_API_KEY: SANDBOX.slice(1), ASAAS_WEBHOOK_TOKEN: TOKEN })).toMatchObject({ apiKey: SANDBOX, webhookToken: TOKEN });
    const prod = '$aact_prod_000000000000000000000000000000';
    expect(asaasConfig({ ASAAS_API_KEY: prod, APP_ENV: 'development' })).toBeNull();
    expect(asaasConfig({ ASAAS_API_KEY: prod, APP_ENV: 'production' })).toMatchObject({ sandbox: false, baseUrl: 'https://api.asaas.com/v3' });
    expect(asaasConfig({})).toBeNull();
    expect(asaasConfig({ ASAAS_API_KEY: 'not-a-key' })).toBeNull();
    expect(asaasConfig({ ASAAS_API_KEY: SANDBOX, ASAAS_WEBHOOK_TOKEN: 'short' })?.webhookToken).toBeNull();
  });
});

describe('payment link', () => {
  const base = { amountCents: 27990, planName: 'Pacote 5 aulas', reference: 'SBMABC123456DEF', successUrl: 'https://studio.example/aluno/planos?pagamento=asaas' };
  test('boleto is always single payment, even if the admin allows installments', () => {
    expect(paymentLinkBody({ ...base, method: 'boleto', maxInstallments: 6 })).toMatchObject({ billingType: 'BOLETO', chargeType: 'DETACHED', value: 279.9, externalReference: base.reference, notificationEnabled: false, dueDateLimitDays: 3 });
    expect(paymentLinkBody({ ...base, method: 'boleto', maxInstallments: 6 })).not.toHaveProperty('maxInstallmentCount');
  });
  test('card follows the admin setting (1 = à vista, capped at 12)', () => {
    expect(paymentLinkBody({ ...base, method: 'card', maxInstallments: 1 })).toMatchObject({ billingType: 'CREDIT_CARD', chargeType: 'DETACHED' });
    expect(paymentLinkBody({ ...base, method: 'card', maxInstallments: 3 })).toMatchObject({ chargeType: 'INSTALLMENT', maxInstallmentCount: 3 });
    expect(paymentLinkBody({ ...base, method: 'card', maxInstallments: 40 })).toMatchObject({ maxInstallmentCount: 12 });
  });
  test('create sends the key in access_token, returns id/url; provider errors become a safe 502', async () => {
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => Response.json({ id: 'lnk_9', url: 'https://sandbox.asaas.com/c/lnk_9', active: true }));
    expect(await createPaymentLink(config, { ...base, method: 'card', maxInstallments: 1 }, fetcher as unknown as typeof fetch)).toEqual({ id: 'lnk_9', url: 'https://sandbox.asaas.com/c/lnk_9' });
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://api-sandbox.asaas.com/v3/paymentLinks');
    expect(init?.headers).toMatchObject({ access_token: SANDBOX, 'User-Agent': 'studio-spinning-app' });
    const failing = vi.fn(async () => Response.json({ errors: [{ code: 'invalid_value', description: 'x' }] }, { status: 400 }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(createPaymentLink(config, { ...base, method: 'card', maxInstallments: 1 }, failing as unknown as typeof fetch)).rejects.toMatchObject({ status: 502, code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
    const badUrl = vi.fn(async () => Response.json({ id: 'lnk_x', url: 'javascript:alert(1)' }));
    await expect(createPaymentLink(config, { ...base, method: 'card', maxInstallments: 1 }, badUrl as unknown as typeof fetch)).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
  });
  test('deactivating links never throws', async () => {
    const fetcher = vi.fn(async () => { throw new Error('network'); });
    await expect(deactivatePaymentLinks(config, ['lnk_1', 'lnk_2'], fetcher as unknown as typeof fetch)).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    // Deleted (200) or already gone (404) count as closed; other errors are retried later.
    const mixed = vi.fn(async (url: string) => new Response(null, { status: url.endsWith('lnk_ok') ? 200 : url.endsWith('lnk_gone') ? 404 : 500 }));
    expect(await deactivatePaymentLinks(config, ['lnk_ok', 'lnk_gone', 'lnk_err'], mixed as unknown as typeof fetch)).toEqual(['lnk_ok', 'lnk_gone']);
  });
  test('closing stale links: lists, deactivates and marks only what was closed; no-op without Asaas', async () => {
    const service = { stale: vi.fn(async () => ({ linkIds: ['lnk_ok', 'lnk_err'] })), closed: vi.fn(async () => ({ ok: true })), attach: vi.fn(), event: vi.fn() };
    const fetcher = vi.fn(async (url: string) => new Response(null, { status: url.endsWith('lnk_ok') ? 200 : 500 }));
    expect(await closeStaleLinks(config, service as never, fetcher as unknown as typeof fetch)).toBe(1);
    expect(service.closed).toHaveBeenCalledWith(['lnk_ok']);
    expect(await closeStaleLinks(null, service as never)).toBe(0);
    expect(service.stale).toHaveBeenCalledTimes(1);
  });
});

describe('webhook', () => {
  test('token check: missing/wrong → unauthorized; no token configured → unconfigured', () => {
    expect(webhookAuthorized(hook({}), config)).toBe('ok');
    expect(webhookAuthorized(hook({}, 'wrong'), config)).toBe('unauthorized');
    expect(webhookAuthorized(hook({}, null), config)).toBe('unauthorized');
    expect(webhookAuthorized(hook({}), { ...config, webhookToken: null })).toBe('unconfigured');
    expect(webhookAuthorized(hook({}), null)).toBe('unconfigured');
  });
  test('parser keeps only known fields and tolerates new ones', () => {
    expect(parseEvent(paidEvent)).toEqual({ id: 'evt_1', event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_1', paymentLink: 'lnk_1', externalReference: 'SBMABC123456DEF', billingType: 'CREDIT_CARD', installment: null } });
    expect(parseEvent({ event: 'PAYMENT_CONFIRMED' })).toBeNull();
    expect(parseEvent('x')).toBeNull();
  });
  test('paid: records, closes every link of the order, sends the notice, answers 200', async () => {
    const record = vi.fn(async () => ({ outcome: 'paid', paymentId: 'p1', linkIds: ['lnk_1', 'lnk_2'] }));
    const closeLinks = vi.fn(async () => 2); const afterPaid = vi.fn(async () => {});
    const response = await asaasWebhookResponse(hook(paidEvent), { config, record, closeLinks, afterPaid });
    expect(response.status).toBe(200);
    expect(record).toHaveBeenCalledWith(parseEvent(paidEvent));
    expect(closeLinks).toHaveBeenCalledWith(config);
    expect(afterPaid).toHaveBeenCalled();
  });
  test('wrong token is 401 and never touches the database; unconfigured is 503', async () => {
    const record = vi.fn();
    expect((await asaasWebhookResponse(hook(paidEvent, 'nope'), { config, record })).status).toBe(401);
    expect((await asaasWebhookResponse(hook(paidEvent), { config: null, record })).status).toBe(503);
    expect(record).not.toHaveBeenCalled();
  });
  test('garbage or ignored events still answer 200 (the Asaas queue must not stop); a database failure answers 503', async () => {
    const record = vi.fn(async () => ({ outcome: 'ignored' }));
    expect((await asaasWebhookResponse(hook('{not json'), { config, record })).status).toBe(200);
    expect((await asaasWebhookResponse(hook({ ...paidEvent, event: 'PAYMENT_CREATED' }), { config, record })).status).toBe(200);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await asaasWebhookResponse(hook(paidEvent), { config, record: async () => { throw new Error('db'); } })).status).toBe(503);
  });
});
