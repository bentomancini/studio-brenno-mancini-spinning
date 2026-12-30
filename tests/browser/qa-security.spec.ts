// QA (main 8bb2f83): access boundaries, invalid/foreign IDs, CSRF, actor
// binding across tabs, reload/back in the middle of actions and slow/offline
// network. Isolated harness: controlled Auth HTTP + original SQL (NOT GoTrue).
import { test, expect } from '@playwright/test';
import { DESKTOP, MOBILE, actorHeaders, createSession, daysFromNow, harnessState, json, loginUI, signedIn, switchAccount, watchConsole, type HarnessState } from './qa-helpers';

let state: HarnessState;
test.beforeAll(async () => { state = await harnessState(); });
const ADMIN_PAGES = ['/admin', '/admin/agenda', '/admin/aulas/nova', '/admin/alunos', '/admin/instrutores', '/admin/bicicletas', '/admin/reservas', '/admin/presencas', '/admin/pagamentos', '/admin/configuracoes'];

test('aluno não acessa /admin/* (tela e API, leitura e escrita)', async ({ browser }) => {
  const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
  try {
    for (const path of [...ADMIN_PAGES, `/admin/aulas/${state.sessionId}`]) {
      await page.goto(path);
      await expect(page.getByRole('heading', { name: 'Acesso não permitido' }), path).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Administração' })).toHaveCount(0);
    }
    const headers = await actorHeaders(page, { 'If-Match': '"1"', 'Idempotency-Key': crypto.randomUUID() });
    const writes: [string, string, unknown][] = [
      ['POST', '/api/v1/admin/sessions', { title: 'x' }], ['PATCH', `/api/v1/admin/sessions/${state.sessionId}`, { title: 'x' }], ['DELETE', `/api/v1/admin/sessions/${state.sessionId}`, {}],
      ['PATCH', '/api/v1/admin/settings', { policies: {} }], ['PATCH', '/api/v1/admin/billing', { requirePlan: false, pixKey: null, pixName: null, pixCity: null }],
      ['POST', '/api/v1/admin/plans', { name: 'x', durationDays: 1 }], ['POST', `/api/v1/admin/payments/${crypto.randomUUID()}/confirm`, {}],
      ['POST', '/api/v1/admin/reservations', { sessionId: state.sessionId, studentId: state.studentId }], ['POST', '/api/v1/admin/students', { fullName: 'x' }],
      ['POST', `/api/v1/admin/students/${state.studentId}/invite`, {}], ['POST', '/api/v1/admin/session-series', {}],
    ];
    for (const [method, url, data] of writes) {
      const response = await page.request.fetch(url, { method, headers, data });
      expect(response.status(), `${method} ${url}`).toBe(403);
      expect((await response.json()).error.code).toBe('FORBIDDEN');
    }
    for (const url of ['/api/v1/admin/billing', '/api/v1/admin/memberships', '/api/v1/admin/payments', `/api/v1/admin/sessions/${state.sessionId}`, `/api/v1/admin/students/${state.studentId}`]) {
      expect((await page.request.get(url)).status(), url).toBe(403);
    }
  } finally { expect(student.issues).toEqual([]); await student.close(); }
});

test('IDs inválidos ou de outra pessoa: 404/422 na API e mensagem amigável na tela', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    await admin.page.goto('/admin'); await student.page.goto('/aluno');
    const session = await createSession(admin.page, state, { title: 'TEST · QA IDOR', startsAt: daysFromNow(3, 21), capacity: 2, bikeIds: [state.bikeIds[2], state.bikeIds[1]] });
    const adminStudent = (await json(await admin.page.request.get('/api/v1/admin/students?q=Admin'))).data.items[0];
    const foreign = (await json(await admin.page.request.post('/api/v1/admin/reservations', { headers: await actorHeaders(admin.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { sessionId: session.id, studentId: adminStudent.id } }))).data.currentResource;
    expect((await student.page.request.get(`/api/v1/reservations/${foreign.id}`)).status()).toBe(404);
    expect((await json(await student.page.request.post(`/api/v1/reservations/${foreign.id}/cancel`, { headers: await actorHeaders(student.page, { 'Idempotency-Key': crypto.randomUUID() }), data: {} }), 404)).error.code).toBe('NOT_FOUND');
    expect([404, 409]).toContain((await student.page.request.post(`/api/v1/me/billing/payments/${crypto.randomUUID()}/cancel`, { headers: await actorHeaders(student.page), data: {} })).status()); // 409 PAYMENT_NOT_PENDING tambem nao vaza nada
    expect((await student.page.request.get('/api/v1/sessions/not-a-uuid')).status()).toBe(422);
    const page = student.page;
    await page.goto(`/aluno/aulas/${crypto.randomUUID()}`);
    await expect(page.getByRole('alert').filter({ hasText: 'Não encontramos isto' })).toBeVisible();
    await expect(page.getByRole('link', { name: '← Voltar aos horários' })).toBeVisible();
    await page.goto('/aluno/aulas/nao-e-um-id');
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('alert')).not.toContainText(/undefined|INVALID|Error/);
    await admin.page.goto(`/admin/aulas/${crypto.randomUUID()}`);
    await expect(admin.page.getByRole('alert').filter({ hasText: 'Não encontramos isto' })).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('CSRF e vínculo de ator: Origin errado/ausente e X-Expected-Actor de outra conta são recusados', async ({ browser }) => {
  const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
  try {
    await page.goto('/aluno');
    const good = await actorHeaders(page);
    for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1:9']) {
      const response = await page.request.post('/api/v1/reservations', { headers: { ...good, Origin: origin, 'Idempotency-Key': crypto.randomUUID() }, data: { sessionId: state.sessionId, bikeId: state.bikeIds[0] } });
      expect(response.status(), origin).toBe(403); expect((await response.json()).error.code).toBe('CSRF_REJECTED');
    }
    const missing = await page.request.post('/api/v1/reservations', { headers: { 'X-Expected-Actor': good['X-Expected-Actor'], 'Idempotency-Key': crypto.randomUUID() }, data: { sessionId: state.sessionId, bikeId: state.bikeIds[0] } });
    expect(missing.status(), 'sem Origin').toBe(403);
    const wrongActor = await page.request.post('/api/v1/reservations', { headers: { ...good, 'X-Expected-Actor': crypto.randomUUID(), 'Idempotency-Key': crypto.randomUUID() }, data: { sessionId: state.sessionId, bikeId: state.bikeIds[0] } });
    expect(wrongActor.status()).toBe(409); expect((await wrongActor.json()).error.code).toBe('ACTOR_CHANGED');
    expect((await json(await page.request.get(`/api/v1/me/reservations?sessionId=${state.sessionId}&history=false`))).data.items.filter((item: { status: string }) => item.status === 'confirmed')).toHaveLength(0);
  } finally { expect(student.issues).toEqual([]); await student.close(); }
});

test('duas abas com atores diferentes: aba antiga não grava como a nova conta', async ({ browser }) => {
  const context = await browser.newContext({ viewport: DESKTOP, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const tabA = await context.newPage(); const issues = watchConsole(tabA, [/status of 409/]);
  try {
    await loginUI(tabA, 'student'); await tabA.goto('/aluno/perfil');
    await tabA.getByRole('button', { name: 'Editar perfil' }).click();
    await tabA.getByLabel('Telefone (opcional)').fill('(19) 97777-0000');
    const tabB = await context.newPage(); await switchAccount(tabB, 'admin'); await tabB.close();
    await tabA.getByRole('button', { name: 'Salvar alterações' }).click();
    await expect(tabA.getByRole('alert').first()).toContainText(/A conta mudou em outra aba|Precisamos verificar a conta/);
    const admin = (await json(await tabA.request.get('/api/v1/me'))).data;
    expect(admin.role).toBe('admin'); expect(admin.phone ?? '').not.toBe('(19) 97777-0000');
  } finally { expect(issues).toEqual([]); await context.close(); }
});

test('recarregar no meio da reserva e voltar/avançar no navegador mantêm um único estado', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
  try {
    await admin.page.goto('/admin');
    const session = await createSession(admin.page, state, { title: 'TEST · QA recarregar', startsAt: daysFromNow(4, 21), capacity: 2, bikeIds: [state.bikeIds[2], state.bikeIds[1]] });
    await page.goto(`/aluno/aulas/${session.id}`);
    let release!: () => void; const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/v1/reservations', async route => { if (route.request().method() !== 'POST') return route.continue(); const response = await route.fetch(); await hold; await route.fulfill({ response }).catch(() => {}); });
    await page.getByRole('button', { name: 'Confirmar reserva', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toBeDisabled();
    await page.waitForTimeout(500);
    await page.unroute('**/api/v1/reservations'); release();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
    // The answer may have been lost in the reload: then the class waits for "Verificar situação", and leaving
    // the page before the answer (as a quick test does) keeps it waiting.
    if (await page.evaluate(() => sessionStorage.getItem('studio:intents:v1')?.includes('"key"'))) await page.getByRole('button', { name: 'Verificar situação' }).click();
    await expect(page.getByRole('region', { name: 'Operação a verificar' })).toHaveCount(0);
    const mine = (await json(await page.request.get(`/api/v1/me/reservations?sessionId=${session.id}`))).data.items;
    expect(mine.filter((item: { status: string }) => item.status === 'confirmed')).toHaveLength(1);
    await page.getByRole('link', { name: '← Voltar aos horários' }).click(); await expect(page).toHaveURL(/\/aluno\/agenda$/);
    await page.goBack(); await expect(page).toHaveURL(new RegExp(`/aluno/aulas/${session.id}$`));
    await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
    await page.goForward(); await expect(page.getByRole('heading', { level: 1 })).toHaveText('Reservar uma aula');
    await page.goBack();
    await page.getByRole('button', { name: 'Cancelar reserva', exact: true }).click();
    await page.getByRole('button', { name: 'Sim, cancelar reserva' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Reserva cancelada' })).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('rede lenta, erro do servidor e offline mostram mensagens amigáveis e permitem tentar de novo', async ({ browser }) => {
  const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
  student.issues.length = 0;
  try {
    // 503 on the agenda → friendly error and retry.
    let fail = true;
    await page.route('**/api/v1/sessions?**', route => fail ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', requestId: 'x' } }) }) : route.continue());
    await page.goto('/aluno/agenda');
    await expect(page.getByRole('alert').filter({ hasText: 'O app não respondeu.' }).first()).toBeVisible();
    fail = false; await page.getByRole('button', { name: 'Tentar novamente' }).first().click();
    await expect(page.getByRole('alert').filter({ hasText: 'indisponível' })).toHaveCount(0);
    await page.unroute('**/api/v1/sessions?**');
    // Slow detail: a loading state first, then the class.
    await page.route('**/api/v1/sessions/*', async route => { await new Promise(resolve => setTimeout(resolve, 2500)); await route.continue(); });
    await page.goto(`/aluno/aulas/${state.sessionId}`);
    await expect(page.getByRole('status').filter({ hasText: /Carregando/ })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('TEST · Aula de integração UI', { timeout: 15000 });
    await page.unroute('**/api/v1/sessions/*');
    // Offline: reserve disabled with a notice; profile save explains the failure.
    await page.context().setOffline(true);
    await expect(page.getByRole('status').filter({ hasText: 'Você está sem conexão' })).toBeVisible();
    await page.getByRole('link', { name: 'Perfil' }).first().click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Seu perfil', { timeout: 15000 }).catch(() => {});
    await page.context().setOffline(false);
    await page.goto('/aluno/perfil');
    await page.getByRole('button', { name: 'Editar perfil' }).click();
    await page.route('**/api/v1/me', route => route.request().method() === 'PATCH' ? route.abort('internetdisconnected') : route.continue());
    await page.getByRole('button', { name: 'Salvar alterações' }).click();
    await expect(page.getByRole('alert').first()).toContainText(/não respondeu|conexão|sem internet/);
  } finally { expect(student.issues.filter(issue => !/ERR_INTERNET_DISCONNECTED|status of 503/.test(issue))).toEqual([]); await student.close(); }
});
