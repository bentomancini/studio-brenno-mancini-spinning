// A slow phone: the page is on the screen before it answers. What was typed must stay, and
// the button only looks ready when a tap on it works.
import { test, expect } from '@playwright/test';
import { MOBILE, PASSWORD, signedIn } from './qa-helpers';

test('entrar e criar conta com internet lenta: o que foi digitado cedo não se perde', async ({ browser }) => {
  test.setTimeout(90000); const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' }); const page = await context.newPage();
  let release = () => {}; let held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/_next/static/**/*.js', async route => { await held; await route.continue().catch(() => {}); });
  await page.goto('/cadastro', { waitUntil: 'commit' }); const create = page.getByRole('button', { name: 'Criar conta', exact: true }); await expect(create).toBeDisabled();
  await page.getByLabel('Nome completo').fill('Pessoa Apressada'); await page.getByLabel('E-mail', { exact: true }).fill('apressada@example.invalid'); await page.getByLabel('Senha', { exact: true }).fill('senha-de-teste-123'); await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  release(); await expect(create).toBeEnabled();
  await expect(page.getByLabel('Nome completo')).toHaveValue('Pessoa Apressada'); await expect(page.getByLabel('E-mail', { exact: true })).toHaveValue('apressada@example.invalid'); await expect(page.getByRole('checkbox', { name: /Li e aceito/ })).toBeChecked();
  await create.click(); await expect(page.getByRole('heading', { name: 'Confira seu e-mail' })).toBeVisible();

  held = new Promise<void>(resolve => { release = resolve; });
  await page.goto('/entrar', { waitUntil: 'commit' }); const enter = page.getByRole('button', { name: 'Entrar', exact: true }); await expect(enter).toBeDisabled();
  await page.getByLabel('E-mail', { exact: true }).fill('student-ui@example.invalid'); await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
  release(); await enter.click(); await expect(page).toHaveURL(/\/aluno$/);
  await context.close();
});

test('admin com internet lenta: o nome digitado cedo na busca de alunos não se perde', async ({ browser }) => {
  const { page, issues, close } = await signedIn(browser, 'admin', MOBILE); let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/_next/static/**/*.js', async route => { await held; await route.continue().catch(() => {}); });
  await page.goto('/admin/alunos', { waitUntil: 'commit' }); const search = page.getByLabel('Buscar aluno pelo nome'); await search.fill('Aluno UI');
  release(); await expect(page.getByRole('heading', { name: 'TEST · Aluno UI' })).toBeVisible(); await expect(page.getByRole('heading', { name: 'TEST · Admin UI' })).toHaveCount(0); await expect(search).toHaveValue('Aluno UI');
  expect(issues).toEqual([]); await close();
});
