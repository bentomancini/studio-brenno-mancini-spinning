// Payments from beginning to end: the real server talks to a local stand-in of Asaas and
// receives its payment notices, exactly like in production. No money, no outside address.
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, setBilling, signedIn } from './qa-helpers';
import { APP, asaasEvent, control, mailsTo, mailTo, newStudent, providers } from './full-helpers';

test.use({ actionTimeout: 15000 });
const choose = async (page: Page, plan: string) => {
  const change = page.getByRole('button', { name: 'Quero trocar de plano' }); if (await change.isVisible()) await change.click();
  await page.getByRole('article').filter({ has: page.getByRole('heading', { name: plan, exact: true }) }).getByRole('button').click();
};
const current = (page: Page) => page.getByRole('region', { name: 'Seu plano atual' });

test('Pix automático: só o valor certo, pago de verdade, libera o plano; sem o admin tocar em nada', async ({ browser }) => {
  test.setTimeout(120000);
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await newStudent(browser, 'Davi Pix', MOBILE); const { page } = student;
  try {
    await student.context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await admin.page.goto('/admin'); await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra' });
    await admin.page.goto('/admin/pagamentos'); await admin.page.getByRole('tab', { name: 'Planos e Pix' }).click(); await expect(admin.page.getByText('Pix automático ligado.')).toBeVisible();

    await page.goto('/aluno/planos'); await choose(page, 'Pacote 5 aulas');
    const panel = page.getByRole('region', { name: 'Pague com Pix' }); await expect(panel.getByText('liberado sozinho')).toBeVisible();
    await panel.getByRole('button', { name: 'Copiar código Pix' }).click();
    const code = (await providers()).asaas.pix.at(-1)!; expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(code.id);
    const pay = { billingType: 'PIX', pixQrCodeId: code.id, externalReference: code.reference };

    // A stranger pretending to be Asaas, and a changed (smaller) value, free nothing.
    expect((await asaasEvent({ ...pay, value: code.value }, 'PAYMENT_RECEIVED', { token: 'x'.repeat(48) })).status).toBe(401);
    expect((await asaasEvent({ ...pay, value: 0.01 })).status).toBe(200);
    await page.waitForTimeout(6000); await expect(current(page)).toContainText('Falta pagar');

    // The right value: the open screen finds out by itself.
    expect((await asaasEvent({ ...pay, value: code.value }, 'PAYMENT_RECEIVED', { id: 'evt_repeated' })).status).toBe(200);
    await expect(page.getByText('Pagamento confirmado!')).toBeVisible({ timeout: 15000 }); await expect(current(page)).toContainText('Plano ativo'); await expect(current(page)).toContainText('5');
    expect((await mailTo(student.email, 'payment_confirmed')).subject).toContain('Pacote 5 aulas');
    expect((await providers()).asaas.pix.find(item => item.id === code.id)!.active).toBe(false);

    // Asaas repeats notices: no second plan, no second e-mail.
    expect((await asaasEvent({ ...pay, value: code.value }, 'PAYMENT_RECEIVED', { id: 'evt_repeated' })).status).toBe(200);
    await page.reload(); await expect(current(page)).toContainText('Plano ativo'); await expect(page.getByRole('heading', { name: 'Histórico de pagamentos' })).toBeVisible();
    await expect(page.locator('main').getByText('Pago', { exact: true })).toHaveCount(1); expect(await mailsTo(student.email, 'payment_confirmed')).toHaveLength(1);

    await admin.page.getByRole('tab', { name: 'Pedidos' }).click(); const row = admin.page.getByRole('article').filter({ hasText: 'Davi Pix' });
    await expect(row).toContainText('Pago'); await expect(row.getByRole('button', { name: 'Conferir pagamento' })).toHaveCount(0);
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('boleto e cartão: página do Asaas, volta ao app e plano liberado pelo aviso', async ({ browser }) => {
  test.setTimeout(120000);
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await newStudent(browser, 'Elisa Cartao', MOBILE); const { page } = student;
  try {
    await admin.page.goto('/admin/pagamentos'); await admin.page.getByRole('tab', { name: 'Planos e Pix' }).click();
    await admin.page.getByLabel('Parcelamento máximo no cartão').selectOption('3'); await admin.page.getByRole('button', { name: 'Salvar parcelamento' }).click(); await expect(admin.page.getByText('Cartão em até 3x salvo.')).toBeVisible();

    // The Asaas page itself is theirs: here a stand-in with the way back to the app.
    await page.route('https://sandbox.asaas.com/**', route => route.fulfill({ contentType: 'text/html', body: `<h1>Asaas de teste</h1><a href="${APP}/aluno/planos?pagamento=asaas">Voltar</a>` }));
    await page.goto('/aluno/planos'); await choose(page, 'Pacote 5 aulas');
    await page.getByRole('button', { name: 'Pagar com boleto' }).click(); await expect(page.getByRole('heading', { name: 'Asaas de teste' })).toBeVisible(); await page.getByRole('link', { name: 'Voltar' }).click();
    await expect(page.getByText('Pagamento enviado ao Asaas.')).toBeVisible();
    await page.getByRole('button', { name: 'Pagar com cartão (até 3x)' }).click(); await expect(page.getByRole('heading', { name: 'Asaas de teste' })).toBeVisible();

    const mine = (await providers()).asaas.links.slice(-2); expect(mine.map(link => [link.billingType, link.installments])).toEqual([['BOLETO', 1], ['CREDIT_CARD', 3]]); expect(mine[0].reference).toBe(mine[1].reference);
    const card = mine[1]; const part = { billingType: 'CREDIT_CARD', paymentLink: card.id, installment: 'ins_test', value: Math.round(card.value / 3 * 100) / 100 };
    expect((await asaasEvent({ ...part, id: 'pay_part_1' }, 'PAYMENT_CONFIRMED')).status).toBe(200); expect((await asaasEvent({ ...part, id: 'pay_part_2' }, 'PAYMENT_CONFIRMED')).status).toBe(200);
    await page.goto('/aluno/planos'); await expect(current(page)).toContainText('Plano ativo'); await expect(page.locator('main').getByText('Pago', { exact: true })).toHaveCount(1);
    // Paid with the card: the boleto and the Pix of the same order can no longer be paid.
    const after = (await providers()).asaas; expect([...after.links, ...after.pix].filter(item => item.reference === card.reference && item.active)).toEqual([]);

    // Now a boleto from the beginning.
    await choose(page, 'Pacote 10 aulas'); await page.getByRole('button', { name: 'Pagar com boleto' }).click(); await expect(page.getByRole('heading', { name: 'Asaas de teste' })).toBeVisible();
    const boleto = (await providers()).asaas.links.at(-1)!; expect((await asaasEvent({ billingType: 'BOLETO', paymentLink: boleto.id, value: boleto.value })).status).toBe(200);
    await page.goto('/aluno/planos'); await expect(current(page)).toContainText('15'); expect(await mailsTo(student.email, 'payment_confirmed')).toHaveLength(2);
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('Asaas fora do ar: Pix manual assume e o professor confirma', async ({ browser }) => {
  test.setTimeout(90000);
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await newStudent(browser, 'Fabio Manual', MOBILE); const { page } = student;
  try {
    await admin.page.goto('/admin'); await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra' });
    await control('asaas-down', 1); await page.goto('/aluno/planos'); await choose(page, 'Pacote 5 aulas');
    await expect(page.getByText('O Studio confere o Pix e libera seu plano.')).toBeVisible(); await expect(page.getByRole('link', { name: 'Enviar comprovante pelo WhatsApp' })).toBeVisible();
    await admin.page.goto('/admin/pagamentos'); await admin.page.getByRole('article').filter({ hasText: 'Fabio Manual' }).getByRole('button', { name: 'Conferir pagamento' }).click();
    await admin.page.getByRole('button', { name: 'Confirmar pagamento' }).click(); await expect(admin.page.getByText('Pagamento de Fabio Manual confirmado.')).toBeVisible();
    await page.reload(); await expect(current(page)).toContainText('Plano ativo');
    await admin.page.getByRole('tab', { name: 'Planos e Pix' }).click(); await expect(admin.page.getByText('O Asaas não respondeu')).toBeVisible();
  } finally { await control('asaas-down', 0); expect(admin.issues).toEqual([]); expect(student.issues.filter(issue => !/status of 50[23]/.test(issue))).toEqual([]); await admin.close(); await student.close(); }
});
