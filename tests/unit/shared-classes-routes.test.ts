// BFF routes of 202612290003 with controlled Supabase fakes (same pattern as billing-extra-routes).
import { beforeEach, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const fakes = vi.hoisted(() => ({ normal: { auth: { getUser: vi.fn(), getSession: vi.fn() }, rpc: vi.fn() }, admin: { rpc: vi.fn() }, dispatchSoon: vi.fn(async () => null) }));
vi.mock('@/lib/server/supabase', () => ({ serverClient: vi.fn(async () => fakes.normal), authAdminClient: vi.fn(() => fakes.admin), clearAuthCookies: vi.fn() }));
vi.mock('@/lib/server/notifications', async original => ({ ...await original<object>(), dispatchSoon: fakes.dispatchSoon }));
import { handle } from '@/lib/server/router';

const userId = randomUUID(); const sessionId = randomUUID(); const paymentId = randomUUID(); const giftId = randomUUID();
const jwt = () => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: userId, session_id: sessionId, exp: Math.floor(Date.now() / 1000) + 900 })).toString('base64url')}.test-contract-only`;
let answer: { data?: unknown; error?: unknown }; let allowed = true;
function post(path: string, input?: unknown, headers: Record<string, string> = {}, method = 'POST') {
  return handle(new Request(`http://localhost:3000/api/v1/${path}`, { method, headers: { origin: 'http://localhost:3000', 'content-type': 'application/json', 'x-expected-actor': userId, ...headers }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) }), path.split('/'));
}
const calls = () => fakes.normal.rpc.mock.calls.filter(([name]) => name === 'studio_credits').map(([, args]) => args);
const KEY = { 'idempotency-key': 'share-key-1234' }; const body = { paymentId, email: 'Maria@Example.invalid', credits: 3 };
beforeEach(() => {
  vi.clearAllMocks(); vi.unstubAllEnvs(); answer = { data: { studentName: 'Maria S.', credits: 3 } }; allowed = true;
  for (const [name, value] of Object.entries({ APP_ENV: 'test', APP_ORIGIN: 'http://localhost:3000', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'test-key-placeholder', RATE_LIMIT_SECRET: 'test-rate-limit-secret-placeholder-32' })) vi.stubEnv(name, value);
  fakes.normal.auth.getUser.mockResolvedValue({ data: { user: { id: userId, email: 'test@example.invalid' } }, error: null });
  fakes.normal.auth.getSession.mockResolvedValue({ data: { session: { access_token: jwt() } }, error: null });
  fakes.normal.rpc.mockImplementation(async (name: string) => name === 'studio_session' ? { data: { userId, studentId: randomUUID(), role: 'student' }, error: null } : { data: null, error: null, ...answer });
  fakes.admin.rpc.mockImplementation(async () => ({ data: { allowed }, error: null }));
});

test('POST me/credits/share needs a key and a valid body, and binds the actor', async () => {
  expect((await post('me/credits/share', body)).status).toBe(422); // no key
  for (const bad of [{ ...body, credits: 0 }, { ...body, credits: 1.5 }, { ...body, credits: 501 }, { ...body, email: 'maria' }, { ...body, paymentId: 'x' }, { ...body, extra: 1 }, {}]) expect((await post('me/credits/share', bad, KEY)).status).toBe(422);
  expect((await post('me/credits/share', body, { ...KEY, origin: 'https://evil.example' })).status).toBe(403);
  expect((await post('me/credits/share', body, { ...KEY, 'x-expected-actor': randomUUID() })).status).toBe(409);
  expect(calls()).toEqual([]);
  const response = await post('me/credits/share', body, KEY); expect(response.status).toBe(200); expect((await response.json()).data).toEqual({ studentName: 'Maria S.', credits: 3 });
  expect(calls()).toEqual([{ p_action: 'share', p_body: { ...body, email: 'maria@example.invalid' }, p_key: 'share-key-1234', p_expected_actor: userId }]);
});

test('the notice leaves at once, only when classes were sent', async () => {
  await post('me/credits/share', body, KEY); await post(`me/credits/${giftId}/take-back`, {}); expect(fakes.dispatchSoon).not.toHaveBeenCalled();
  answer = { error: { code: 'PT404', message: 'RECIPIENT_NOT_FOUND' } }; await post('me/credits/share', body, KEY); expect(fakes.dispatchSoon).not.toHaveBeenCalled();
  answer = { data: { studentName: 'Maria S.', credits: 3, notified: true } }; expect((await (await post('me/credits/share', body, KEY)).json()).data.notified).toBe(true); expect(fakes.dispatchSoon).toHaveBeenCalledTimes(1);
});

test('nobody can try a list of e-mails: too many requests stop before the database', async () => {
  allowed = false; const response = await post('me/credits/share', body, KEY);
  expect(response.status).toBe(429); expect((await response.json()).error.code).toBe('RATE_LIMITED'); expect(calls()).toEqual([]);
});

test('POST me/credits/:id/take-back; other methods and paths do not exist', async () => {
  expect((await post(`me/credits/${giftId}/take-back`, {})).status).toBe(200);
  expect(calls()).toEqual([{ p_action: 'take_back', p_body: { giftId }, p_key: null, p_expected_actor: userId }]);
  expect((await post('me/credits/not-a-uuid/take-back', {})).status).toBe(422); expect((await post(`me/credits/${giftId}/take-back`, { credits: 1 })).status).toBe(422);
  for (const [path, method] of [[`me/credits/${giftId}/take-back`, 'DELETE'], [`me/credits/${giftId}`, 'POST'], ['me/credits', 'POST']]) expect((await post(path, {}, KEY, method)).status).toBe(404);
  expect(calls()).toHaveLength(1);
});

test('the reasons reach the screen with the right status, and nothing else does', async () => {
  for (const [code, status] of [['PACK_NOT_SHAREABLE', 409], ['RECIPIENT_NOT_FOUND', 404], ['RECIPIENT_IS_SELF', 409], ['NOT_ENOUGH_CLASSES', 409], ['STUDENT_INACTIVE', 409]] as const) {
    answer = { error: { code: `PT${status}`, message: code } }; const response = await post('me/credits/share', body, KEY);
    expect(response.status).toBe(status); expect((await response.json()).error.code).toBe(code);
  }
  answer = { error: { code: 'PT409', message: 'secret detail' } }; expect((await (await post('me/credits/share', body, KEY)).json()).error.code).toBe('REQUEST_REJECTED');
  answer = { error: { code: 'PGRST202', message: 'before the migration' } }; expect((await post('me/credits/share', body, KEY)).status).toBe(503);
});
