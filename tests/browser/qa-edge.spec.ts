// QA (main 8bb2f83): edge cases — bike taken by someone else, full class,
// expired session, double clicks, class form validation, admin reservations
// list and on-behalf cancellation. Isolated harness (NOT GoTrue/SMTP).
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, OPEN_POLICIES, SAFARI, actorHeaders, createSession, daysFromNow, harnessState, json, localISODate, openDateTools, reserveApi, setBilling, setPolicies, signedIn, type HarnessState } from './qa-helpers';

let state: HarnessState;
test.beforeAll(async () => { state = await harnessState(); });
async function adminStudentId(admin: Page) { return (await json(await admin.request.get('/api/v1/admin/students?q=Admin'))).data.items[0].id as string; }

test('bike escolhida é reservada por outra pessoa antes de confirmar: mensagem e lista atualizada', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    await admin.page.goto('/admin');
    const session = await createSession(admin.page, state, { title: 'TEST · QA bike disputada', startsAt: daysFromNow(3, 20), capacity: 2, bikeMode: 'required', bikeIds: [state.bikeIds[0], state.bikeIds[1]] });
    const page = student.page; await page.goto(`/aluno/aulas/${session.id}`);
    await page.getByRole('radio', { name: /TEST-B01/ }).check();
    await json(await admin.page.request.post('/api/v1/admin/reservations', { headers: await actorHeaders(admin.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { sessionId: session.id, studentId: await adminStudentId(admin.page), bikeId: state.bikeIds[0] } }));
    await page.getByRole('button', { name: 'Confirmar reserva', exact: true }).click();
    await expect(page.getByText('Esta bike acabou de ser reservada por outra pessoa. Escolha outra.')).toBeVisible();
    await expect(page.getByRole('radio', { name: /TEST-B01/ })).toBeDisabled();
    await expect(page.getByRole('radio', { name: /TEST-B01/ })).toHaveAccessibleName(/Ocupada/);
    await page.getByRole('radio', { name: /TEST-B02/ }).check();
    await page.getByRole('button', { name: 'Confirmar reserva', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('aula lotada: card e detalhe explicam e o botão fica desativado', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    await admin.page.goto('/admin');
    const session = await createSession(admin.page, state, { title: 'TEST · QA lotada', startsAt: daysFromNow(2, 21), capacity: 1, bikeIds: [state.bikeIds[2]] });
    await json(await admin.page.request.post('/api/v1/admin/reservations', { headers: await actorHeaders(admin.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { sessionId: session.id, studentId: await adminStudentId(admin.page) } }));
    const page = student.page; await page.goto('/aluno/agenda');
    await expect(page.getByRole('heading', { name: 'TEST · Aula de integração UI' })).toBeVisible();
    await openDateTools(page); await page.getByLabel('Escolha a data').fill(localISODate(new Date(session.startsAt)));
    await page.getByRole('button', { name: 'Dia', exact: true }).click();
    const card = page.getByRole('article').filter({ hasText: session.title });
    await expect(card).toContainText('0'); await expect(card).toContainText(/lotada/i); //á lotada.');
    await card.getByRole('link', { name: /^(Reservar|Ver aula)$/ }).click();
    await expect(page.getByRole('button', { name: /Entrar na lista de espera/ })).toBeVisible(); // v2: aula lotada oferece lista de espera
    await expect(page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toHaveCount(0);
    expect((await json(await reserveApi(page, session.id), 409)).error.code).toBe('SESSION_FULL');
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('sessão expirada no meio do uso leva a /entrar?returnTo da página atual', async ({ browser }) => {
  const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
  try {
    await page.goto('/aluno/reservas');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Minhas aulas');
    await student.context.clearCookies();
    // O app pode detectar a sessão expirada e ir ao login antes do clique: ambos são corretos.
    // No celular o menu do topo fica escondido: usa a barra inferior.
    const perfil = page.getByRole('navigation', { name: /^(Área do aluno|Navegação rápida do aluno)$/ }).getByRole('link', { name: 'Perfil' }).filter({ visible: true }).first();
    if (await perfil.isVisible()) await perfil.click({ timeout: 5000 }).catch(() => undefined);
    await expect(page).toHaveURL(/\/entrar\?returnTo=%2Faluno%2F(perfil|reservas)$/); // volta para a pagina atual ou a pedida
  } finally { await student.close(); }
});

test('duplo clique em "Escolher plano" gera um único pedido Pix', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    await admin.page.goto('/admin'); await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra' });
    const page = student.page; await page.goto('/aluno/planos');
    const posts: string[] = []; page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/me/billing/checkout')) posts.push(request.url()); });
    await page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Pacote de 10 aulas', exact: true }) }).getByRole('button', { name: 'Escolher plano' }).dblclick();
    await expect(page.getByRole('heading', { name: 'Pague com Pix' })).toBeVisible();
    const pending = (await json(await admin.page.request.get('/api/v1/admin/payments?status=pending'))).data;
    expect(posts.length).toBe(1);
    expect((pending.items ?? pending).length).toBe(1);
    await page.getByRole('button', { name: 'Cancelar pedido' }).click(); await page.getByRole('button', { name: 'Sim, cancelar pedido' }).click();
    await expect(page.getByRole('heading', { name: 'Nenhum plano ativo' })).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('criar aula: validações (fim antes do início, inventário insuficiente, bike em outra aula no mesmo horário)', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', MOBILE); const page = admin.page;
  try {
    await page.goto('/admin/aulas/nova'); const dialog = page.getByRole('dialog', { name: 'Criar aula' });
    const date = localISODate(new Date(state.startsAt));
    await dialog.getByLabel('Nome da aula', { exact: true }).fill('TEST · QA validação');
    await dialog.getByLabel('Professor', { exact: true }).selectOption(state.instructorId);
    await dialog.getByLabel('Data da aula').fill(date);
    await dialog.getByLabel('Horário de início').fill('15:00'); await dialog.getByLabel('Horário de fim').fill('14:00');
    await dialog.getByLabel('Quantas vagas?', { exact: true }).fill('3');
    await dialog.getByLabel('O aluno escolhe a bike?', { exact: true }).selectOption('required');
    await dialog.getByText(/^Bikes desta aula: \d+/).click(); await dialog.getByRole('checkbox', { name: 'TEST-B01' }).check();
    await dialog.getByLabel('Os alunos já podem ver e reservar?').selectOption('published');
    await dialog.getByRole('button', { name: 'Salvar aula', exact: true }).click();
    await expect(dialog.getByText('A aula precisa terminar depois de começar.')).toBeVisible();
    await dialog.getByLabel('Horário de fim').fill('15:45');
    await dialog.getByRole('button', { name: 'Salvar aula', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText(/Faltam bikes|Estas bikes já estão em outra aula/);
    await dialog.getByLabel('Quantas vagas?', { exact: true }).fill('1');
    await dialog.getByRole('button', { name: 'Salvar aula', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('Estas bikes já estão em outra aula nesse horário.');
    await expect(page).toHaveURL(/\/admin\/aulas\/nova$/);
  } finally { expect(admin.issues).toEqual([]); await admin.close(); }
});

test('admin: lista de reservas com filtros, cancelar em nome do aluno e política que nega ações em nome do aluno', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    const page = admin.page; await page.goto('/admin'); await student.page.goto('/aluno');
    const session = await createSession(page, state, { title: 'TEST · QA filtros', startsAt: daysFromNow(5, 21), capacity: 2, bikeIds: [state.bikeIds[2], state.bikeIds[1]] });
    await json(await reserveApi(student.page, session.id));
    await page.goto('/admin/reservas');
    await page.getByLabel('Aluno', { exact: true }).selectOption({ label: 'TEST · Aluno UI' });
    const classFilter = page.getByLabel('Aula (2 semanas antes e depois)');
    await expect(classFilter.locator('option', { hasText: 'TEST · QA filtros' })).toHaveCount(1);
    await classFilter.selectOption((await classFilter.locator('option', { hasText: 'TEST · QA filtros' }).getAttribute('value'))!);
    await page.getByLabel('Situação').selectOption({ label: 'Ativas' });
    const row = page.getByRole('article').filter({ hasText: 'TEST · QA filtros' });
    await expect(row).toHaveCount(1);
    await row.getByRole('button', { name: 'Cancelar reserva' }).click();
    await expect(page.getByRole('dialog')).toContainText('TEST · Aluno UI');
    await page.getByRole('button', { name: 'Sim, cancelar reserva' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Reserva cancelada' })).toBeVisible();
    // Deny on-behalf actions → reserving for a student explains why.
    await setPolicies(page, { adminOnBehalf: { mode: 'restricted', allowed: false } });
    await page.goto(`/admin/aulas/${session.id}`);
    await page.getByRole('region', { name: /Alunos/ }).getByRole('button', { name: 'Reservar para aluno' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Qual aluno?', { exact: true }).selectOption(state.studentId);
    await dialog.getByRole('button', { name: 'Confirmar reserva para aluno' }).click();
    await expect(page.getByText('As políticas do Studio não deixam reservar ou cancelar pelo aluno.').first()).toBeVisible();
  } finally { await setPolicies(admin.page, OPEN_POLICIES).catch(() => {}); expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('teclado: reservar uma aula só com teclado (Espaço na bike, Tab, Enter)', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', DESKTOP);
  try {
    await admin.page.goto('/admin');
    const session = await createSession(admin.page, state, { title: 'TEST · QA teclado', startsAt: daysFromNow(7, 20), capacity: 2, bikeMode: 'required', bikeIds: [state.bikeIds[0], state.bikeIds[1]] });
    const page = student.page; await page.goto(`/aluno/aulas/${session.id}`);
    await page.getByRole('radio', { name: /TEST-B02/ }).focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('radio', { name: /TEST-B02/ })).toBeChecked();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('teclado: "Pular para o conteúdo" é o primeiro foco e leva ao conteúdo principal', async ({ browser }) => {
  test.skip(SAFARI, 'Safari only tabs through links when the person turns that on.');
  const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
  try {
    for (const path of ['/', '/aluno/agenda']) {
      await page.goto(path); await page.waitForLoadState('networkidle');
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: 'Pular para o conteúdo' })).toBeFocused();
      await page.keyboard.press('Enter');
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('conteudo');
    }
  } finally { expect(student.issues).toEqual([]); await student.close(); }
});
