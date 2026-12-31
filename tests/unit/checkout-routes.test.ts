// Checkout, automatic Pix, boleto/card, payment reviews and invitation cancelling, with controlled fakes.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const fakes = vi.hoisted(() => ({
  normal: { auth: { getUser: vi.fn(), getSession: vi.fn() }, rpc: vi.fn() },
  admin: { auth: { admin: { updateUserById: vi.fn() } }, rpc: vi.fn() },
}));
vi.mock('@/lib/server/supabase', () => ({ serverClient: vi.fn(async () => fakes.normal), authAdminClient: vi.fn(() => fakes.admin), clearAuthCookies: vi.fn() }));
import { handle } from '@/lib/server/router';

const userId = randomUUID(); const sessionId = randomUUID(); const planId = randomUUID(); const orderId = randomUUID();
const jwt = () => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: userId, session_id: sessionId, exp: Math.floor(Date.now() / 1000) + 900 })).toString('base64url')}.test-contract-only`;
const PAYLOAD = '000201PIXTEST'; const MP_PAGE = 'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=pref-1';
type Order = { id: string; planId: string; amountCents: number; planName: string; reference: string; manualPix: boolean; checkoutLinks: Record<string, string> | null };
let role: string; let order: Order | null; let manualKey: boolean; let provider: 'ok' | 'down'; let attach: () => { data?: unknown; error?: unknown };
const requests: string[] = [];
const actions = (client: typeof fakes.normal | typeof fakes.admin, name: string) => client.rpc.mock.calls.filter(([called]) => called === name).map(([, args]) => args.p_action as string);
async function api(path: string, method = 'GET', input?: unknown, headers: Record<string, string> = {}) {
  const response = await handle(new Request(`http://localhost:3000/api/v1/${path}`, { method, headers: {
    ...(method === 'GET' ? {} : { origin: 'http://localhost:3000', 'content-type': 'application/json', 'x-expected-actor': userId }), ...headers },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }) }), path.split('/'));
  const json = await response.json(); return { status: response.status, data: json.data, code: json.error?.code };
}
const asaas = () => { vi.stubEnv('ASAAS_API_KEY', `aact_hmlg_${'0'.repeat(40)}`); vi.stubEnv('ASAAS_WEBHOOK_TOKEN', 'webhook-token-for-tests-0123456789abcdef'); };
beforeEach(() => {
  vi.clearAllMocks(); vi.unstubAllEnvs(); vi.spyOn(console, 'error').mockImplementation(() => {}); requests.length = 0;
  role = 'student'; manualKey = true; provider = 'ok'; attach = () => ({ data: {} });
  order = { id: orderId, planId, amountCents: 13995, planName: 'Pacote', reference: 'SBMTESTE00000001', manualPix: false, checkoutLinks: null };
  for (const [name, value] of Object.entries({ APP_ENV: 'test', APP_ORIGIN: 'http://localhost:3000', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'test-key-placeholder', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key-placeholder', ASAAS_API_KEY: '', ASAAS_WEBHOOK_TOKEN: '', ASAAS_BOLETO_CARD: '', MERCADOPAGO_ACCESS_TOKEN: '', MERCADOPAGO_WEBHOOK_SECRET: '', MERCADOPAGO_BOLETO_CARD: '' })) vi.stubEnv(name, value);
  fakes.normal.auth.getUser.mockResolvedValue({ data: { user: { id: userId, email: 'test@example.invalid' } }, error: null });
  fakes.normal.auth.getSession.mockResolvedValue({ data: { session: { access_token: jwt() } }, error: null });
  fakes.normal.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    if (name === 'studio_session') return { data: { userId, studentId: randomUUID(), role }, error: null };
    if (name === 'studio_asaas_settings') return { data: { cardMaxInstallments: 1 }, error: null };
    if (name === 'studio_billing') {
      if (args.p_action === 'me.read') return { data: { pix: { available: manualKey }, membership: { pending: order } }, error: null };
      if (args.p_action === 'me.payment.manual') { order = { ...order!, manualPix: true }; return { data: order, error: null }; }
      return { data: order, error: null };
    }
    return { data: null, error: { code: 'PGRST202' } };
  });
  fakes.admin.rpc.mockImplementation(async () => ({ data: null, error: null, ...attach() }));
  fakes.admin.auth.admin.updateUserById.mockResolvedValue({ data: { user: {} }, error: null });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push(`${init?.method} ${new URL(url).pathname}`);
    if (provider === 'down') throw new Error('timeout');
    if (new URL(url).hostname === 'api.mercadopago.com') return Response.json(url.endsWith('/users/me') ? { tags: ['test_user'] } : { id: 'pref-1', init_point: MP_PAGE });
    return Response.json(url.includes('addressKeys') ? { data: [{ key: 'evp', type: 'EVP', status: 'ACTIVE' }] } : url.includes('paymentLinks') ? { id: 'lnk_1', url: 'https://sandbox.asaas.com/c/1' } : { id: 'qr_1', payload: PAYLOAD });
  }));
});

describe('buying a plan', () => {
  test('manual Pix only: needs the key, and the order keeps the manual code', async () => {
    expect(await api('me/billing/checkout', 'POST', { planId })).toMatchObject({ status: 200, data: { manualPix: true } });
    manualKey = false; fakes.normal.rpc.mockClear();
    expect(await api('me/billing/checkout', 'POST', { planId })).toMatchObject({ status: 409, code: 'PIX_UNCONFIGURED' });
    expect(actions(fakes.normal, 'studio_billing')).toEqual(['me.read']);
  });
  test('automatic Pix on: buying does not need the manual key', async () => {
    asaas(); manualKey = false;
    expect(await api('me/billing/checkout', 'POST', { planId })).toMatchObject({ status: 200, data: { manualPix: false } });
    expect(await api('me/billing/asaas-pix', 'POST', {})).toMatchObject({ status: 200, data: { payload: PAYLOAD } });
  });
});

describe('one Pix code per order', () => {
  test('Asaas down: manual Pix, remembered, and no automatic code when Asaas comes back', async () => {
    asaas(); provider = 'down';
    expect(await api('me/billing/asaas-pix', 'POST', {})).toMatchObject({ status: 200, data: { payload: null } });
    expect(order!.manualPix).toBe(true); provider = 'ok'; requests.length = 0;
    expect(await api('me/billing/asaas-pix', 'POST', {})).toMatchObject({ status: 200, data: { payload: null } }); expect(requests).toEqual([]);
  });
  test('Asaas down and no manual key: an error to try again, never an empty screen', async () => {
    asaas(); provider = 'down'; manualKey = false;
    expect(await api('me/billing/asaas-pix', 'POST', {})).toMatchObject({ status: 502, code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
  });
  test('the database did not answer but had recorded the code: it is used, not deleted', async () => {
    asaas(); attach = () => { order = { ...order!, checkoutLinks: { pix: PAYLOAD } }; return { error: { code: '57014' } }; };
    expect(await api('me/billing/asaas-pix', 'POST', {})).toMatchObject({ status: 200, data: { payload: PAYLOAD } });
    expect(requests.some(request => request.startsWith('DELETE'))).toBe(false);
  });
  test('the database refused the code: it is deleted and never shown', async () => {
    asaas(); attach = () => ({ error: { code: 'PT409', message: 'PAYMENT_NOT_PENDING' } });
    expect(await api('me/billing/asaas-pix', 'POST', {})).toMatchObject({ status: 409, code: 'PAYMENT_NOT_PENDING' });
    expect(requests).toContain('DELETE /v3/pix/qrCodes/static/qr_1');
  });
});

test('only Pix: boleto and card stay off until ASAAS_BOLETO_CARD=on, even with an old link, and automatic Pix keeps working', async () => {
  asaas(); order = { ...order!, checkoutLinks: { card: 'https://sandbox.asaas.com/c/old' } };
  expect((await api('me/billing/asaas')).data).toMatchObject({ enabled: false, pixAuto: true });
  for (const method of ['boleto', 'card']) expect(await api('me/billing/asaas-checkout', 'POST', { planId, method })).toMatchObject({ status: 503, code: 'PAYMENT_PROVIDER_UNCONFIGURED' });
  expect(requests).toEqual([]);
  expect(await api('me/billing/asaas-pix', 'POST', {})).toMatchObject({ status: 200, data: { payload: PAYLOAD } });
});

test('boleto/card pays the open order as it is; it never checks out again at a new price', async () => {
  asaas(); vi.stubEnv('ASAAS_BOLETO_CARD', 'on');
  expect((await api('me/billing/asaas')).data).toMatchObject({ enabled: true, pixAuto: true });
  expect(await api('me/billing/asaas-checkout', 'POST', { planId, method: 'boleto' })).toMatchObject({ status: 200, data: { url: 'https://sandbox.asaas.com/c/1' } });
  expect(actions(fakes.normal, 'studio_billing')).toEqual(['me.read']);
  vi.stubEnv('ASAAS_WEBHOOK_TOKEN', '');
  expect(await api('me/billing/asaas-checkout', 'POST', { planId, method: 'card' })).toMatchObject({ status: 503, code: 'PAYMENT_PROVIDER_UNCONFIGURED' });
  expect((await api('me/billing/asaas')).data).toMatchObject({ enabled: false, pixAuto: false });
});

describe('boleto and card on Mercado Pago, Pix on Asaas', () => {
  const mercadoPago = (flag: string) => { asaas(); vi.stubEnv('MERCADOPAGO_ACCESS_TOKEN', `APP_USR-${'0'.repeat(40)}`); vi.stubEnv('MERCADOPAGO_WEBHOOK_SECRET', 'assinatura-secreta-de-teste'); vi.stubEnv('MERCADOPAGO_BOLETO_CARD', flag); };
  const pay = (method: string) => api('me/billing/asaas-checkout', 'POST', { planId, method });
  test('connected but hidden: the student sees only Pix, and nothing reaches Mercado Pago', async () => {
    mercadoPago(''); role = 'admin'; expect((await api('me/billing/asaas')).data).toEqual({ enabled: false, pixAuto: true, cardMaxInstallments: 1 }); expect(await pay('card')).toMatchObject({ status: 503, code: 'PAYMENT_PROVIDER_UNCONFIGURED' }); expect(requests).toEqual([]);
    expect(await api('me/billing/asaas-pix', 'POST', {})).toMatchObject({ status: 200, data: { payload: PAYLOAD } });
  });
  test('"teste": only the owners of the Studio see it, students and the teacher do not', async () => {
    mercadoPago('teste'); expect((await api('me/billing/asaas')).data).toMatchObject({ enabled: false, pixAuto: true }); expect((await pay('card')).status).toBe(503);
    role = 'admin'; expect((await api('me/billing/asaas')).data).toMatchObject({ enabled: true, provider: 'mercadopago', pixAuto: true }); expect(await pay('card')).toMatchObject({ status: 200, data: { url: MP_PAGE } });
    fakes.normal.auth.getUser.mockResolvedValue({ data: { user: { id: userId, email: 'professor@example.invalid' } }, error: null }); expect((await api('me/billing/asaas')).data).toMatchObject({ enabled: false }); expect((await pay('card')).status).toBe(503);
  });
  test('on: the page is recorded in the open order with the mp_ prefix, reused after, and an old Asaas link is not', async () => {
    mercadoPago('on'); vi.stubEnv('ASAAS_BOLETO_CARD', 'on'); order = { ...order!, checkoutLinks: { card: 'https://sandbox.asaas.com/c/old', pix: PAYLOAD } };
    expect(await pay('card')).toMatchObject({ status: 200, data: { url: MP_PAGE } }); expect(actions(fakes.normal, 'studio_billing')).toEqual(['me.read']); expect(requests).toContain('POST /checkout/preferences');
    expect(fakes.admin.rpc).toHaveBeenCalledWith('studio_asaas', { p_action: 'checkout.attach', p_body: { paymentId: orderId, linkId: 'mp_pref-1', url: MP_PAGE, method: 'card' } });
    order = { ...order!, checkoutLinks: { card: MP_PAGE } }; requests.length = 0; expect(await pay('card')).toMatchObject({ status: 200, data: { url: MP_PAGE } }); expect(requests).toEqual([]);
    // Back to Asaas: the page of Mercado Pago is not reused either.
    vi.stubEnv('MERCADOPAGO_BOLETO_CARD', ''); expect(await pay('card')).toMatchObject({ status: 200, data: { url: 'https://sandbox.asaas.com/c/1' } });
  });
  test('Mercado Pago down or the order closed meanwhile: an error, never a page that is not recorded', async () => {
    mercadoPago('on'); provider = 'down'; expect(await pay('boleto')).toMatchObject({ status: 502, code: 'PAYMENT_PROVIDER_UNAVAILABLE' }); provider = 'ok';
    attach = () => ({ error: { code: 'PT409', message: 'PAYMENT_NOT_PENDING' } }); expect(await pay('boleto')).toMatchObject({ status: 409, code: 'PAYMENT_NOT_PENDING' });
  });
  test('its situation is only for the owners', async () => {
    mercadoPago('teste'); expect((await api('admin/billing/mercadopago')).status).toBe(403); role = 'admin'; expect((await api('admin/billing/mercadopago')).data).toEqual({ status: 'testing' });
    fakes.normal.auth.getUser.mockResolvedValue({ data: { user: { id: userId, email: 'professor@example.invalid' } }, error: null }); expect((await api('admin/billing/mercadopago')).status).toBe(403);
  });
});

test('payment reviews: admin only, empty before the migration, one resolve per event', async () => {
  expect((await api('admin/payments/reviews')).status).toBe(403); role = 'admin';
  expect(await api('admin/payments/reviews')).toMatchObject({ status: 200, data: { items: [] } });
  fakes.normal.rpc.mockImplementation(async (name: string) => name === 'studio_session' ? { data: { userId, studentId: null, role }, error: null } : { data: { resolved: true }, error: null });
  expect((await api('admin/payments/reviews/evt_1/resolve', 'POST', {})).data).toEqual({ resolved: true });
  expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_payment_reviews', { p_action: 'resolve', p_event: 'evt_1', p_expected_actor: userId });
  expect((await api('admin/payments/reviews/a%20b/resolve', 'POST', {})).status).toBe(404);
});

test('cancelling an invitation: blocks the account, releases the e-mail, then frees the record', async () => {
  role = 'admin'; const studentId = randomUUID(); const invitee = randomUUID(); attach = () => ({ data: { userId: invitee } });
  expect((await api(`admin/students/${studentId}/invite/cancel`, 'POST', {})).status).toBe(428);
  expect(await api(`admin/students/${studentId}/invite/cancel`, 'POST', {}, { 'if-match': '"2"' })).toMatchObject({ status: 200, data: { invited: false } });
  expect(actions(fakes.admin, 'studio_auth_bridge')).toEqual(['cancel_invitation', 'unlink_invitation']);
  expect(fakes.admin.rpc).toHaveBeenCalledWith('studio_auth_bridge', { p_action: 'cancel_invitation', p_body: { studentId, version: 2, expectedActor: userId, requestSessionId: sessionId } });
  expect(fakes.admin.auth.admin.updateUserById).toHaveBeenCalledWith(invitee, expect.objectContaining({ email: `removido-${invitee}@example.invalid` }));
  // Auth failed: the record stays invited, so the admin can finish it later.
  fakes.admin.rpc.mockClear(); fakes.admin.auth.admin.updateUserById.mockResolvedValue({ data: null, error: { status: 500 } });
  expect((await api(`admin/students/${studentId}/invite/cancel`, 'POST', {}, { 'if-match': '"2"' })).status).toBe(503);
  expect(actions(fakes.admin, 'studio_auth_bridge')).toEqual(['cancel_invitation']);
  role = 'student'; expect((await api(`admin/students/${studentId}/invite/cancel`, 'POST', {}, { 'if-match': '"2"' })).status).toBe(403);
});
