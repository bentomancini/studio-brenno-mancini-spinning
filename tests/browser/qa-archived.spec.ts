// QA (main 8bb2f83): archiving a student with a linked account blocks the
// account immediately (open sessions included) without silently cancelling its
// reservations; restoring requires a new login. Runs in its own harness because
// it invalidates the student's session. Isolated harness (NOT GoTrue/SMTP).
import { test, expect } from '@playwright/test';
import { DESKTOP, MOBILE, PASSWORD, createSession, daysFromNow, forgetLogins, harnessState, json, reserveApi, signedIn, watchConsole } from './qa-helpers';

test('arquivar aluno bloqueia a sessão aberta e o login; desarquivar libera com novo login; reservas ficam', async ({ browser }) => {
  test.setTimeout(90000);
  const state = await harnessState();
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    await admin.page.goto('/admin'); await student.page.goto('/aluno');
    const session = await createSession(admin.page, state, { title: 'TEST · QA arquivado', startsAt: daysFromNow(6, 21), capacity: 2, bikeIds: [state.bikeIds[2], state.bikeIds[1]] });
    await json(await reserveApi(student.page, session.id));
    const page = admin.page; await page.goto('/admin/alunos');
    const row = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'TEST · Aluno UI', exact: true }) });
    await row.getByRole('button', { name: 'Arquivar', exact: true }).click();
    await page.getByRole('button', { name: 'Confirmar arquivamento' }).click();
    await expect(row).toContainText('Arquivado');
    // The open student tab loses access at the next request.
    const me = await student.page.request.get('/api/v1/me');
    expect([401, 403]).toContain(me.status());
    await student.page.goto('/aluno/reservas');
    await expect(student.page.getByText(/O acesso desta conta está desativado|Sua conta não tem permissão|Entre para encontrar/).first()).toBeVisible();
    await expect(student.page.getByRole('article').filter({ hasText: session.title })).toHaveCount(0);
    // Reservations are kept (no silent cancellation).
    const list = (await json(await page.request.get(`/api/v1/admin/reservations?sessionId=${session.id}`))).data;
    expect((list.items ?? list).filter((item: { status: string }) => item.status === 'confirmed')).toHaveLength(1);
    // Login is refused with a clear message.
    const fresh = await browser.newContext({ viewport: MOBILE, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' }); const login = await fresh.newPage(); const issues = watchConsole(login);
    try {
      await login.goto('/entrar');
      await login.getByLabel('E-mail', { exact: true }).fill('student-ui@example.invalid'); await login.getByLabel('Senha', { exact: true }).fill(PASSWORD);
      await login.getByRole('button', { name: 'Entrar', exact: true }).click();
      await expect(login.getByRole('alert').filter({ hasText: 'O acesso desta conta está desativado. Procure a administração do Studio.' })).toBeVisible();
      // Restore, then a new login works.
      await row.getByRole('button', { name: 'Desarquivar', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Desarquivar', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Um novo login é necessário' })).toBeVisible();
      await login.getByRole('button', { name: 'Entrar', exact: true }).click();
      await expect(login).toHaveURL(/\/aluno$/);
      await login.goto('/aluno/reservas');
      await expect(login.getByRole('article').filter({ hasText: session.title })).toBeVisible();
      expect(issues).toEqual([]);
    } finally { await fresh.close(); }
  } finally { await forgetLogins(); expect(admin.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('admin: "Sair" no menu encerra a sessão e /admin volta a pedir login', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const page = admin.page;
  try {
    await page.goto('/admin');
    await page.getByRole('complementary').getByRole('button', { name: 'Sair', exact: true }).click();
    const confirm = page.getByRole('dialog');
    await expect(confirm.or(page.getByRole('heading', { name: 'Bom ter você por aqui.' }))).toBeVisible();
    if (await confirm.isVisible()) await confirm.getByRole('button', { name: /^Sair( da conta)?$/ }).click();
    await expect(page).toHaveURL(/\/entrar/);
    await page.goto('/admin/alunos'); await expect(page).toHaveURL(/\/entrar\?returnTo=%2Fadmin%2Falunos$/);
    expect((await page.request.get('/api/v1/admin/students')).status()).toBe(401);
  } finally { await forgetLogins(); expect(admin.issues).toEqual([]); await admin.close(); }
});
