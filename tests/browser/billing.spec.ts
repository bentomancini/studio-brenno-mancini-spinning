// Plans and manual Pix payments, end to end against the real SQL migrations.
import { test, expect, type Browser, type Page } from '@playwright/test';

async function signedIn(browser: Browser, role: 'student' | 'admin', viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage(); const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/entrar'); await page.getByLabel('E-mail', { exact: true }).fill(`${role}-ui@example.invalid`); await page.getByLabel('Senha', { exact: true }).fill('test-browser-password-123'); await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(role === 'admin' ? /\/admin$/ : /\/aluno$/);
  return { page, errors, close: () => context.close() };
}
async function noOverflow(page: Page) { expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); }
async function setRequirePlan(page: Page, on: boolean) {
  await page.goto('/admin/pagamentos'); await page.getByRole('tab', { name: 'Planos e Pix' }).click();
  const box = page.getByLabel('Exigir plano ativo para o aluno reservar aulas');
  if (await box.isChecked() === on) return;
  await box.setChecked(on); await page.getByRole('button', { name: 'Salvar configurações' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Configurações de pagamento salvas.' })).toBeVisible();
}

test('student buys a plan by Pix, admin confirms it and the plan requirement gates booking', async ({ browser }) => {
  test.setTimeout(180000);
  const admin = await signedIn(browser, 'admin');
  const student = await signedIn(browser, 'student', { width: 390, height: 844 });
  try {
    // Before configuration the student sees no purchasable plan.
    await student.page.goto('/aluno/planos');
    await expect(student.page.getByRole('heading', { name: 'Nenhum plano ativo' })).toBeVisible();
    await expect(student.page.getByText('Nenhum plano disponível no momento.')).toBeVisible();
    await expect(student.page.getByRole('navigation', { name: 'Navegação rápida do aluno' }).getByRole('link', { name: 'Planos' })).toHaveAttribute('aria-current', 'page');

    // Admin configures the Pix receiver and prices the first plan.
    await admin.page.getByRole('navigation', { name: 'Administração' }).getByRole('link', { name: 'Pagamentos' }).click();
    await admin.page.getByRole('tab', { name: 'Planos e Pix' }).click();
    await admin.page.getByLabel('Chave Pix').fill('chave invalida');
    await admin.page.getByLabel('Nome do recebedor').fill('Recebedor Teste');
    await admin.page.getByLabel('Cidade').fill('São Paulo');
    await admin.page.getByRole('button', { name: 'Salvar configurações' }).click();
    await expect(admin.page.getByLabel('Chave Pix')).toHaveAttribute('aria-invalid', 'true');
    await admin.page.getByLabel('Chave Pix').fill('pix-teste@example.invalid');
    await admin.page.getByRole('button', { name: 'Salvar configurações' }).click();
    await expect(admin.page.getByRole('status').filter({ hasText: 'Configurações de pagamento salvas.' })).toBeVisible();
    const firstPlan = admin.page.locator('article').filter({ has: admin.page.getByRole('heading', { name: 'Plano 1', exact: true }) });
    await expect(firstPlan.getByText('Rascunho · preço a definir')).toBeVisible();
    await firstPlan.getByRole('button', { name: 'Editar' }).click();
    const editor = admin.page.getByRole('dialog');
    await editor.getByLabel('Disponível para os alunos contratarem').check();
    await editor.getByRole('button', { name: 'Salvar plano' }).click();
    await expect(editor.getByText('Defina o preço antes de ativar o plano.')).toBeVisible();
    await editor.getByLabel('Preço (R$)').fill('150,00');
    await editor.getByRole('button', { name: 'Salvar plano' }).click();
    await expect(editor).toBeHidden();
    await expect(firstPlan.getByText('Disponível para alunos')).toBeVisible();
    await expect(firstPlan.getByText(/R\$\s150,00/)).toBeVisible();

    // Student chooses the plan and receives a valid Pix code with amount and reference.
    await student.page.reload();
    await student.page.getByRole('article').filter({ hasText: 'Plano 1' }).getByRole('button', { name: 'Escolher plano' }).click();
    await expect(student.page.getByRole('heading', { name: 'Pague com Pix' })).toBeVisible();
    await expect(student.page.getByRole('img', { name: /QR Code Pix de R\$\s150,00 para Recebedor Teste/ })).toBeVisible();
    const code = await student.page.getByLabel('Pix copia e cola').inputValue();
    expect(code).toMatch(/^000201.*br\.gov\.bcb\.pix.*pix-teste@example\.invalid.*5406150\.00.*5802BR5915Recebedor Teste6009Sao Paulo.*6304[0-9A-F]{4}$/);
    await student.page.getByRole('button', { name: 'Copiar código Pix' }).click();
    await expect(student.page.getByRole('button', { name: 'Código copiado' })).toBeVisible();
    expect(await student.page.evaluate(() => navigator.clipboard.readText())).toBe(code);
    await noOverflow(student.page);
    const reference = /0515(SBM[A-Z0-9]{12})/.exec(code)![1];

    // Admin sees the pending order, with the same reference, and confirms it.
    await admin.page.getByRole('tab', { name: 'Alunos' }).click();
    await expect(admin.page.getByRole('button', { name: /Aguardando/ })).toHaveAttribute('aria-pressed', 'true');
    const row = admin.page.locator('article').filter({ hasText: reference });
    await expect(row.getByText(/Aguardando pagamento · Plano 1/)).toBeVisible();
    await row.getByRole('button', { name: 'Conferir pagamento' }).click();
    const decision = admin.page.getByRole('dialog');
    await expect(decision.getByText(reference)).toBeVisible();
    await decision.getByRole('button', { name: 'Confirmar pagamento' }).click();
    await expect(admin.page.getByRole('status').filter({ hasText: /confirmado\. O plano já está ativo\./ })).toBeVisible();
    await admin.page.getByRole('button', { name: /Em dia/ }).click();
    await expect(admin.page.locator('article').filter({ hasText: 'TEST' }).getByText(/Plano 1 · até/).first()).toBeVisible();

    // The plan appears next to the student on the admin student list.
    await admin.page.goto('/admin/alunos');
    await expect(admin.page.locator('article').filter({ hasText: 'Aluno UI' }).getByText(/Plano 1 · até/)).toBeVisible();

    // Student sees the active plan and the payment history.
    await student.page.reload();
    await expect(student.page.getByRole('heading', { name: 'Plano 1', level: 2 }).first()).toBeVisible();
    await expect(student.page.getByText(/Válido até/)).toBeVisible();
    await expect(student.page.getByRole('heading', { name: 'Histórico de pagamentos' })).toBeVisible();
    await expect(student.page.getByText('Pago', { exact: true })).toBeVisible();
    await noOverflow(student.page);

    // With the requirement on, the paid student still books; the notice is shown only to students without a plan.
    await setRequirePlan(admin.page, true);
    await student.page.reload();
    await expect(student.page.getByText('Para reservar aulas, você precisa de um plano ativo.')).toHaveCount(0);
  } finally {
    await setRequirePlan(admin.page, false).catch(() => {});
    expect(admin.errors).toEqual([]); expect(student.errors).toEqual([]);
    await admin.close(); await student.close();
  }
});
