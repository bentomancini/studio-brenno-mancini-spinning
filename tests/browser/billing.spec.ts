// Plans and manual Pix payments, end to end against the real SQL migrations.
import { test, expect, type Browser, type Page } from '@playwright/test';
import { clipboard, realError } from './qa-helpers';

async function signedIn(browser: Browser, role: 'student' | 'admin', viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce' }); await clipboard(context);
  const page = await context.newPage(); const errors: string[] = [];
  page.on('pageerror', error => { if (realError(error.message)) errors.push(error.message); });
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
const money = (value: string) => new RegExp(`R\\$\\s${value}`);

test('student buys a class pack on launch price by Pix, admin confirms it and the credits appear', async ({ browser }) => {
  test.setTimeout(180000);
  const admin = await signedIn(browser, 'admin');
  const student = await signedIn(browser, 'student', { width: 390, height: 844 });
  try {
    // Without a plan, the student home shows a self-explanatory call to choose one.
    const callout = student.page.getByRole('link', { name: /Escolha seu plano/ });
    await expect(callout).toBeVisible();
    await expect(callout).toContainText('Ver planos');
    await noOverflow(student.page);
    await callout.click();
    await expect(student.page).toHaveURL(/\/aluno\/planos$/);

    // The plans are listed, but checkout waits for the Pix receiver.
    await student.page.goto('/aluno/planos');
    await expect(student.page.getByRole('heading', { name: 'Nenhum plano ativo' })).toBeVisible();
    await expect(student.page.getByRole('heading', { name: 'Mensal ilimitado' })).toBeVisible();
    await expect(student.page.getByText('Aulas ilimitadas por 1 mês · reserve até o dia anterior')).toBeVisible();
    await expect(student.page.getByText('20 aulas · validade de 90 dias')).toBeVisible();
    await expect(student.page.getByRole('article').filter({ hasText: 'Pacote de 10 aulas' }).getByText(money('45,00'))).toBeVisible();
    await expect(student.page.getByRole('button', { name: 'Escolher plano' }).first()).toBeDisabled();
    await expect(student.page.getByRole('navigation', { name: 'Navegação rápida do aluno' }).getByRole('link', { name: 'Planos' })).toHaveAttribute('aria-current', 'page');
    await noOverflow(student.page);

    // Admin configures the Pix receiver and a launch price for the 5-class pack.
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
    const pack = admin.page.locator('article').filter({ has: admin.page.getByRole('heading', { name: 'Pacote de 5 aulas', exact: true }) });
    await pack.getByRole('button', { name: 'Editar' }).click();
    const editor = admin.page.getByRole('dialog');
    await expect(editor.getByLabel('Quantidade de aulas')).toHaveValue('5');
    await editor.getByLabel('Preço promocional (R$)').fill('300,00');
    await editor.getByRole('button', { name: 'Salvar plano' }).click();
    await expect(editor.getByText('O preço promocional precisa ser menor que o preço oficial.')).toBeVisible();
    await editor.getByLabel('Preço promocional (R$)').fill('139,95');
    await editor.getByLabel('Promoção vale até').fill('2099-12-31');
    await editor.getByRole('button', { name: 'Salvar plano' }).click();
    await expect(editor).toBeHidden();
    await expect(pack.getByText(/lançamento até 31\/12\/2099/)).toBeVisible();

    // Student sees the launch price and pays it by Pix.
    await student.page.reload();
    const offer = student.page.getByRole('article').filter({ hasText: 'Pacote de 5 aulas' });
    await expect(offer.getByText(/Lançamento · até 31\/12\/2099/)).toBeVisible();
    await expect(offer.locator('s')).toHaveText(money('280,00'));
    await expect(offer.getByText(money('27,99'))).toBeVisible();
    await offer.getByRole('button', { name: 'Escolher plano' }).click();
    await expect(student.page.getByRole('heading', { name: 'Pague com Pix' })).toBeVisible();
    // On the phone: amount, then the big copy button, then the steps; the QR is folded.
    const copyButton = student.page.getByRole('button', { name: 'Copiar código Pix' });
    await expect(copyButton).toBeInViewport();
    await expect(student.page.getByRole('img', { name: /QR Code Pix/ })).toBeHidden();
    const showQr = student.page.getByText('Mostrar QR Code (para pagar por outro aparelho)');
    expect((await copyButton.boundingBox())!.y).toBeLessThan((await showQr.boundingBox())!.y);
    expect((await copyButton.boundingBox())!.width).toBeGreaterThan(300);
    await expect(student.page.getByText(/O código SBM[A-Z0-9]+ aparece na descrição do Pix/)).toBeVisible();
    await expect(student.page.getByRole('link', { name: 'Enviar comprovante pelo WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/5519998381528\?text=Ol%C3%A1!%20Paguei%20o%20Pix%20SBM[A-Z0-9]+%20do%20plano%20Pacote%20de%205%20aulas\.$/);
    await showQr.click();
    await expect(student.page.getByRole('img', { name: /QR Code Pix de R\$\s139,95 para Recebedor Teste/ })).toBeVisible();
    const code = await student.page.getByLabel('Pix copia e cola').inputValue();
    expect(code).toMatch(/^000201.*br\.gov\.bcb\.pix.*pix-teste@example\.invalid.*5406139\.95.*5802BR5915Recebedor Teste6009Sao Paulo.*6304[0-9A-F]{4}$/);
    await student.page.getByRole('button', { name: 'Copiar código Pix' }).click();
    await expect(student.page.getByRole('button', { name: 'Código copiado' })).toBeVisible();
    expect(await student.page.evaluate(() => navigator.clipboard.readText())).toBe(code);
    await noOverflow(student.page);
    const reference = /0515(SBM[A-Z0-9]{12})/.exec(code)![1];
    await student.page.reload();
    await expect(student.page.getByRole('heading', { name: /Falta pagar: Pacote de 5 aulas, R\$\s139,95/ })).toBeVisible();
    await student.page.goto('/aluno');
    await expect(student.page.getByRole('link', { name: /Falta pagar o seu plano/ })).toContainText('Pagar com Pix');

    // The admin home shows the pending Pix first, and the "Mais" tab counts it.
    await admin.page.goto('/admin');
    const attention = admin.page.getByRole('main').getByRole('link', { name: /1 Pix aguardando confirmação/ });
    await expect(attention).toContainText('Conferir');
    await expect(admin.page.getByRole('navigation', { name: 'Administração' }).getByRole('link', { name: /Pagamentos/ })).toContainText('1');
    await attention.click();
    await expect(admin.page).toHaveURL(/\/admin\/pagamentos$/);

    // Admin finds the pending order by its reference and confirms it.
    await admin.page.getByRole('tab', { name: 'Alunos' }).click();
    await expect(admin.page.getByRole('button', { name: /Aguardando/ })).toHaveAttribute('aria-pressed', 'true');
    const row = admin.page.locator('article').filter({ hasText: reference });
    await expect(row.getByText(/Aguardando pagamento · Pacote de 5 aulas/)).toBeVisible();
    await row.getByRole('button', { name: 'Conferir pagamento' }).click();
    const decision = admin.page.getByRole('dialog');
    await expect(decision.getByText(reference)).toBeVisible();
    await expect(decision.getByText(money('139,95')).first()).toBeVisible();
    await decision.getByRole('button', { name: 'Confirmar pagamento' }).click();
    await expect(admin.page.getByRole('status').filter({ hasText: /confirmado\. O plano já está ativo\./ })).toBeVisible();

    // The credits show next to the student in the admin list and for the student.
    await admin.page.goto('/admin/alunos');
    await expect(admin.page.locator('article').filter({ hasText: 'Aluno UI' }).getByText(/5 aulas restantes · até/)).toBeVisible();
    await student.page.goto('/aluno');
    await expect(student.page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(student.page.getByRole('link', { name: /Escolha seu plano|pedido de plano está aberto/ })).toHaveCount(0);
    await expect(student.page.getByRole('link', { name: /Pacote de 5 aulas · 5 aulas restantes · até \d{2}\/\d{2}/ })).toHaveAttribute('href', '/aluno/planos');
    await student.page.goto('/aluno/planos');
    await expect(student.page.getByText(/aulas restantes no pacote, para usar até/)).toBeVisible();
    await expect(student.page.getByRole('heading', { name: 'Histórico de pagamentos' })).toBeVisible();
    await expect(student.page.getByText('5 de 5 aulas restantes')).toBeVisible();
    await noOverflow(student.page);

    // With the requirement on, students with credits see no blocking notice.
    await setRequirePlan(admin.page, true);
    await student.page.reload();
    await expect(student.page.getByText('Para reservar aulas, você precisa de um plano ativo.')).toHaveCount(0);
  } finally {
    await setRequirePlan(admin.page, false).catch(() => {});
    expect(admin.errors).toEqual([]); expect(student.errors).toEqual([]);
    await admin.close(); await student.close();
  }
});
