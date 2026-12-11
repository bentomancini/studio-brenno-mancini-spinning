// Browser tests against unchanged Next/BFF + original native SQL. Identity is a
// controlled provider in harness.mts. These are NOT GoTrue/SMTP end-to-end tests.
import { test, expect, type Page } from '@playwright/test';

let consoleIssues: string[] = [];
test.beforeEach(async ({ page }) => { consoleIssues = []; page.on('console', message => { if (message.type() === 'error' && !/Failed to load resource.*(?:status of (?:401|403|409|422|503)|net::ERR_FAILED|net::ERR_INTERNET_DISCONNECTED)/.test(message.text())) consoleIssues.push(`${message.text()} [${message.location().url}]`); }); });
test.afterEach(() => expect(consoleIssues).toEqual([]));
type TestState = { sessionId: string; bikeIds: string[]; startsAt: string; instructorId: string; studentId: string };
async function login(page: Page, role = 'student') {
  await page.goto('/entrar'); await page.getByLabel('E-mail', { exact: true }).fill(`${role}-ui@example.invalid`); await page.getByLabel('Senha', { exact: true }).fill('test-browser-password-123'); await page.getByRole('button', { name: 'Entrar', exact: true }).click(); await expect(page).toHaveURL(role === 'admin' ? /\/admin$/ : /\/aluno$/);
}
async function noOverflow(page: Page) { expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); }
test('student: durable unknown intention, identical retry, real SQL reserve/cancel, screens at four widths and server admin denial', async ({ page, request }, info) => {
  test.setTimeout(180000); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const state: TestState = await (await request.get('http://127.0.0.1:3211/__test/state')).json();
  await page.goto('/aluno/agenda'); await expect(page).toHaveURL(/\/entrar\?returnTo=/);
  await login(page); await page.goto(`/aluno/aulas/${state.sessionId}`); await expect(page.getByRole('heading', { name: 'TEST · Aula de integração UI' })).toBeVisible();
  await page.getByLabel('TEST-B01Disponível').check();
  await page.context().setOffline(true); await expect(page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toBeDisabled(); await expect(page.getByRole('status').filter({ hasText: 'Você está sem conexão' })).toBeVisible(); expect(await page.evaluate(() => sessionStorage.getItem('studio:intents:v1'))).toBeNull(); await page.context().setOffline(false); await expect(page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toBeEnabled();
  const sent: { key: string; body: string }[] = []; let disconnect = true;
  await page.route('**/api/v1/reservations', async route => { if (route.request().method() !== 'POST') return route.continue(); sent.push({ key: route.request().headers()['idempotency-key'], body: route.request().postData()! }); if (disconnect) { disconnect = false; return route.abort('failed'); } return route.continue(); });
  await page.getByRole('button', { name: 'Confirmar reserva', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Verifique sua reserva' })).toBeVisible();
  const stored = await page.evaluate(() => sessionStorage.getItem('studio:intents:v1')); expect(stored).toContain(sent[0].key); expect(stored).not.toMatch(/password|token|email|fullName|TEST/);
  await page.reload(); await page.getByRole('button', { name: 'Verificar situação' }).click(); await expect(page.getByRole('status').filter({ hasText: 'Ainda não temos a resposta' })).toHaveClass('notice info');
  await page.getByRole('button', { name: 'Tentar de novo' }).click(); await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible(); expect(sent).toHaveLength(2); expect(sent[1]).toEqual(sent[0]);
  await page.getByRole('button', { name: 'Cancelar reserva', exact: true }).click(); const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible(); await expect(dialog.getByRole('heading')).toHaveText('Cancelar esta reserva?');
  await page.keyboard.press('Escape'); await expect(dialog).not.toBeVisible(); await expect(page.getByRole('button', { name: 'Cancelar reserva', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Cancelar reserva', exact: true }).click(); await page.getByRole('button', { name: 'Confirmar cancelamento' }).click(); await expect(page.getByRole('status').filter({ hasText: 'Reserva cancelada' })).toBeVisible();
  for (const size of [{ width: 320, height: 800 }, { width: 360, height: 800 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    for (const [path, name] of [['/aluno', 'home'], ['/aluno/agenda', 'schedule'], [`/aluno/aulas/${state.sessionId}`, 'detail'], ['/aluno/reservas', 'reservations'], ['/aluno/historico', 'history'], ['/aluno/perfil', 'profile']]) {
      await page.goto(path); await expect(page.locator('h1')).toBeVisible(); await expect(page.locator('.loading')).toHaveCount(0); if (name === 'schedule') { await page.getByLabel('Data de referência').fill(state.startsAt.slice(0, 10)); await page.getByRole('button', { name: 'Dia', exact: true }).click(); await expect(page.getByRole('heading', { name: 'TEST · Aula de integração UI' })).toBeVisible(); } if (name === 'detail' && size.width === 360) { const cta = page.getByRole('button', { name: 'Confirmar reserva', exact: true }); await cta.evaluate(element => element.scrollIntoView({ block: 'center' })); const box = await cta.boundingBox(); const nav = await page.getByRole('navigation', { name: 'Navegação rápida do aluno' }).boundingBox(); expect(box!.y + box!.height).toBeLessThan(nav!.y); } await page.evaluate(() => document.fonts.ready); await noOverflow(page); await page.screenshot({ path: info.outputPath(`student-${name}-${size.width}.png`), fullPage: true });
    }
  }
  await page.goto('/admin'); await expect(page.getByRole('heading', { name: 'Acesso não permitido' })).toBeVisible(); expect(await page.locator('text=Visão geral').count()).toBe(0);
  await page.goto('/aluno/perfil'); await page.getByRole('button', { name: 'Editar perfil' }).click(); await page.getByLabel('Telefone (opcional)').fill('+55 11 0000-0000'); await page.getByRole('button', { name: 'Salvar alterações' }).click(); await expect(page.getByRole('status').filter({ hasText: 'Perfil salvo' })).toBeVisible();
  await page.getByRole('button', { name: 'Editar perfil' }).click(); await page.getByLabel('Nome completo').fill('TEST · Edição concorrente');
  const profile = await (await page.request.get('/api/v1/me')).json(); expect((await page.request.patch('/api/v1/me', { headers: { Origin: 'http://127.0.0.1:3210', 'X-Expected-Actor': profile.data.id, 'If-Match': `"${profile.data.version}"` }, data: { fullName: 'TEST · Atualizado por outra sessão' } })).status()).toBe(200);
  await page.getByRole('button', { name: 'Salvar alterações' }).click(); await expect(page.getByRole('alert').filter({ hasText: 'alterado por outra pessoa' })).toBeVisible(); await page.getByRole('button', { name: 'Descartar edição e recarregar' }).click();
  expect(errors).toEqual([]);
});
test('old create replay after a committed cancellation displays the current cancelled state, never a false confirmation', async ({ page, request }) => {
  const state: TestState = await (await request.get('http://127.0.0.1:3211/__test/state')).json(); await login(page); await page.goto(`/aluno/aulas/${state.sessionId}`); await page.getByLabel('TEST-B01Disponível').check();
  const originalActor = (await (await page.request.get('/api/v1/session')).json()).data.userId;
  await page.route('**/api/v1/reservations', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const result = await (await route.fetch()).json();
    const cancel = await page.request.post(`/api/v1/reservations/${result.data.currentResource.id}/cancel`, { headers: { Origin: 'http://127.0.0.1:3210', 'X-Expected-Actor': originalActor, 'Idempotency-Key': crypto.randomUUID() }, data: {} }); expect(cancel.status()).toBe(200);
    return route.abort('failed');
  });
  await page.getByRole('button', { name: 'Confirmar reserva', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Verifique sua reserva' })).toBeVisible(); await page.reload(); await page.getByRole('button', { name: 'Verificar situação' }).click(); await expect(page.getByRole('status').filter({ hasText: 'Reserva cancelada' })).toBeVisible(); await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toHaveCount(0);
});
test('admin: CRUD, versions, class inventory, on-behalf reservation, attendance, atomic class cancellation and responsive evidence', async ({ page, request }, info) => {
  test.setTimeout(180000); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const state: TestState = await (await request.get('http://127.0.0.1:3211/__test/state')).json(); await login(page, 'admin');
  await page.goto('/admin/alunos'); await page.getByRole('button', { name: 'Adicionar aluno' }).click(); await page.getByLabel('Nome completo').fill('TEST · Pré-cadastro browser'); await page.getByLabel('E-mail de contato (opcional)').fill('pre-browser@example.invalid'); await page.getByRole('button', { name: 'Salvar cadastro' }).click(); await expect(page.getByRole('status').filter({ hasText: 'Cadastro salvo' })).toBeVisible();
  const row = page.getByRole('article').filter({ hasText: 'TEST · Pré-cadastro browser' }); await row.getByRole('button', { name: 'Editar', exact: true }).click(); await page.getByLabel('Telefone (opcional)').fill('0000'); await page.getByRole('button', { name: 'Salvar cadastro' }).click(); await expect(row).toContainText('0000');
  await row.getByRole('button', { name: 'Arquivar', exact: true }).click(); await page.getByRole('button', { name: 'Confirmar arquivamento' }).click(); await expect(row).toContainText('Arquivado'); await row.getByRole('button', { name: 'Desarquivar', exact: true }).click(); await page.getByRole('dialog').getByRole('button', { name: 'Desarquivar', exact: true }).click(); await expect(row).toContainText('Ativo');
  await page.goto('/admin/instrutores'); await page.getByRole('button', { name: 'Adicionar instrutor' }).click(); await page.getByLabel('Nome', { exact: true }).fill('TEST · Instrutor browser'); await page.getByLabel('Biografia (opcional)').fill('Cadastro sintético para teste isolado.'); await page.getByRole('button', { name: 'Salvar cadastro' }).click(); await expect(page.getByRole('heading', { name: 'TEST · Instrutor browser', exact: true })).toBeVisible();
  await page.goto('/admin/bicicletas'); await page.getByRole('button', { name: 'Adicionar bicicleta' }).click(); await page.getByLabel('Identificador da bicicleta').fill('TEST-B04'); await page.getByRole('button', { name: 'Salvar cadastro' }).click(); await expect(page.getByRole('heading', { name: 'TEST-B04' })).toBeVisible();
  await page.goto('/admin/aulas/nova'); await expect(page.getByRole('dialog')).toBeVisible(); await page.getByLabel('Título', { exact: true }).fill('TEST · Aula criada no browser'); await page.getByLabel('Instrutor', { exact: true }).selectOption({ label: 'TEST · Instrutor browser' });
  const start = new Date(state.startsAt); start.setUTCDate(start.getUTCDate() + 1); const date = start.toISOString().slice(0, 10);
  await page.getByLabel('Data da aula').fill(date); await page.getByLabel('Horário de início').fill('07:00'); await page.getByLabel('Horário de fim').fill('08:00'); await page.getByLabel('Capacidade', { exact: true }).fill('1'); await page.getByLabel('Escolha de bicicleta', { exact: true }).selectOption('required'); await page.getByLabel('TEST-B04', { exact: true }).check(); await page.getByLabel('Estado da aula').selectOption('published'); await page.getByRole('button', { name: 'Salvar aula', exact: true }).click(); await expect(page).toHaveURL(/\/admin\/aulas\/[0-9a-f-]+$/); await expect(page.getByRole('heading', { name: 'TEST · Aula criada no browser' })).toBeVisible();
  const createdId = page.url().split('/').at(-1)!;
  await page.getByRole('button', { name: 'Reservar para aluno' }).click(); await page.getByLabel('Aluno ativo', { exact: true }).selectOption(state.studentId); await page.getByLabel('Bicicleta disponível', { exact: true }).selectOption({ label: 'TEST-B04' }); await page.getByRole('button', { name: 'Confirmar reserva para aluno' }).click(); await expect(page.getByRole('status').filter({ hasText: 'Reserva confirmada' })).toBeVisible();
  await page.goto('/admin/presencas'); await page.getByLabel('Selecione uma aula').selectOption(createdId); await page.getByRole('button', { name: 'Veio', exact: true }).click(); await expect(page.getByRole('status').filter({ hasText: 'Presença registrada: veio' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Veio', exact: true })).toHaveAttribute('aria-pressed', 'true'); await page.getByRole('button', { name: 'Faltou', exact: true }).click(); await expect(page.getByRole('status').filter({ hasText: 'Presença registrada: faltou' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Faltou', exact: true })).toHaveAttribute('aria-pressed', 'true'); await page.getByRole('button', { name: 'Faltou', exact: true }).click(); await expect(page.getByRole('status').filter({ hasText: 'Marcação removida' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Faltou', exact: true })).toHaveAttribute('aria-pressed', 'false');
  for (const size of [{ width: 320, height: 800 }, { width: 360, height: 800 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    for (const [path, name] of [['/admin', 'overview'], ['/admin/agenda', 'schedule'], [`/admin/aulas/${createdId}`, 'detail'], ['/admin/alunos', 'students'], ['/admin/instrutores', 'instructors'], ['/admin/bicicletas', 'bikes'], ['/admin/reservas', 'reservations'], ['/admin/presencas', 'attendance'], ['/admin/configuracoes', 'settings']]) {
      await page.goto(path); await expect(page.locator('h1')).toBeVisible(); await expect(page.locator('.loading')).toHaveCount(0); if (name === 'schedule') { await page.getByLabel('Data de referência').fill(state.startsAt.slice(0, 10)); await page.getByRole('button', { name: 'Dia', exact: true }).click(); await expect(page.getByRole('heading', { name: 'TEST · Aula de integração UI' })).toBeVisible(); } await noOverflow(page); await page.screenshot({ path: info.outputPath(`admin-${name}-${size.width}.png`), fullPage: true });
    }
    if (size.width === 360) { await page.emulateMedia({ reducedMotion: 'no-preference' }); await page.getByRole('button', { name: 'Abrir navegação administrativa' }).click(); await expect(page.getByRole('dialog')).toBeVisible(); expect(await page.getByRole('dialog').evaluate(element => getComputedStyle(element).animationDuration)).toBe('0.26s'); await page.emulateMedia({ reducedMotion: 'reduce' }); expect(await page.getByRole('dialog').evaluate(element => getComputedStyle(element).animationName)).toBe('none'); await page.screenshot({ path: info.outputPath('admin-drawer-360.png'), fullPage: true }); await page.getByRole('dialog').getByRole('link', { name: 'Alunos', exact: true }).click(); await expect(page).toHaveURL(/\/admin\/alunos$/); await expect(page.getByRole('dialog')).toHaveCount(0); }
  }
  await page.goto(`/admin/aulas/${createdId}`); await page.getByRole('button', { name: 'Cancelar aula', exact: true }).click(); await page.getByRole('button', { name: 'Cancelar aula e reservas', exact: true }).click(); await expect(page.getByRole('status').filter({ hasText: 'mesma operação' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Editar aula', exact: true })).toBeDisabled();
  await page.goto('/admin/configuracoes'); const decision = page.locator('#policy-adminOnBehalf'); await decision.selectOption('restricted'); await page.getByRole('button', { name: 'Revisar e salvar políticas' }).click(); await page.getByRole('button', { name: 'Aplicar políticas' }).click(); await expect(page.getByRole('status').filter({ hasText: 'Políticas salvas' })).toBeVisible();
  expect(errors).toEqual([]);
});
test('admin: weekly creation UI sends a bound idempotent request and keeps editing individual (mock series response)', async ({ page, request }) => {
  const state: TestState = await (await request.get('http://127.0.0.1:3211/__test/state')).json();
  await login(page, 'admin');
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/admin/aulas/nova');
  const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible();
  const first = new Date(state.startsAt); first.setUTCDate(first.getUTCDate() + 2);
  const last = new Date(first); last.setUTCDate(last.getUTCDate() + 14);
  await dialog.getByLabel('Título').fill('TEST · Série semanal');
  await dialog.getByLabel('Instrutor').selectOption(state.instructorId);
  await dialog.getByLabel('Data da aula').fill(first.toISOString().slice(0, 10));
  await dialog.getByLabel('Horário de início').fill('07:00');
  await dialog.getByLabel('Horário de fim').fill('08:00');
  await dialog.getByRole('checkbox', { name: 'Repetir toda semana' }).check();
  await dialog.getByLabel('Repetir até').fill(last.toISOString().slice(0, 10));
  await expect(dialog.getByRole('status').filter({ hasText: '3 aulas' })).toBeVisible();
  await dialog.getByLabel('Capacidade').fill('1');
  await dialog.getByLabel('Escolha de bicicleta').selectOption('none');
  const tooFar = new Date(first); tooFar.setUTCDate(tooFar.getUTCDate() + 364);
  await dialog.getByLabel('Repetir até').fill(tooFar.toISOString().slice(0, 10));
  await dialog.getByRole('button', { name: 'Salvar aulas semanais' }).click();
  await expect(dialog.getByLabel('Repetir até')).toBeFocused();
  await expect(dialog.getByText('no máximo 52 aulas semanais')).toBeVisible();
  await dialog.getByLabel('Repetir até').fill(last.toISOString().slice(0, 10));
  await page.route('**/api/v1/admin/session-series', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { id: state.sessionId, occurrenceCount: 3, firstStartsAt: first.toISOString(), lastStartsAt: last.toISOString() } }) }));
  const responsePromise = page.waitForResponse(response => response.url().endsWith('/api/v1/admin/session-series') && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Salvar aulas semanais' }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  expect(response.request().headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  expect(response.request().headers()['x-expected-actor']).toMatch(/^[0-9a-f-]{36}$/);
  expect(response.request().postDataJSON()).toMatchObject({ startTime: '07:00', endTime: '08:00', timezone: 'America/Sao_Paulo', untilDate: last.toISOString().slice(0, 10) });
  const result = (await response.json()).data;
  expect(result.occurrenceCount).toBe(3);
  await expect(page).toHaveURL(new RegExp(`/admin/aulas/${result.id}$`));
  await page.getByRole('button', { name: 'Editar aula' }).click();
  await expect(page.getByRole('dialog').getByRole('checkbox', { name: 'Repetir toda semana' })).toHaveCount(0);
  await expect(page.getByRole('dialog').getByLabel('Início', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
