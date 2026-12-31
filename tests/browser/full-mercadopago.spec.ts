// The site as it will be with Mercado Pago on: automatic Pix on Asaas, boleto and card on Mercado Pago.
// The real server talks to local stand-ins of both and receives their notices. No money, no outside address.
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, signedIn } from './qa-helpers';
import { APP, asaasEvent, mailsTo, mailTo, mercadoPagoNotice, mercadoPagoPayment, newStudent, providers, runCron } from './full-helpers';

test.use({ actionTimeout: 15000 });
const choose = async (page: Page, plan: string) => {
  const change = page.getByRole('button', { name: 'Quero trocar de plano' }); if (await change.isVisible()) await change.click();
  await page.getByRole('article').filter({ has: page.getByRole('heading', { name: plan, exact: true }) }).getByRole('button').click();
};
const current = (page: Page) => page.getByRole('region', { name: 'Seu plano atual' });
/** Their payment page: here a stand-in with the two ways back to the app. */
const theirPage = (page: Page) => page.route('https://www.mercadopago.com.br/**', route => route.fulfill({ contentType: 'text/html', body: `<h1>Mercado Pago de teste</h1><a href="${APP}/aluno/planos?pagamento=mercadopago">Voltar</a><a href="${APP}/aluno/planos?pagamento=nao-concluido">Desistir</a>` }));
const paid = (page: { reference: string; value: number }, id: number, over: { status?: string; payment_type_id?: string } = {}) => mercadoPagoPayment({ id, status: 'approved', external_reference: page.reference, transaction_amount: page.value, payment_type_id: 'credit_card', ...over });
const last = async () => (await providers()).mercadoPago.pages.at(-1)!;

test('cartão pelo Mercado Pago: desiste, volta, paga, e o plano é liberado sozinho', async ({ browser }) => {
  test.setTimeout(120000);
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await newStudent(browser, 'Gina Cartao', MOBILE); const { page } = student;
  try {
    await admin.page.goto('/admin/pagamentos'); await admin.page.getByRole('tab', { name: 'Planos e Pix' }).click(); await expect(admin.page.getByText('Boleto e cartão ligados.')).toBeVisible(); await expect(admin.page.getByText('Pix automático ligado.')).toBeVisible();
    await admin.page.getByLabel('Parcelamento máximo no cartão').selectOption('3'); await admin.page.getByRole('button', { name: 'Salvar parcelamento' }).click(); await expect(admin.page.getByText('Cartão em até 3x salvo.')).toBeVisible();

    await theirPage(page); await page.goto('/aluno/planos'); await choose(page, 'Pacote de 5 aulas'); const options = page.getByRole('region', { name: 'Prefere boleto ou cartão?' });
    await expect(options).toContainText('página segura do Mercado Pago'); await expect(options).not.toContainText('Asaas'); await expect(page.getByRole('button', { name: 'Copiar código Pix' })).toBeVisible();
    await page.getByRole('button', { name: 'Pagar com cartão (até 3x)' }).click(); await page.getByRole('link', { name: 'Desistir' }).click(); await expect(page.getByText('O pagamento não foi concluído.')).toBeVisible(); await expect(current(page)).toContainText('Falta pagar');
    // Again: the same page of the same order, for the exact price.
    await page.getByRole('button', { name: 'Pagar com cartão (até 3x)' }).click(); await page.getByRole('link', { name: 'Voltar' }).click(); await expect(page.getByText('Pagamento enviado ao Mercado Pago.')).toBeVisible();
    const card = await last(); expect((await providers()).mercadoPago.pages).toHaveLength(1); expect(card).toMatchObject({ value: 280, installments: 3, excluded: ['bank_transfer', 'ticket'] });

    // A refused card, a stranger's notice and a payment that does not exist free nothing.
    await paid(card, 501, { status: 'rejected' }); expect((await mercadoPagoNotice(501)).status).toBe(200); expect((await mercadoPagoNotice(999)).status).toBe(200);
    await paid(card, 502); expect((await mercadoPagoNotice(502, 'assinatura-de-um-estranho')).status).toBe(401); await page.waitForTimeout(6000); await expect(current(page)).toContainText('Falta pagar');

    // The real notice: the open screen finds out by itself; the Pix and the page of the order are closed.
    expect((await mercadoPagoNotice(502)).status).toBe(200); await expect(page.getByText('Pagamento confirmado!')).toBeVisible({ timeout: 15000 }); await expect(current(page)).toContainText('Plano ativo');
    expect((await mailTo(student.email, 'payment_confirmed')).subject).toContain('Pacote de 5 aulas'); const after = await providers(); expect([...after.asaas.pix, ...after.mercadoPago.pages].filter(item => item.reference === card.reference && item.active)).toEqual([]);

    // Repeated, by notice and by the 5-minute job: no second plan, no second e-mail.
    expect((await mercadoPagoNotice(502)).status).toBe(200); expect((await runCron()).status).toBe(200); await page.goto('/aluno/planos'); await expect(current(page)).toContainText('5'); await expect(page.locator('main').getByText('Pago', { exact: true })).toHaveCount(1); expect(await mailsTo(student.email, 'payment_confirmed')).toHaveLength(1);

    // Given back on Mercado Pago: the owner is told where, and closes it.
    await paid(card, 502, { status: 'refunded' }); expect((await mercadoPagoNotice(502)).status).toBe(200); await admin.page.reload(); await expect(admin.page.getByText('O pagamento foi devolvido no Mercado Pago')).toBeVisible();
    await admin.page.getByRole('button', { name: 'Já resolvi o pagamento de Gina Cartao' }).click(); await expect(admin.page.getByText('O pagamento foi devolvido no Mercado Pago')).toHaveCount(0);
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('boleto pelo Mercado Pago sem o aviso chegar: a conferência de 5 em 5 minutos libera; o Pix segue no Asaas', async ({ browser }) => {
  test.setTimeout(120000);
  const student = await newStudent(browser, 'Hugo Boleto', MOBILE); const { page } = student;
  try {
    await theirPage(page); await page.goto('/aluno/planos'); await choose(page, 'Pacote de 10 aulas'); await page.getByRole('button', { name: 'Pagar com boleto' }).click(); await page.getByRole('link', { name: 'Voltar' }).click();
    const boleto = await last(); expect(boleto).toMatchObject({ value: 450, installments: 1, excluded: ['bank_transfer', 'credit_card', 'debit_card', 'prepaid_card'] });
    await paid(boleto, 601, { status: 'pending', payment_type_id: 'ticket' }); expect((await runCron()).status).toBe(200); await page.reload(); await expect(current(page)).toContainText('Falta pagar');
    await paid(boleto, 601, { payment_type_id: 'ticket' }); expect((await runCron()).status).toBe(200); await page.goto('/aluno/planos'); await expect(current(page)).toContainText('Plano ativo'); await expect(current(page)).toContainText('10'); await mailTo(student.email, 'payment_confirmed');

    // The next one by Pix, exactly as today.
    await choose(page, 'Pacote de 5 aulas'); await expect(page.getByRole('button', { name: 'Copiar código Pix' })).toBeVisible(); const code = (await providers()).asaas.pix.at(-1)!;
    expect((await asaasEvent({ billingType: 'PIX', pixQrCodeId: code.id, value: code.value })).status).toBe(200); await expect(page.getByText('Pagamento confirmado!')).toBeVisible({ timeout: 15000 }); await expect(current(page)).toContainText('15');
  } finally { expect(student.issues).toEqual([]); await student.close(); }
});
