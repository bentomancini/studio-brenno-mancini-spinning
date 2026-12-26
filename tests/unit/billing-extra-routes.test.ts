// BFF routes of 202612110001 with controlled Supabase fakes (same pattern as notifications-routes).
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const fakes = vi.hoisted(() => {
  const normal = { auth: { getUser: vi.fn(), getSession: vi.fn() }, rpc: vi.fn() };
  const admin = { auth: { admin: { updateUserById: vi.fn() } }, rpc: vi.fn() };
  return { normal, admin };
});
vi.mock('@/lib/server/supabase', () => ({ serverClient: vi.fn(async () => fakes.normal), authAdminClient: vi.fn(() => fakes.admin), clearAuthCookies: vi.fn() }));
import { handle } from '@/lib/server/router';
import { csvCell, csvMoney, paymentsCsv, publicInfoResponse, toCsv } from '@/lib/server/billing-extra';
import { TERMS_VERSION, manualPaymentCreate, reportExportQuery, signupWithTerms } from '@/contracts';

const userId = randomUUID(); const sessionId = randomUUID();
const user = { id: userId, email: 'test@example.invalid' };
const jwt = () => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: userId, session_id: sessionId, exp: Math.floor(Date.now() / 1000) + 900 })).toString('base64url')}.test-contract-only`;
let role = 'admin';
let answer: (name: string, args: Record<string, unknown>) => { data?: unknown; error?: unknown } = () => ({ data: { ok: true } });
function api(path: string, method = 'GET', input?: unknown, headers: Record<string, string> = {}) {
  const mutation = method !== 'GET';
  const request = new Request(`http://localhost:3000/api/v1/${path}`, { method, headers: {
    ...(mutation ? { origin: 'http://localhost:3000', 'content-type': 'application/json', 'x-expected-actor': userId } : {}), ...headers,
  }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
  return handle(request, path.split('?')[0].split('/'));
}
const calls = (name: string) => fakes.normal.rpc.mock.calls.filter(([called]) => called === name);
beforeEach(() => {
  vi.clearAllMocks(); vi.unstubAllEnvs(); role = 'admin'; answer = () => ({ data: { ok: true } });
  vi.stubEnv('APP_ENV', 'test'); vi.stubEnv('APP_ORIGIN', 'http://localhost:3000'); vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:54321'); vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'test-key-placeholder');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key-placeholder');
  fakes.normal.auth.getUser.mockResolvedValue({ data: { user }, error: null });
  fakes.normal.auth.getSession.mockResolvedValue({ data: { session: { access_token: jwt() } }, error: null });
  fakes.normal.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) =>
    name === 'studio_session' ? { data: { userId, studentId: randomUUID(), role }, error: null } : { data: null, error: null, ...answer(name, args) });
  fakes.admin.auth.admin.updateUserById.mockResolvedValue({ data: { user: {} }, error: null });
});

describe('manual payment and undo', () => {
  test('POST admin/payments needs an admin, an Idempotency-Key and a valid body; binds the actor', async () => {
    const body = { studentId: randomUUID(), planId: randomUUID(), method: 'courtesy', amountCents: 0, note: 'Aula experimental' };
    expect((await api('admin/payments', 'POST', body)).status).toBe(422); // no key
    for (const bad of [{ ...body, method: 'boleto' }, { ...body, amountCents: 1.5 }, { ...body, amountCents: 10_000_001 }, { ...body, note: 'x'.repeat(201) }, { ...body, extra: 1 }]) {
      expect((await api('admin/payments', 'POST', bad, { 'idempotency-key': 'manual-key-1234' })).status).toBe(422);
    }
    expect(calls('studio_payments_admin')).toHaveLength(0);
    const response = await api('admin/payments', 'POST', body, { 'idempotency-key': 'manual-key-1234' });
    expect(response.status).toBe(200);
    expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_payments_admin', { p_action: 'admin.payments.create', p_id: null, p_body: body, p_key: 'manual-key-1234', p_version: null, p_expected_actor: userId });
    expect((await api('admin/payments', 'POST', body, { 'idempotency-key': 'manual-key-1234', origin: 'https://evil.example' })).status).toBe(403);
    expect((await api('admin/payments', 'POST', body, { 'idempotency-key': 'manual-key-1234', 'x-expected-actor': randomUUID() })).status).toBe(409);
    role = 'student';
    expect((await api('admin/payments', 'POST', body, { 'idempotency-key': 'manual-key-1234' })).status).toBe(403);
    expect(calls('studio_payments_admin')).toHaveLength(1);
  });

  test('POST admin/payments/:id/void needs If-Match and a reason; PAYMENT_IN_USE is a clear 409', async () => {
    const id = randomUUID();
    expect((await api(`admin/payments/${id}/void`, 'POST', { reason: 'Pix não caiu' })).status).toBe(428);
    expect((await api(`admin/payments/${id}/void`, 'POST', { reason: 'ok' }, { 'if-match': '"3"' })).status).toBe(422);
    expect((await api('admin/payments/not-a-uuid/void', 'POST', { reason: 'Pix não caiu' }, { 'if-match': '"3"' })).status).toBe(422);
    expect((await api(`admin/payments/${id}/void`, 'POST', { reason: 'Pix não caiu' }, { 'if-match': '"3"' })).status).toBe(200);
    expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_payments_admin', { p_action: 'admin.payments.void', p_id: id, p_body: { reason: 'Pix não caiu' }, p_key: null, p_version: 3, p_expected_actor: userId });
    for (const [code, status] of [['PAYMENT_IN_USE', 409], ['PAYMENT_NOT_PAID', 409], ['VERSION_CONFLICT', 409]] as const) {
      answer = () => ({ error: { code: 'PT409', message: code } });
      const response = await api(`admin/payments/${id}/void`, 'POST', { reason: 'Pix não caiu' }, { 'if-match': '"3"' });
      expect(response.status).toBe(status); expect((await response.json()).error.code).toBe(code);
    }
    // Unknown database messages are never passed through.
    answer = () => ({ error: { code: 'PT409', message: 'secret detail' } });
    expect((await (await api(`admin/payments/${id}/void`, 'POST', { reason: 'Pix não caiu' }, { 'if-match': '"3"' })).json()).error.code).toBe('REQUEST_REJECTED');
    answer = () => ({ error: { code: 'PT422', message: 'PAYMENT_IN_USE' } }); // wrong status for that code
    expect((await (await api(`admin/payments/${id}/void`, 'POST', { reason: 'Pix não caiu' }, { 'if-match': '"3"' })).json()).error.code).toBe('REQUEST_REJECTED');
  });

  test('contract schemas', () => {
    expect(manualPaymentCreate.parse({ studentId: randomUUID(), planId: randomUUID(), method: 'pix', note: '  oi  ' }).note).toBe('oi');
    for (const method of ['cash', 'card', 'other']) expect(manualPaymentCreate.safeParse({ studentId: randomUUID(), planId: randomUUID(), method }).success).toBe(false);
    expect(signupWithTerms.safeParse({ email: 'a@example.invalid', password: '123456', fullName: 'A', acceptTerms: true, termsVersion: TERMS_VERSION }).success).toBe(true);
    expect(signupWithTerms.safeParse({ email: 'a@example.invalid', password: '123456', fullName: 'A', acceptTerms: false, termsVersion: TERMS_VERSION }).success).toBe(false);
    expect(reportExportQuery.safeParse({ kind: 'payments', from: '2025-01-01', to: '2026-01-01' }).success).toBe(true);
    expect(reportExportQuery.safeParse({ kind: 'payments', from: '2025-01-01', to: '2026-01-02' }).success).toBe(false);
    expect(reportExportQuery.safeParse({ kind: 'payments', from: '2026-03-02', to: '2026-03-01' }).success).toBe(false);
  });
});

describe('reports', () => {
  test('GET admin/reports/month validates the month and is admin only', async () => {
    answer = () => ({ data: { month: '2026-03', revenueCents: 1 } });
    const response = await api('admin/reports/month?month=2026-03');
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ month: '2026-03', revenueCents: 1 });
    expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_reports', { p_action: 'month', p_body: { month: '2026-03' } });
    for (const query of ['month=2026-13', 'month=2026-3', '', 'month=2026-03&month=2026-04', 'month=2026-03&x=1']) {
      expect((await api(`admin/reports/month?${query}`)).status).toBe(422);
    }
    role = 'student';
    expect((await api('admin/reports/month?month=2026-03')).status).toBe(403);
    expect(calls('studio_reports')).toHaveLength(1);
  });

  test('GET admin/reports/export answers a private CSV download with BOM and ;', async () => {
    answer = () => ({ data: { items: [{ date: '05/03/2026', studentName: 'José; "Zé"', planName: 'Mensal', method: 'cash', amountCents: 12345, status: 'voided', reference: 'MANABC123456789', note: '=HYPERLINK("x")' }] } });
    const response = await api('admin/reports/export?kind=payments&from=2026-03-01&to=2026-03-31');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="studio-payments-2026-03-01-2026-03-31.csv"');
    expect(response.headers.get('cache-control')).toContain('no-store');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes.slice(3))).toBe('data;aluno;plano;forma;valor;status;referencia;observacao\r\n05/03/2026;"José; ""Zé""";Mensal;Dinheiro;123,45;Desfeito;MANABC123456789;"\'=HYPERLINK(""x"")"\r\n');
    expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_reports', { p_action: 'export.payments', p_body: { from: '2026-03-01', to: '2026-03-31' } });
    answer = () => ({ data: { items: [{ date: '14/03/2026', time: '18:00', title: 'Spin', studentName: 'Ana', bike: null, status: 'confirmed', attendance: 'absent' }] } });
    const reservations = await api('admin/reports/export?kind=reservations&from=2026-03-01&to=2026-03-31');
    expect((await reservations.text()).replace(/^\uFEFF/, '')).toBe('data_aula;hora;aula;aluno;bike;status;presenca\r\n14/03/2026;18:00;Spin;Ana;;Confirmada;Faltou\r\n');
    // Errors stay JSON; invalid ranges never reach the database.
    for (const query of ['kind=payments&from=2025-01-01&to=2026-01-02', 'kind=all&from=2026-03-01&to=2026-03-31', 'kind=payments&from=2026-03-31&to=2026-03-01']) {
      const bad = await api(`admin/reports/export?${query}`);
      expect(bad.status).toBe(422); expect((await bad.json()).error.code).toBe('INVALID_QUERY');
    }
    expect((await api('admin/reports/export?kind=payments&from=2026-03-01&to=2026-03-31', 'POST', {})).status).toBe(405);
    role = 'student';
    const forbidden = await api('admin/reports/export?kind=payments&from=2026-03-01&to=2026-03-31');
    expect(forbidden.status).toBe(403); expect(forbidden.headers.get('content-type')).toContain('application/json');
    expect(calls('studio_reports')).toHaveLength(2);
  });

  test('CSV cells escape separators/quotes/new lines and neutralize formulas', () => {
    expect(csvCell('Ana')).toBe('Ana'); expect(csvCell(null)).toBe(''); expect(csvCell(12)).toBe('12');
    expect(csvCell('a;b')).toBe('"a;b"'); expect(csvCell('diz "oi"')).toBe('"diz ""oi"""'); expect(csvCell('linha\nnova')).toBe('"linha\nnova"');
    for (const formula of ['=1+1', '+5', '-2', '@SUM(A1)', '\tx']) expect(csvCell(formula).startsWith("'") || csvCell(formula).startsWith('"\'')).toBe(true);
    expect(csvMoney(0)).toBe('0,00'); expect(csvMoney(34990)).toBe('349,90');
    expect(toCsv(['a'], [])).toBe('\uFEFFa\r\n');
    expect(paymentsCsv([])).toBe('\uFEFFdata;aluno;plano;forma;valor;status;referencia;observacao\r\n');
  });
});

describe('public info', () => {
  test('no login, public cache for 60 s, fixed Studio contact and only allowlisted blocks', async () => {
    const rpc = vi.fn(async () => ({ data: { policies: { requirePlan: true }, plans: [{ id: 'p' }], nextClasses: [], extra: 'never' }, error: null }));
    const response = await publicInfoResponse(() => ({ rpc }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    const json = await response.json();
    expect(json.data).toEqual({ studio: { name: 'Sprint Club Holambra', city: 'Holambra-SP', whatsapp: '5519998381528', instagram: 'brennomancini', studioInstagram: 'sprintclubholambra' },
      policies: { requirePlan: true }, plans: [{ id: 'p' }], nextClasses: [] });
    expect(json.requestId).toEqual(expect.any(String));
    expect(rpc).toHaveBeenCalledWith('studio_public_info');
    const failed = await publicInfoResponse(() => ({ rpc: async () => ({ data: null, error: { message: 'private detail' } }) }));
    expect(failed.status).toBe(503); expect(failed.headers.get('cache-control')).toContain('no-store');
    expect(JSON.stringify(await failed.json())).not.toContain('private detail');
  });
});

describe('consent and LGPD', () => {
  test('GET/PATCH me include the terms; POST me/terms accepts only the current version with the bound actor', async () => {
    answer = (name, args) => ({ data: name === 'studio_privacy' ? { termsVersion: null, termsAcceptedAt: null } : args.p_resource === 'me' || args.p_action === 'me.update' ? { id: userId, fullName: 'Ana', version: 2 } : null });
    expect((await (await api('me')).json()).data).toEqual({ id: userId, fullName: 'Ana', version: 2, email: user.email, termsVersion: null, termsAcceptedAt: null });
    expect((await (await api('me', 'PATCH', { fullName: 'Ana' }, { 'if-match': '"1"' })).json()).data).toMatchObject({ termsVersion: null, termsAcceptedAt: null });
    expect((await api('me/terms', 'POST', { termsVersion: '2020-01-01' })).status).toBe(422);
    expect((await api('me/terms', 'POST', { termsVersion: TERMS_VERSION }, { 'x-expected-actor': '' })).status).toBe(422);
    expect((await api('me/terms', 'POST', { termsVersion: TERMS_VERSION })).status).toBe(200);
    expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_privacy', { p_action: 'me.terms.accept', p_id: null, p_body: { termsVersion: TERMS_VERSION }, p_version: null, p_expected_actor: userId });
  });

  test('GET me/export is a private JSON download of the caller only', async () => {
    role = 'student';
    answer = () => ({ data: { format: 'studio-meus-dados/1', account: { userId } } });
    const response = await api('me/export');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="meus-dados-studio.json"');
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(JSON.parse(await response.text())).toEqual({ format: 'studio-meus-dados/1', account: { userId } });
    expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_privacy', { p_action: 'me.export', p_id: null, p_body: {}, p_version: null, p_expected_actor: null });
    fakes.normal.auth.getUser.mockResolvedValue({ data: { user: null }, error: { status: 401 } });
    expect((await api('me/export')).status).toBe(401);
  });

  test('anonymize: confirmation, If-Match, database first, then the Auth identity of each account', async () => {
    const studentId = randomUUID(); const account = randomUUID();
    answer = () => ({ data: { anonymized: true, accounts: [account] } });
    expect((await api(`admin/students/${studentId}/anonymize`, 'POST', { confirm: 'ANONIMIZAR' })).status).toBe(428);
    expect((await api(`admin/students/${studentId}/anonymize`, 'POST', { confirm: 'sim' }, { 'if-match': '"4"' })).status).toBe(422);
    expect(calls('studio_privacy')).toHaveLength(0);
    const response = await api(`admin/students/${studentId}/anonymize`, 'POST', { confirm: 'ANONIMIZAR' }, { 'if-match': '"4"' });
    expect(response.status).toBe(200); expect((await response.json()).data).toEqual({ anonymized: true });
    expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_privacy', { p_action: 'admin.students.anonymize', p_id: studentId, p_body: { confirm: 'ANONIMIZAR' }, p_version: 4, p_expected_actor: userId });
    const [[updatedId, attributes]] = fakes.admin.auth.admin.updateUserById.mock.calls;
    expect(updatedId).toBe(account);
    expect(attributes).toMatchObject({ email: `removido-${account}@example.invalid`, email_confirm: true, ban_duration: '876000h', user_metadata: { full_name: null, terms_version: null } });
    expect(attributes.password).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    // Auth failure: honest 503, can be repeated.
    fakes.admin.auth.admin.updateUserById.mockResolvedValue({ data: null, error: { status: 500, message: 'provider detail' } });
    const failed = await api(`admin/students/${studentId}/anonymize`, 'POST', { confirm: 'ANONIMIZAR' }, { 'if-match': '"4"' });
    expect(failed.status).toBe(503); expect((await failed.json()).error.code).toBe('ANONYMIZE_AUTH_FAILED');
    // Students never reach the database nor Auth.
    fakes.admin.auth.admin.updateUserById.mockClear(); role = 'student';
    expect((await api(`admin/students/${studentId}/anonymize`, 'POST', { confirm: 'ANONIMIZAR' }, { 'if-match': '"4"' })).status).toBe(403);
    expect(fakes.admin.auth.admin.updateUserById).not.toHaveBeenCalled();
    expect(calls('studio_privacy')).toHaveLength(2);
  });
});
