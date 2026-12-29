import { describe, expect, test, vi } from 'vitest';
import { asaasConfig, asaasEnabled, asaasWebhookResponse, closeStaleLinks, createPaymentLink, createPixCode, deactivatePaymentLinks, parseEvent, paymentLinkBody, webhookAuthorized, type AsaasConfig } from '@/lib/server/asaas';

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
  const base = { amountCents: 27990, planName: 'Pacote de 5 aulas', reference: 'SBMABC123456DEF', successUrl: 'https://studio.example/aluno/planos?pagamento=asaas' };
  test('boleto is always single payment, even if the admin allows installments', () => {
    expect(paymentLinkBody({ ...base, method: 'boleto', maxInstallments: 6 })).toMatchObject({ billingType: 'BOLETO', chargeType: 'DETACHED', value: 279.9, externalReference: base.reference, notificationEnabled: false, dueDateLimitDays: 3 });
    expect(paymentLinkBody({ ...base, method: 'boleto', maxInstallments: 6 })).not.toHaveProperty('maxInstallmentCount');
  });
  test('card follows the admin setting (1 = à vista, capped at 12)', () => {
    expect(paymentLinkBody({ ...base, method: 'card', maxInstallments: 1 })).toMatchObject({ billingType: 'CREDIT_CARD', chargeType: 'DETACHED' });
    expect(paymentLinkBody({ ...base, method: 'card', maxInstallments: 3 })).toMatchObject({ chargeType: 'INSTALLMENT', maxInstallmentCount: 3 });
    expect(paymentLinkBody({ ...base, method: 'card', maxInstallments: 40 })).toMatchObject({ maxInstallmentCount: 12 });
    // Asaas refuses installments under R$ 5,00: R$ 32,50 goes up to 6x, R$ 65,00 up to 12x.
    expect(paymentLinkBody({ ...base, amountCents: 3250, method: 'card', maxInstallments: 12 })).toMatchObject({ maxInstallmentCount: 6, value: 32.5 });
    expect(paymentLinkBody({ ...base, amountCents: 6500, method: 'card', maxInstallments: 12 })).toMatchObject({ maxInstallmentCount: 12 });
    expect(paymentLinkBody({ ...base, amountCents: 900, method: 'card', maxInstallments: 12 })).toMatchObject({ chargeType: 'DETACHED' });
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

describe('sandbox key on the real site', () => {
  test('offers nothing to the students and a test payment never frees a plan', async () => {
    expect(asaasEnabled(config, 'test')).toBe(true); expect(asaasEnabled(config, 'production')).toBe(false); expect(asaasEnabled({ ...config, sandbox: false }, 'production')).toBe(true); expect(asaasEnabled(null, 'production')).toBe(false);
    vi.stubEnv('APP_ENV', 'production');
    try {
      const record = vi.fn(async () => ({ outcome: 'paid' }));
      const paid = () => new Request('http://localhost/api/webhooks/asaas', { method: 'POST', headers: { 'asaas-access-token': TOKEN }, body: JSON.stringify({ id: 'evt_x', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_x', billingType: 'CREDIT_CARD', paymentLink: 'lnk_x', value: 1 } }) });
      expect((await asaasWebhookResponse(paid(), { config, record })).status).toBe(200); expect(record).not.toHaveBeenCalled();
      await asaasWebhookResponse(paid(), { config: { ...config, sandbox: false }, record, closeLinks: async () => 0 }); expect(record).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });
});
describe('automatic Pix', () => {
  const payload = '00020126580014br.gov.bcb.pix0136a9fe43bc-164d-44d1-91c2-2f9b4d6956e95204000053039865406279.905802BR6304E62B';
  const provider = (keys: unknown[], code: unknown = { id: 'STUDIO001ASA', payload }) => vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async url => Response.json(url.includes('/pix/addressKeys') ? { data: keys } : code));
  test('nothing is offered (Pix, boleto or card) without the webhook that frees the plan', () => {
    expect(asaasEnabled({ ...config, webhookToken: null }, 'test')).toBe(false);
    expect(asaasEnabled({ ...config, sandbox: false, webhookToken: null }, 'production')).toBe(false);
  });
  test('creates a single-use code with the order value, on the random key', async () => {
    const fetcher = provider([{ key: '12345678901', type: 'CPF', status: 'ACTIVE' }, { key: 'old', type: 'EVP', status: 'DELETED' }, { key: 'evp-key', type: 'EVP', status: 'ACTIVE' }]);
    expect(await createPixCode(config, { amountCents: 27990, reference: 'SBMABC123456DEF' }, fetcher as unknown as typeof fetch)).toEqual({ id: 'STUDIO001ASA', payload });
    const [url, init] = fetcher.mock.calls[1];
    expect(url).toBe('https://api-sandbox.asaas.com/v3/pix/qrCodes/static');
    expect(JSON.parse(String(init?.body))).toEqual({ addressKey: 'evp-key', description: 'SBMABC123456DEF', value: 279.9, format: 'PAYLOAD', allowsMultiplePayments: false, externalReference: 'SBMABC123456DEF' });
  });
  test('no Pix key in the account or a strange answer: an error, never a broken code', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const input = { amountCents: 27990, reference: 'SBMABC123456DEF' };
    await expect(createPixCode(config, input, provider([]) as unknown as typeof fetch)).rejects.toMatchObject({ status: 503, code: 'PAYMENT_PROVIDER_UNCONFIGURED' });
    await expect(createPixCode(config, input, provider([{ key: 'k', type: 'EVP' }], { id: 'x', payload: 'nope' }) as unknown as typeof fetch)).rejects.toMatchObject({ status: 502 });
  });
  test('closing: Pix codes are deleted at their own address; an already used one (400) counts as closed', async () => {
    const service = { stale: vi.fn(async () => ({ linkIds: ['lnk_ok'], pixIds: ['qr_ok', 'qr_used', 'qr_down'] })), closed: vi.fn(async () => ({ ok: true })) };
    const fetcher = vi.fn(async (url: string) => new Response(null, { status: url.endsWith('qr_used') ? 400 : url.endsWith('qr_down') ? 500 : 200 }));
    expect(await closeStaleLinks(config, service as never, fetcher as unknown as typeof fetch)).toBe(3);
    expect(service.closed).toHaveBeenCalledWith(['lnk_ok', 'qr_ok', 'qr_used']);
    expect(fetcher.mock.calls.map(call => call[0])).toContain('https://api-sandbox.asaas.com/v3/pix/qrCodes/static/qr_ok');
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
    expect(parseEvent(paidEvent)).toEqual({ id: 'evt_1', event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_1', paymentLink: 'lnk_1', pixQrCodeId: null, externalReference: 'SBMABC123456DEF', billingType: 'CREDIT_CARD', installment: null, value: 279.9 } });
    expect(parseEvent({ id: 'evt_2', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_2', pixQrCodeId: 'STUDIO001ASA', billingType: 'PIX', value: '279.9' } })?.payment).toMatchObject({ paymentLink: null, pixQrCodeId: 'STUDIO001ASA', value: null });
    // Never refused again and again by the database: Asaas would pause the queue.
    expect(parseEvent({ id: 'evt_3', event: 'PAYMENT_RECEIVED', payment: { id: 'a\u0000b', value: 1e308 } })?.payment).toMatchObject({ id: null, value: null });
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
