// BFF routes for notifications with controlled Supabase fakes (same pattern as auth-contract).
import { beforeEach, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const fakes = vi.hoisted(() => {
  const normal = { auth: { getUser: vi.fn(), getSession: vi.fn() }, rpc: vi.fn() };
  const admin = { rpc: vi.fn() };
  return { normal, admin };
});
vi.mock('@/lib/server/supabase', () => ({ serverClient: vi.fn(async () => fakes.normal), authAdminClient: vi.fn(() => fakes.admin), clearAuthCookies: vi.fn() }));
import { handle } from '@/lib/server/router';

const userId = randomUUID(); const sessionId = randomUUID();
const user = { id: userId, email: 'test@example.invalid' };
const jwt = () => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: userId, session_id: sessionId, exp: Math.floor(Date.now() / 1000) + 900 })).toString('base64url')}.test-contract-only`;
const p256dh = Buffer.alloc(65, 4).toString('base64url'); const auth = Buffer.alloc(16, 7).toString('base64url');
const endpoint = 'https://fcm.googleapis.com/fcm/send/test-device';
let role = 'student';
function api(path: string, method = 'GET', input?: unknown, headers: Record<string, string> = {}) {
  const mutation = method !== 'GET';
  const request = new Request(`http://localhost:3000/api/v1/${path}`, { method, headers: {
    ...(mutation ? { origin: 'http://localhost:3000', 'content-type': 'application/json', 'x-expected-actor': userId } : {}), 'user-agent': 'TestBrowser/1.0', ...headers,
  }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
  return handle(request, path.split('?')[0].split('/'));
}
beforeEach(() => {
  vi.clearAllMocks(); vi.unstubAllEnvs(); role = 'student';
  vi.stubEnv('APP_ENV', 'test'); vi.stubEnv('APP_ORIGIN', 'http://localhost:3000'); vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:54321'); vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'test-key-placeholder');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key-placeholder'); vi.stubEnv('VAPID_PUBLIC_KEY', ''); vi.stubEnv('VAPID_PRIVATE_KEY', ''); vi.stubEnv('BREVO_API_KEY', '');
  fakes.normal.auth.getUser.mockResolvedValue({ data: { user }, error: null });
  fakes.normal.auth.getSession.mockResolvedValue({ data: { session: { access_token: jwt() } }, error: null });
  fakes.normal.rpc.mockImplementation(async (name: string) => ({ data: name === 'studio_session' ? { userId, studentId: randomUUID(), role } : { emailReminders: true, pushSubscriptions: 1 }, error: null }));
  fakes.admin.rpc.mockResolvedValue({ data: { items: [] }, error: null });
});

test('VAPID public key is public, never the private key, and 503 when unconfigured', async () => {
  expect((await api('notifications/vapid-public-key')).status).toBe(503);
  vi.stubEnv('VAPID_PUBLIC_KEY', 'test-public-key'); vi.stubEnv('VAPID_PRIVATE_KEY', 'test-private-key');
  fakes.normal.auth.getUser.mockResolvedValue({ data: { user: null }, error: { status: 401 } });
  const response = await api('notifications/vapid-public-key');
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(JSON.parse(text).data).toEqual({ publicKey: 'test-public-key' });
  expect(text).not.toContain('test-private-key');
  expect(response.headers.get('cache-control')).toContain('no-store');
});

test('me/notifications routes bind the expected actor and send the user agent, not client data', async () => {
  expect((await api('me/notifications')).status).toBe(200);
  expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_notifications_me', { p_action: 'read', p_body: {}, p_expected_actor: null });
  expect((await api('me/notifications', 'PATCH', { emailReminders: false })).status).toBe(200);
  expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_notifications_me', { p_action: 'update', p_body: { emailReminders: false }, p_expected_actor: userId });
  expect((await api('me/notifications/push', 'POST', { endpoint, expirationTime: null, keys: { p256dh, auth } })).status).toBe(200);
  expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_notifications_me', { p_action: 'push.subscribe', p_body: { endpoint, keys: { p256dh, auth }, userAgent: 'TestBrowser/1.0' }, p_expected_actor: userId });
  expect((await api('me/notifications/push/remove', 'POST', { endpoint })).status).toBe(200);
  expect(fakes.normal.rpc).toHaveBeenCalledWith('studio_notifications_me', { p_action: 'push.unsubscribe', p_body: { endpoint }, p_expected_actor: userId });
  // Validation, CSRF and intent binding.
  expect((await api('me/notifications/push', 'POST', { endpoint: 'https://evil.example.com/abcdefghijklmnop', keys: { p256dh, auth } })).status).toBe(422);
  expect((await api('me/notifications', 'PATCH', { emailReminders: 'no' })).status).toBe(422);
  expect((await api('me/notifications', 'PATCH', { emailReminders: false }, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await api('me/notifications', 'PATCH', { emailReminders: false }, { 'x-expected-actor': randomUUID() })).status).toBe(409);
});

test('cancelling a class dispatches notices right away; other admin deletes do not', async () => {
  role = 'admin';
  const classId = randomUUID();
  fakes.normal.rpc.mockImplementation(async (name: string, args: { p_action?: string }) => ({ data: name === 'studio_session' ? { userId, studentId: null, role }
    : args.p_action === 'admin.sessions.archive' ? { id: classId, sessionStatus: 'cancelled', version: 2 } : { id: randomUUID(), version: 2 }, error: null }));
  const response = await api(`admin/sessions/${classId}`, 'DELETE', {}, { 'if-match': '"1"' });
  expect(response.status).toBe(200);
  expect((await response.json()).data).toMatchObject({ sessionStatus: 'cancelled' });
  expect(fakes.admin.rpc).toHaveBeenCalledWith('studio_notifications_dispatch', { p_action: 'claim', p_body: { limit: 50, kinds: expect.arrayContaining(['session_cancelled', 'class_reminder']) } });
  fakes.admin.rpc.mockClear();
  expect((await api(`admin/bikes/${randomUUID()}`, 'DELETE', {}, { 'if-match': '"1"' })).status).toBe(200);
  expect(fakes.admin.rpc).not.toHaveBeenCalled();
  // A dispatcher failure never turns the cancellation into an error.
  fakes.admin.rpc.mockRejectedValue(new Error('network'));
  expect((await api(`admin/sessions/${classId}`, 'DELETE', {}, { 'if-match': '"1"' })).status).toBe(200);
});
