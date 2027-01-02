// Controlled provider tests: Brevo and web-push are fakes, nothing leaves the machine.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildMessage, dateTimeLabel, escapeHtml, type ClaimedItem } from '@/lib/server/notifications/messages';
import { sendEmail, sendPush, type PushSend } from '@/lib/server/notifications/channels';
import { runDispatch, type DispatchRpc } from '@/lib/server/notifications/dispatcher';
import { cronAuthorized, cronResponse, dispatchSoon } from '@/lib/server/notifications';
import { pushSubscriptionInput } from '@/contracts';

const origin = 'https://studio.example.invalid';
const secret = 'test-only-cron-secret-0123456789abcdef';
const now = new Date('2026-12-12T19:00:00Z'); // 16:00 in São Paulo
const p256dh = Buffer.alloc(65, 4).toString('base64url'); const auth = Buffer.alloc(16, 7).toString('base64url');
const endpoint = 'https://fcm.googleapis.com/fcm/send/test-device';
function item(overrides: Partial<ClaimedItem> = {}): ClaimedItem {
  return {
    id: randomUUID(), kind: 'class_reminder', attempt: 1, emailPending: true, pushPending: true,
    recipient: { name: 'Maria <b>Silva</b>', email: 'maria@example.invalid', emailOptOut: false },
    session: { id: randomUUID(), title: 'Spin <script>alert(1)</script> & Co', startsAt: '2026-12-12T21:00:00Z', timezone: 'America/Sao_Paulo', cancelUntil: '2026-12-12T20:00:00Z' },
    bikeLabel: 'B07', charge: null, push: [{ endpoint, p256dh, auth }], ...overrides,
  };
}
const emailEnv = { apiKey: 'test-brevo-key-not-real-0000', senderEmail: 'studiobrennomancini@gmail.com', senderName: 'Sprint Club Holambra' };
const pushEnv = { publicKey: 'test-public', privateKey: 'test-private', subject: 'mailto:studiobrennomancini@gmail.com' };
const reply = (status: number) => new Response('{}', { status });

beforeEach(() => {
  vi.stubEnv('APP_ENV', 'test'); vi.stubEnv('APP_ORIGIN', 'http://localhost:3000'); vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:54321'); vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'test-key-placeholder');
  for (const name of ['BREVO_API_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT', 'NOTIFY_CRON_SECRET', 'CRON_SECRET']) vi.stubEnv(name, '');
});
afterEach(() => vi.unstubAllEnvs());

describe('messages', () => {
  test('dates use the class time zone and the short pt-BR weekday', () => {
    expect(dateTimeLabel('2026-12-12T21:00:00Z', 'America/Sao_Paulo')).toBe('sáb 12/12, 18:00');
  });
  test('reminder: today, bike and cancellation deadline only while it is still open', () => {
    const open = buildMessage(item(), origin, now);
    expect(open.push).toEqual({ title: 'Lembrete de aula', body: 'Lembrete: sua aula Spin <script>alert(1)</script> & Co é hoje às 18:00. Bike B07. Se não puder ir, cancele pelo app até 17:00.', url: expect.stringMatching(/^\/aluno\/aulas\//) });
    const closed = buildMessage(item({ session: { ...item().session!, cancelUntil: '2026-12-12T18:00:00Z' }, bikeLabel: null }), origin, now);
    expect(closed.push.body).toBe('Lembrete: sua aula Spin <script>alert(1)</script> & Co é hoje às 18:00.');
    expect(buildMessage(item({ session: { ...item().session!, cancelUntil: null } }), origin, now).push.body).not.toContain('cancele');
  });
  test('cancellation text depends on how the class was paid', () => {
    const base = { kind: 'session_cancelled' as const };
    expect(buildMessage(item({ ...base, charge: 'credit' }), origin, now).push.body).toBe('Sua aula Spin <script>alert(1)</script> & Co de sáb 12/12, 18:00 foi cancelada pelo Studio. O crédito da aula voltou para o seu saldo.');
    expect(buildMessage(item({ ...base, charge: 'period' }), origin, now).push.body).toContain('Sua reserva foi cancelada; nada foi descontado do seu plano.');
    expect(buildMessage(item({ ...base, charge: 'none' }), origin, now).push.body).not.toContain('crédito');
    expect(buildMessage(item({ ...base, charge: 'credit' }), origin, now).push.url).toBe('/aluno/reservas');
  });
  test('HTML escapes names and titles; contacts and site are in the footer', () => {
    const { html, text } = buildMessage(item({ kind: 'session_cancelled', charge: 'credit' }), origin, now);
    expect(html).not.toContain('<script>'); expect(html).not.toContain('<b>');
    expect(html).toContain('Spin &lt;script&gt;alert(1)&lt;/script&gt; &amp; Co');
    expect(html).toContain('Olá, Maria!'); // first name only
    expect(html).toContain('https://wa.me/5519998381528'); expect(html).toContain('@sprintclubholambra'); expect(html).not.toMatch(/[@/]brennomancini/); expect(html).toContain('https://www.instagram.com/sprintclubholambra'); expect(html).toContain(origin);
    expect(text).toContain(`${origin}/aluno/reservas`);
    expect(escapeHtml(`"'&<>`)).toBe('&quot;&#39;&amp;&lt;&gt;');
  });
});

describe('channels', () => {
  test('Brevo request shape and outcome mapping', async () => {
    const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => reply(201));
    const message = buildMessage(item(), origin, now);
    expect(await sendEmail(item(), message, emailEnv, fetcher)).toEqual({ state: 'sent' });
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(init.headers).toMatchObject({ 'api-key': emailEnv.apiKey, 'content-type': 'application/json' });
    expect(JSON.parse(init.body as string)).toMatchObject({ sender: { name: 'Sprint Club Holambra', email: 'studiobrennomancini@gmail.com' }, to: [{ email: 'maria@example.invalid' }], subject: message.subject, htmlContent: message.html, textContent: message.text });
    expect(await sendEmail(item(), message, emailEnv, async () => reply(400))).toEqual({ state: 'skipped', error: 'email:rejected-400' });
    // Key, credits or blocked server: the Studio can solve it, so the notice waits for the next attempts.
    for (const status of [401, 402, 403]) expect(await sendEmail(item(), message, emailEnv, async () => reply(status))).toEqual({ state: 'failed', error: `email:http-${status}` });
    // Same key on every attempt of one notice; a refused repetition means the first one arrived.
    const notice = item(); fetcher.mockClear(); await sendEmail(notice, message, emailEnv, fetcher);
    expect(JSON.parse(fetcher.mock.calls[0][1].body as string).headers).toEqual({ idempotencyKey: notice.id });
    expect(await sendEmail(notice, message, emailEnv, async () => Response.json({ code: 'duplicate_parameter' }, { status: 400 }))).toEqual({ state: 'sent' });
    expect(await sendEmail(item(), message, emailEnv, async () => reply(429))).toEqual({ state: 'failed', error: 'email:http-429' });
    expect(await sendEmail(item(), message, emailEnv, async () => reply(502))).toEqual({ state: 'failed', error: 'email:http-502' });
    expect(await sendEmail(item(), message, emailEnv, async () => { throw new Error('ECONNRESET maria@example.invalid'); })).toEqual({ state: 'failed', error: 'email:network' });
    expect(await sendEmail(item(), message, null, fetcher)).toEqual({ state: 'skipped', error: 'email:unconfigured' });
    expect(await sendEmail(item({ recipient: { name: 'X', email: null, emailOptOut: true } }), message, emailEnv, fetcher)).toEqual({ state: 'skipped', error: 'email:opt-out' });
    expect(await sendEmail(item({ emailPending: false }), message, emailEnv, fetcher)).toEqual({ state: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  test('web-push: expired devices are reported, foreign hosts are never contacted', async () => {
    const gone = 'https://updates.push.services.mozilla.com/wpush/v2/gone';
    const send = vi.fn<PushSend>(async subscription => { if (subscription.endpoint === gone) throw Object.assign(new Error('gone'), { statusCode: 410 }); return {}; });
    const devices = [{ endpoint, p256dh, auth }, { endpoint: gone, p256dh, auth }, { endpoint: 'https://evil.example.com/x', p256dh, auth }];
    const message = buildMessage(item(), origin, now);
    const outcome = await sendPush(item({ push: devices }), message, pushEnv, send);
    expect(outcome).toMatchObject({ state: 'sent', okEndpoints: [endpoint] });
    expect(outcome.goneEndpoints?.sort()).toEqual(['https://evil.example.com/x', gone].sort());
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[0][1])).toEqual({ ...message.push, tag: expect.stringMatching(/^class_reminder:[0-9a-f-]{36}$/) });
    expect(send.mock.calls[0][2]).toMatchObject({ vapidDetails: pushEnv, TTL: 7200, timeout: 5000 });
    expect(await sendPush(item(), message, pushEnv, async () => { throw Object.assign(new Error('x'), { statusCode: 500 }); })).toMatchObject({ state: 'failed' });
    expect(await sendPush(item({ push: [] }), message, pushEnv, send)).toEqual({ state: 'skipped', error: 'push:no-device' });
    expect(await sendPush(item(), message, null, send)).toEqual({ state: 'skipped', error: 'push:unconfigured' });
  });
});

function fakeRpc(batches: ClaimedItem[][]) {
  const calls: { action: string; body: unknown }[] = [];
  const rpc: DispatchRpc = async (_name, args) => {
    calls.push({ action: args.p_action, body: args.p_body });
    return { data: args.p_action === 'claim' ? { items: batches.shift() ?? [] } : { acked: 1 }, error: null };
  };
  return { rpc, calls };
}

describe('dispatcher', () => {
  test('a missing channel never blocks the other and is acknowledged as skipped', async () => {
    vi.stubEnv('VAPID_PUBLIC_KEY', 'test-public'); vi.stubEnv('VAPID_PRIVATE_KEY', 'test-private');
    const first = item(); const { rpc, calls } = fakeRpc([[first]]);
    const pushSend = vi.fn<PushSend>(async () => ({}));
    const counts = await runDispatch({ rpc, origin, pushSend, now: () => now });
    expect(counts).toMatchObject({ claimed: 1, pushSent: 1, emailSent: 0, skipped: 1, failed: 0 });
    expect(calls.map(c => c.action)).toEqual(['claim', 'ack', 'claim']);
    expect(calls[1].body).toEqual({ items: [{ id: first.id, email: 'skipped', push: 'sent', error: 'email:unconfigured', okEndpoints: [endpoint], goneEndpoints: [] }] });
  });
  test('e-mail works without VAPID', async () => {
    vi.stubEnv('BREVO_API_KEY', emailEnv.apiKey);
    const { rpc, calls } = fakeRpc([[item()]]);
    const counts = await runDispatch({ rpc, origin, fetcher: async () => reply(201), now: () => now });
    expect(counts).toMatchObject({ emailSent: 1, pushSent: 0, skipped: 1 });
    expect((calls[1].body as { items: unknown[] }).items[0]).toMatchObject({ email: 'sent', push: 'skipped', error: 'push:unconfigured' });
  });
  test('stops at maxItems', async () => {
    const { rpc, calls } = fakeRpc([[item(), item()], [item(), item()], [item()]]);
    expect((await runDispatch({ rpc, origin, maxItems: 3, batch: 2, now: () => now })).claimed).toBe(4);
    const kinds = ['session_cancelled', 'class_reminder', 'payment_confirmed', 'plan_expiring', 'waitlist_spot', 'class_message', 'classes_received', 'session_moved', 'absence_notice'];
    expect(calls.filter(c => c.action === 'claim').map(c => c.body)).toEqual([{ limit: 2, kinds }, { limit: 1, kinds }]);
  });
  test('dispatchSoon swallows failures', async () => {
    const failing: DispatchRpc = async () => ({ data: null, error: { message: 'boom' } });
    expect(await dispatchSoon(1000, () => failing)).toBeNull();
    expect(await dispatchSoon(1000, () => { throw new Error('no service key'); })).toBeNull();
  });
});

describe('cron route', () => {
  const request = (token?: string, method = 'POST') => new Request('http://localhost:3000/api/cron/notifications', { method, headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });
  test('requires a configured secret of at least 32 characters', async () => {
    expect(cronAuthorized(request(secret))).toBe('unconfigured');
    vi.stubEnv('NOTIFY_CRON_SECRET', 'short-secret');
    expect(cronAuthorized(request('short-secret'))).toBe('unconfigured');
    const response = await cronResponse(request('x'), () => fakeRpc([]).rpc);
    expect(response.status).toBe(503);
  });
  test('rejects missing or wrong tokens and accepts NOTIFY_CRON_SECRET or CRON_SECRET', async () => {
    vi.stubEnv('NOTIFY_CRON_SECRET', secret);
    expect(cronAuthorized(request())).toBe('unauthorized');
    expect(cronAuthorized(request(''))).toBe('unauthorized');
    expect(cronAuthorized(request(`${secret}x`))).toBe('unauthorized');
    expect(cronAuthorized(request(secret))).toBe('ok');
    vi.stubEnv('CRON_SECRET', `${secret}-vercel`);
    expect(cronAuthorized(request(`${secret}-vercel`, 'GET'))).toBe('ok');
    const denied = await cronResponse(request('wrong'), () => fakeRpc([]).rpc);
    expect(denied.status).toBe(401); expect(await denied.json()).toEqual({ ok: false });
  });
  test('returns counts only, never recipients, with no-store', async () => {
    vi.stubEnv('NOTIFY_CRON_SECRET', secret); vi.stubEnv('BREVO_API_KEY', emailEnv.apiKey);
    vi.stubGlobal('fetch', vi.fn(async () => reply(201)));
    try {
      const response = await cronResponse(request(secret), () => fakeRpc([[item()]]).rpc);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ ok: true, claimed: 1, emailSent: 1 });
      expect(text).not.toContain('maria'); expect(text).not.toContain('Spin');
      const failing: DispatchRpc = async () => ({ data: null, error: { message: 'relation x' } });
      const broken = await cronResponse(request(secret), () => failing);
      expect(broken.status).toBe(503); expect(await broken.text()).toBe('{"ok":false}');
    } finally { vi.unstubAllGlobals(); }
  });
});

test('the real web-push library encrypts our payload with ephemeral test keys (generated here, never committed)', async () => {
  const webpush = await import('web-push');
  const { createECDH, randomBytes } = await import('node:crypto');
  const vapid = webpush.generateVAPIDKeys();
  const browser = createECDH('prime256v1'); browser.generateKeys();
  const subscription = { endpoint, keys: { p256dh: browser.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
  expect(pushSubscriptionInput.safeParse(subscription).success).toBe(true);
  const message = buildMessage(item(), origin, now);
  const details = webpush.generateRequestDetails(subscription, JSON.stringify(message.push), { vapidDetails: { subject: 'mailto:studiobrennomancini@gmail.com', publicKey: vapid.publicKey, privateKey: vapid.privateKey }, TTL: 7200 });
  expect(details.endpoint).toBe(endpoint);
  expect(details.headers).toMatchObject({ TTL: 7200, 'Content-Encoding': 'aes128gcm' });
  expect(String((details.headers as Record<string, unknown>).Authorization)).toMatch(/^vapid t=.+, k=/);
  expect((details.body as Buffer).includes(Buffer.from('Lembrete'))).toBe(false); // encrypted
});

test('PushSubscription.toJSON() is accepted; foreign hosts and bad keys are not', () => {
  expect(pushSubscriptionInput.parse({ endpoint, expirationTime: null, keys: { p256dh, auth } })).toMatchObject({ endpoint });
  for (const host of ['https://web.push.apple.com/abc', 'https://wns2-par02p.notify.windows.com/w/?token=x', 'https://updates.push.services.mozilla.com/wpush/v2/x']) {
    expect(pushSubscriptionInput.safeParse({ endpoint: host + 'abcdefghij', keys: { p256dh, auth } }).success).toBe(true);
  }
  for (const bad of ['https://evil.example.com/abcdefghijklmnop', 'https://fcm.googleapis.com.evil.example/abcdefghij', 'http://fcm.googleapis.com/fcm/send/abcdefghij', 'https://user@fcm.googleapis.com/abcdefghijk']) {
    expect(pushSubscriptionInput.safeParse({ endpoint: bad, keys: { p256dh, auth } }).success).toBe(false);
  }
  expect(pushSubscriptionInput.safeParse({ endpoint, keys: { p256dh: 'x', auth } }).success).toBe(false);
});
