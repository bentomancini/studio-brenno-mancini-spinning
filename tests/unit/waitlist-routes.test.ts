// BFF routes for the waitlist and class messages with controlled Supabase fakes.
import { beforeEach, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const fakes = vi.hoisted(() => {
  const normal = { auth: { getUser: vi.fn(), getSession: vi.fn() }, rpc: vi.fn() };
  const admin = { rpc: vi.fn() };
  return { normal, admin };
});
vi.mock('@/lib/server/supabase', () => ({ serverClient: vi.fn(async () => fakes.normal), authAdminClient: vi.fn(() => fakes.admin), clearAuthCookies: vi.fn() }));
import { handle } from '@/lib/server/router';

const userId = randomUUID(); const sessionId = randomUUID(); const classId = randomUUID();
const user = { id: userId, email: 'test@example.invalid' };
const jwt = () => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: userId, session_id: sessionId, exp: Math.floor(Date.now() / 1000) + 900 })).toString('base64url')}.test-contract-only`;
let role = 'student';
let reply: (name: string, args: Record<string, unknown>) => { data: unknown; error: unknown } = () => ({ data: {}, error: null });
function api(path: string, method = 'GET', input?: unknown, headers: Record<string, string> = {}) {
  const mutation = method !== 'GET';
  const request = new Request(`http://localhost:3000/api/v1/${path}`, { method, headers: {
    ...(mutation ? { origin: 'http://localhost:3000', 'content-type': 'application/json', 'x-expected-actor': userId } : {}), ...headers,
  }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
  return handle(request, path.split('?')[0].split('/'));
}
const calls = (name: string) => fakes.normal.rpc.mock.calls.filter(([n]) => n === name).map(([, args]) => args);
const dispatched = () => fakes.admin.rpc.mock.calls.some(([name, args]) => name === 'studio_notifications_dispatch' && args.p_action === 'claim');
beforeEach(() => {
  vi.clearAllMocks(); vi.unstubAllEnvs(); role = 'student'; reply = () => ({ data: {}, error: null });
  vi.stubEnv('APP_ENV', 'test'); vi.stubEnv('APP_ORIGIN', 'http://localhost:3000'); vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:54321'); vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'test-key-placeholder');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key-placeholder'); vi.stubEnv('VAPID_PUBLIC_KEY', ''); vi.stubEnv('VAPID_PRIVATE_KEY', ''); vi.stubEnv('BREVO_API_KEY', '');
  fakes.normal.auth.getUser.mockResolvedValue({ data: { user }, error: null });
  fakes.normal.auth.getSession.mockResolvedValue({ data: { session: { access_token: jwt() } }, error: null });
  fakes.normal.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => name === 'studio_session' ? { data: { userId, studentId: randomUUID(), role }, error: null } : reply(name, args));
  fakes.admin.rpc.mockResolvedValue({ data: { items: [] }, error: null });
});

test('join and leave bind the expected actor; CSRF and ids are checked', async () => {
  reply = () => ({ data: { joined: true, position: 2, size: 3 }, error: null });
  const joined = await api(`sessions/${classId}/waitlist`, 'POST');
  expect(joined.status).toBe(200);
  expect((await joined.json()).data).toEqual({ joined: true, position: 2, size: 3 });
  expect(calls('studio_waitlist')).toEqual([{ p_action: 'join', p_session: classId, p_expected_actor: userId }]);
  reply = () => ({ data: { joined: false }, error: null });
  expect((await api(`sessions/${classId}/waitlist/leave`, 'POST', {})).status).toBe(200);
  expect(calls('studio_waitlist')[1]).toEqual({ p_action: 'leave', p_session: classId, p_expected_actor: userId });
  expect((await api(`sessions/${classId}/waitlist`, 'POST', undefined, { 'x-expected-actor': '' })).status).toBe(422);
  expect((await api(`sessions/${classId}/waitlist`, 'POST', undefined, { 'x-expected-actor': randomUUID() })).status).toBe(409);
  expect((await api(`sessions/${classId}/waitlist`, 'POST', undefined, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await api('sessions/not-a-uuid/waitlist', 'POST')).status).toBe(422);
  expect((await api(`sessions/${classId}/waitlist`, 'POST', { surprise: 1 })).status).toBe(422);
  expect((await api(`sessions/${classId}/waitlist`, 'GET')).status).toBe(404);
  expect(calls('studio_waitlist')).toHaveLength(2);
});

test('database business codes become safe API errors', async () => {
  for (const [code, message, status] of [['PT409', 'SESSION_NOT_FULL', 409], ['PT409', 'ALREADY_RESERVED', 409], ['PT404', 'NOT_FOUND', 404], ['PT409', 'MESSAGE_LIMIT', 409]] as const) {
    reply = () => ({ data: null, error: { code, message } });
    const response = await api(`sessions/${classId}/waitlist`, 'POST');
    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(message);
  }
  reply = () => ({ data: null, error: { code: 'PT409', message: 'SOMETHING internal' } });
  expect((await (await api(`sessions/${classId}/waitlist`, 'POST')).json()).error.code).toBe('REQUEST_REJECTED');
  reply = () => ({ data: null, error: { code: 'XX000', message: 'boom' } });
  expect((await api(`sessions/${classId}/waitlist`, 'POST')).status).toBe(503);
});

test('admin list and class message; the message is sent at once only when queued', async () => {
  role = 'admin';
  reply = () => ({ data: { items: [] }, error: null });
  expect((await api(`admin/sessions/${classId}/waitlist`)).status).toBe(200);
  expect(calls('studio_waitlist')).toEqual([{ p_action: 'admin.list', p_session: classId, p_expected_actor: null }]);

  const key = randomUUID();
  reply = () => ({ data: { queued: 3 }, error: null });
  const sent = await api(`admin/sessions/${classId}/message`, 'POST', { text: '  Tragam água!  ' }, { 'idempotency-key': key });
  expect(sent.status).toBe(200);
  expect((await sent.json()).data).toEqual({ queued: 3 });
  expect(calls('studio_class_message')).toEqual([{ p_session: classId, p_body: { text: 'Tragam água!' }, p_key: key, p_expected_actor: userId }]);
  expect(dispatched()).toBe(true);

  fakes.admin.rpc.mockClear();
  reply = () => ({ data: { queued: 0 }, error: null });
  expect((await api(`admin/sessions/${classId}/message`, 'POST', { text: 'Ninguém reservou' }, { 'idempotency-key': randomUUID() })).status).toBe(200);
  expect(dispatched()).toBe(false);

  expect((await api(`admin/sessions/${classId}/message`, 'POST', { text: 'Sem chave' })).status).toBe(422);
  expect((await api(`admin/sessions/${classId}/message`, 'POST', { text: 'oi' }, { 'idempotency-key': randomUUID() })).status).toBe(422);
  expect((await api(`admin/sessions/${classId}/message`, 'POST', { text: 'Outro ator' }, { 'idempotency-key': randomUUID(), 'x-expected-actor': randomUUID() })).status).toBe(409);
  expect(calls('studio_class_message')).toHaveLength(2);
  // A dispatcher failure never turns the message into an error.
  fakes.admin.rpc.mockRejectedValue(new Error('network'));
  reply = () => ({ data: { queued: 1 }, error: null });
  expect((await api(`admin/sessions/${classId}/message`, 'POST', { text: 'Recado com falha de envio' }, { 'idempotency-key': randomUUID() })).status).toBe(200);
});

test('students cannot reach the admin routes', async () => {
  expect((await api(`admin/sessions/${classId}/waitlist`)).status).toBe(403);
  expect((await api(`admin/sessions/${classId}/message`, 'POST', { text: 'Olá turma' }, { 'idempotency-key': randomUUID() })).status).toBe(403);
  expect(calls('studio_waitlist')).toEqual([]); expect(calls('studio_class_message')).toEqual([]);
});

test('a cancelled reservation dispatches waitlist notices at once; a rejected one does not', async () => {
  const reservationId = randomUUID();
  reply = name => name === 'studio_command' ? { data: { outcome: 'applied', replayed: false, reference: { reservationId, sessionId: classId } }, error: null } : { data: {}, error: null };
  expect((await api(`reservations/${reservationId}/cancel`, 'POST', undefined, { 'idempotency-key': randomUUID() })).status).toBe(200);
  expect(dispatched()).toBe(true);
  fakes.admin.rpc.mockClear();
  reply = name => name === 'studio_command' ? { data: { outcome: 'rejected', error: { code: 'CANCELLATION_WINDOW' }, reference: null }, error: null } : { data: {}, error: null };
  expect((await api(`reservations/${reservationId}/cancel`, 'POST', undefined, { 'idempotency-key': randomUUID() })).status).toBe(409);
  expect(dispatched()).toBe(false);
  role = 'admin';
  reply = name => name === 'studio_command' ? { data: { outcome: 'applied', replayed: false, reference: { reservationId, sessionId: classId } }, error: null } : { data: {}, error: null };
  expect((await api(`admin/reservations/${reservationId}/cancel`, 'POST', undefined, { 'idempotency-key': randomUUID() })).status).toBe(200);
  expect(dispatched()).toBe(true);
});

test('editing a published class dispatches (a new time tells who booked, more capacity the waitlist); a draft does not', async () => {
  role = 'admin';
  reply = () => ({ data: { id: classId, sessionStatus: 'published', availability: 1, version: 3 }, error: null });
  expect((await api(`admin/sessions/${classId}`, 'PATCH', { capacity: 6 }, { 'if-match': '"2"' })).status).toBe(200);
  expect(dispatched()).toBe(true);
  fakes.admin.rpc.mockClear();
  reply = () => ({ data: { id: classId, sessionStatus: 'published', availability: 0, version: 3 }, error: null }); // full: only who booked is told
  expect((await api(`admin/sessions/${classId}`, 'PATCH', { startsAt: '2027-01-04T10:15:00Z', endsAt: '2027-01-04T11:00:00Z' }, { 'if-match': '"2"' })).status).toBe(200);
  expect(dispatched()).toBe(true);
  fakes.admin.rpc.mockClear();
  reply = () => ({ data: { id: classId, sessionStatus: 'draft', availability: 5, version: 3 }, error: null });
  expect((await api(`admin/sessions/${classId}`, 'PATCH', { title: 'Spin' }, { 'if-match': '"2"' })).status).toBe(200);
  expect(dispatched()).toBe(false);
});
