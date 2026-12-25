// Automatic Pix (Asaas): the order shows its own code, the screen updates by itself when
// the payment is confirmed, and the manual Pix takes over if Asaas fails. The harness has
// no Asaas, so only the two provider routes are simulated; orders and plans are real.
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, actorHeaders, evidencePath, json, noHorizontalOverflow, setBilling, signedIn } from './qa-helpers';

const CODE = '00020126580014br.gov.bcb.pix0136a9fe43bc-164d-44d1-91c2-2f9b4d6956e95204000053039865406240.005802BR6304E62B';
async function simulateAsaas(page: Page, answer: 'ok' | 'down') {
  const calls = { pix: 0 };
  await page.route('**/api/v1/me/billing/asaas', route => route.fulfill({ json: { data: { enabled: true, pixAuto: true, cardMaxInstallments: 1 } } }));
  await page.route('**/api/v1/me/billing/asaas-pix', route => { calls.pix++; return answer === 'ok' ? route.fulfill({ json: { data: { payload: CODE } } }) : route.fulfill({ status: 503, json: { error: { code: 'PAYMENT_PROVIDER_UNCONFIGURED' } } }); });
  return calls;
}

test('Pix automático: código do pedido, plano ativo sem recarregar a página e Pix manual se o Asaas falhar', async ({ browser }, info) => {
  test.setTimeout(120000);
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE, { permissions: ['clipboard-read', 'clipboard-write'] });
  try {
    await admin.page.goto('/admin');
    await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra' });
    const page = student.page; await page.goto('/aluno');
    const plans = (await json(await page.request.get('/api/v1/me/billing'))).data.plans as { id: string; name: string }[];
    const order = async () => (await json(await page.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(page), data: { planId: plans.find(plan => plan.name === 'Pacote 5 aulas')!.id } }))).data as { id: string; version: number; reference: string };

    // Asaas down: the student can still pay with the manual Pix.
    let payment = await order(); await simulateAsaas(page, 'down'); await page.goto('/aluno/planos');
    await expect(page.getByText('O Studio confere o Pix e libera seu plano.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Enviar comprovante pelo WhatsApp' })).toBeVisible();

    // Asaas up: its code, asked once, without receipt or manual check.
    await page.unrouteAll(); const calls = await simulateAsaas(page, 'ok'); await page.goto('/aluno/planos');
    const panel = page.getByRole('region', { name: 'Pague com Pix' });
    await expect(panel.getByText('liberado sozinho')).toBeVisible();
    await expect(panel.getByRole('link', { name: 'Enviar comprovante pelo WhatsApp' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Copiar código Pix' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(CODE);
    expect(await noHorizontalOverflow(page)).toBe(true);
    await page.screenshot({ path: evidencePath(info, 'pix-automatico-aguardando.png'), fullPage: true });

    // The payment is confirmed elsewhere (webhook in production): this open page finds out alone.
    payment = await order();
    await json(await admin.page.request.post(`/api/v1/admin/payments/${payment.id}/confirm`, { headers: await actorHeaders(admin.page, { 'If-Match': `"${payment.version}"` }), data: {} }));
    await expect(page.getByRole('status').filter({ hasText: 'Pagamento confirmado!' })).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('region', { name: 'Seu plano atual' })).toContainText('Plano ativo');
    await expect(panel).toHaveCount(0);
    expect(calls.pix).toBe(1);
    await page.screenshot({ path: evidencePath(info, 'pix-automatico-pago.png') });

    // Admin: without Asaas the settings say so, in plain words.
    await admin.page.goto('/admin/pagamentos'); await admin.page.getByRole('tab', { name: 'Planos e Pix' }).click();
    await expect(admin.page.getByText('Pix automático desligado.')).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});
