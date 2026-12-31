// Profile notifications against the real BFF/SQL. Real Web Push needs a browser
// push service, so Notification and the PushManager are simulated in the page;
// what is verified is the UI flow and the subscription stored by the server.
import { test, expect, type Browser, type Page } from '@playwright/test';
import { realError } from './qa-helpers';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const ORIGIN = { Origin: 'http://127.0.0.1:3210' };

async function student(browser: Browser, options: { userAgent?: string; mockPush?: boolean } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce', ...(options.userAgent ? { userAgent: options.userAgent } : {}) });
  const page = await context.newPage(); const errors: string[] = [];
  page.on('pageerror', error => { if (realError(error.message)) errors.push(error.message); });
  if (options.mockPush) await page.addInitScript(() => {
    const state: { sub: unknown } = { sub: null };
    const w = window as unknown as Record<string, unknown>;
    const subscription = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/harness-test-endpoint-0001', options: { applicationServerKey: null },
      toJSON() { return { endpoint: this.endpoint, expirationTime: null, keys: { p256dh: 'BHarnessTestP256dhKeyNotRealAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', auth: 'harnessTestAuth0000000' } }; },
      async unsubscribe() { state.sub = null; w.__unsubscribed = true; return true; },
    };
    const pushManager = {
      async getSubscription() { return state.sub; },
      async subscribe(options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) { w.__subscribeOptions = { userVisibleOnly: options.userVisibleOnly, keyLength: options.applicationServerKey.length, firstByte: options.applicationServerKey[0] }; state.sub = subscription; return subscription; },
    };
    const registration = { pushManager };
    const sw = navigator.serviceWorker;
    Object.defineProperty(sw, 'getRegistration', { value: async () => registration });
    Object.defineProperty(sw, 'register', { value: async () => registration });
    Object.defineProperty(sw, 'ready', { get: () => Promise.resolve(registration) });
    let permission = 'default';
    w.Notification = class { static get permission() { return permission; } static async requestPermission() { w.__asked = (Number(w.__asked) || 0) + 1; permission = 'granted'; return permission; } };
    if (!('PushManager' in window)) w.PushManager = function PushManager() {};
  });
  const response = await page.request.post('/api/v1/auth/login', { headers: ORIGIN, data: { email: 'student-ui@example.invalid', password: 'test-browser-password-123' } });
  expect(response.status()).toBe(200);
  const identity = (await (await page.request.get('/api/v1/session')).json()).data as { userId: string; studentId: string };
  return { page, errors, identity, close: () => context.close() };
}
const prefs = async (page: Page) => (await (await page.request.get('/api/v1/me/notifications')).json()).data as { emailReminders: boolean; pushSubscriptions: number };

test('profile: e-mail reminder switch and push subscription reach the server', async ({ browser }) => {
  test.setTimeout(90000);
  const s = await student(browser, { mockPush: true });
  try {
    await s.page.goto('/aluno/perfil');
    const section = s.page.locator('#notificacoes');
    await expect(section.getByRole('heading', { name: 'Notificações' })).toBeVisible();
    await expect(section.getByRole('listitem').filter({ hasText: 'Lembrete 2 horas antes de cada aula reservada' })).toBeVisible();
    await expect(section.getByText('Aula cancelada, mudança de horário, pagamento confirmado, vaga na lista de espera e recados do Studio sempre chegam por e-mail.')).toBeVisible();

    // E-mail reminders: PATCH and persisted.
    const toggle = section.getByRole('switch', { name: 'Lembretes por e-mail (2h antes da aula e plano vencendo)' });
    await expect(toggle).toBeChecked();
    const patch = s.page.waitForRequest(request => request.url().endsWith('/api/v1/me/notifications') && request.method() === 'PATCH');
    await toggle.click();
    expect((await patch).postDataJSON()).toEqual({ emailReminders: false });
    await expect(section.getByRole('status').filter({ hasText: 'Lembretes por e-mail desligados.' })).toBeVisible();
    expect((await prefs(s.page)).emailReminders).toBe(false);
    await s.page.reload();
    await expect(section.getByRole('switch', { name: 'Lembretes por e-mail (2h antes da aula e plano vencendo)' })).not.toBeChecked();
    await section.getByRole('switch', { name: 'Lembretes por e-mail (2h antes da aula e plano vencendo)' }).click();
    await expect(section.getByRole('status').filter({ hasText: 'Lembretes por e-mail ligados.' })).toBeVisible();
    expect((await prefs(s.page)).emailReminders).toBe(true);

    // Push: permission only after the tap, VAPID key decoded, subscription stored.
    expect(await s.page.evaluate(() => (window as unknown as { __asked?: number }).__asked ?? 0)).toBe(0);
    const before = (await prefs(s.page)).pushSubscriptions;
    await section.getByRole('button', { name: 'Ativar notificações' }).click();
    await expect(section.getByText('Ativadas neste aparelho', { exact: true })).toBeVisible();
    await expect(section.getByRole('status').filter({ hasText: 'Notificações ativadas neste aparelho.' })).toBeVisible();
    expect(await s.page.evaluate(() => (window as unknown as { __subscribeOptions: unknown }).__subscribeOptions)).toEqual({ userVisibleOnly: true, keyLength: 65, firstByte: 4 });
    expect((await prefs(s.page)).pushSubscriptions).toBe(before + 1);
    await section.getByRole('button', { name: 'Desativar' }).click();
    await expect(section.getByRole('button', { name: 'Ativar notificações' })).toBeVisible();
    expect(await s.page.evaluate(() => (window as unknown as { __unsubscribed?: boolean }).__unsubscribed)).toBe(true);
    expect((await prefs(s.page)).pushSubscriptions).toBe(before);
    expect(await s.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { expect(s.errors).toEqual([]); await s.close(); }
});

test('activation request after sign-in: asks until subscribed, "Agora não" lasts the visit, opting out in the profile stops it', async ({ browser }) => {
  test.setTimeout(90000);
  const s = await student(browser, { mockPush: true });
  try {
    const dialog = s.page.getByRole('dialog', { name: 'Ative as notificações' });
    await s.page.goto('/aluno');
    await expect(dialog).toBeVisible();
    expect(await s.page.evaluate(() => (window as unknown as { __asked?: number }).__asked ?? 0)).toBe(0);
    await dialog.getByRole('button', { name: 'Agora não' }).click();
    await expect(dialog).toHaveCount(0);
    await s.page.goto('/aluno/agenda');
    await expect(s.page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(dialog).toHaveCount(0);

    // New visit (tab session cleared): asks again; activating subscribes and closes it.
    await s.page.evaluate(() => sessionStorage.clear());
    const before = (await prefs(s.page)).pushSubscriptions;
    await s.page.goto('/aluno');
    await dialog.getByRole('button', { name: 'Ativar notificações' }).click();
    await expect(dialog).toHaveCount(0);
    expect((await prefs(s.page)).pushSubscriptions).toBe(before + 1);

    // Turning it off in the profile is the opt-out: no more requests on this device.
    // (The simulated PushManager forgets its subscription on each page load.)
    await s.page.goto('/aluno/perfil');
    await expect(dialog).toHaveCount(0);
    await s.page.locator('#notificacoes').getByRole('button', { name: 'Ativar notificações' }).click();
    await s.page.locator('#notificacoes').getByRole('button', { name: 'Desativar' }).click();
    await expect(s.page.locator('#notificacoes').getByRole('button', { name: 'Ativar notificações' })).toBeVisible();
    await s.page.evaluate(() => sessionStorage.clear());
    await s.page.goto('/aluno');
    await expect(s.page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(dialog).toHaveCount(0);
  } finally { expect(s.errors).toEqual([]); await s.close(); }
});

test('activation request waits while another window is open and comes after it closes', async ({ browser, request }) => {
  test.setTimeout(60000);
  const s = await student(browser, { mockPush: true });
  try {
    const state = await (await request.get('http://127.0.0.1:3211/__test/state')).json() as { sessionId: string; bikeIds: string[] };
    const booked = await s.page.request.post('/api/v1/reservations', { headers: { ...ORIGIN, 'X-Expected-Actor': s.identity.userId, 'Idempotency-Key': crypto.randomUUID() }, data: { sessionId: state.sessionId, bikeId: state.bikeIds[1] } });
    expect(booked.status()).toBe(200);
    // Slow connection: the server answers about notices only after the person has opened something.
    let answer = () => {}; const held = new Promise<void>(resolve => { answer = resolve; });
    await s.page.route('**/api/v1/notifications/vapid-public-key', async route => { await held; await route.continue(); });
    const dialog = s.page.getByRole('dialog', { name: 'Ative as notificações' }); const cancelling = s.page.getByRole('dialog', { name: 'Cancelar esta reserva?' });
    await s.page.goto(`/aluno/aulas/${state.sessionId}`);
    await s.page.getByRole('button', { name: 'Cancelar reserva' }).click();
    await expect(cancelling).toBeVisible();
    const answered = s.page.waitForResponse('**/api/v1/notifications/vapid-public-key'); answer(); await answered;
    await s.page.waitForTimeout(6000);
    await expect(dialog).toHaveCount(0); await expect(cancelling).toBeVisible();
    await cancelling.getByRole('button', { name: 'Sim, cancelar reserva' }).click();
    await expect(s.page.getByText('Sua reserva nesta aula foi cancelada.')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(dialog).toBeVisible({ timeout: 10000 });
    await dialog.getByRole('button', { name: 'Agora não' }).click();
    await s.page.waitForTimeout(5000);
    await expect(dialog).toHaveCount(0);
  } finally { expect(s.errors).toEqual([]); await s.close(); }
});

test('profile: iPhone outside the installed app, server without VAPID, and the invite after booking', async ({ browser, request }) => {
  test.setTimeout(90000);
  const iphone = await student(browser, { userAgent: IPHONE });
  try {
    await iphone.page.goto('/aluno/perfil');
    await expect(iphone.page.locator('#notificacoes').getByText(/No iPhone e no iPad, primeiro adicione o app à Tela de Início/)).toBeVisible();
    await expect(iphone.page.getByRole('button', { name: 'Ativar notificações' })).toHaveCount(0);
  } finally { await iphone.close(); }

  const s = await student(browser, { mockPush: true });
  try {
    await s.page.route('**/api/v1/notifications/vapid-public-key', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'PUSH_UNCONFIGURED' } }) }));
    await s.page.goto('/aluno/perfil');
    await expect(s.page.locator('#notificacoes').getByText('Em breve.')).toBeVisible();
    await expect(s.page.getByRole('switch', { name: 'Lembretes por e-mail (2h antes da aula e plano vencendo)' })).toBeVisible();
    await s.page.unroute('**/api/v1/notifications/vapid-public-key');

    // Invite after a confirmed booking: a link, never an automatic permission prompt.
    const state = await (await request.get('http://127.0.0.1:3211/__test/state')).json() as { sessionId: string; bikeIds: string[] };
    const booked = await s.page.request.post('/api/v1/reservations', { headers: { ...ORIGIN, 'X-Expected-Actor': s.identity.userId, 'Idempotency-Key': crypto.randomUUID() }, data: { sessionId: state.sessionId, bikeId: state.bikeIds[2] } });
    expect(booked.status()).toBe(200);
    await s.page.goto(`/aluno/aulas/${state.sessionId}`);
    // The activation request opens first; "Agora não" closes it for this visit.
    await s.page.getByRole('dialog', { name: 'Ative as notificações' }).getByRole('button', { name: 'Agora não' }).click();
    await expect(s.page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
    const invite = s.page.getByRole('note').filter({ hasText: 'Quer receber um lembrete no celular 2h antes?' });
    await expect(invite).toBeVisible();
    expect(await s.page.evaluate(() => (window as unknown as { __asked?: number }).__asked ?? 0)).toBe(0);
    await invite.getByRole('link', { name: 'Ativar' }).click();
    await expect(s.page).toHaveURL(/\/aluno\/perfil#notificacoes$/);
    await expect(s.page.getByRole('button', { name: 'Ativar notificações' })).toBeVisible();
  } finally { expect(s.errors).toEqual([]); await s.close(); }
});
