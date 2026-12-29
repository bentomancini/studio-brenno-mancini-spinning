// Price table of 29/12/2026: single class with half price on the first purchase, on the screen of the
// student (phone) and of the admin (computer). Isolated harness: controlled Auth HTTP + original SQL.
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, a11yProbe, actorHeaders, harnessState, json, noHorizontalOverflow, setBilling, signedIn } from './qa-helpers';

const TOUCH = { hasTouch: true, isMobile: true };
const card = (page: Page, name: string) => page.getByRole('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
const plansTab = async (page: Page) => { await page.goto('/admin/pagamentos'); await page.getByRole('tab', { name: 'Planos e Pix' }).click(); };

test('admin: registrar pagamento já vem com o desconto de quem nunca pagou, e o desconto pode ser mudado', async ({ browser }) => {
  test.setTimeout(120000); const admin = await signedIn(browser, 'admin', DESKTOP); const { page } = admin; await page.goto('/admin');
  const { data: veteran } = await json(await page.request.post('/api/v1/admin/students', { headers: await actorHeaders(page), data: { fullName: 'TEST Veterana' } }));
  await json(await page.request.post('/api/v1/admin/students', { headers: await actorHeaders(page), data: { fullName: 'TEST Novata' } }));
  const plans = (await json(await page.request.get('/api/v1/admin/billing'))).data.plans as { id: string; name: string }[]; const id = (name: string) => plans.find(plan => plan.name === name)!.id;
  await json(await page.request.post('/api/v1/admin/payments', { headers: await actorHeaders(page, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId: veteran.id, planId: id('Pacote de 5 aulas'), method: 'pix', amountCents: 28000 } }));

  await page.goto('/admin/pagamentos'); await page.getByRole('main').getByRole('button', { name: 'Registrar pagamento' }).click();
  const dialog = page.getByRole('dialog'); const amount = dialog.getByLabel('Valor (R$)');
  const pick = async (name: string) => { await dialog.getByLabel('Aluno', { exact: true }).fill(name); await dialog.getByRole('button', { name }).click(); };
  // Plan first, then the student: the amount follows both.
  await dialog.getByLabel('Plano').selectOption(id('Aula avulsa')); await expect(amount).toHaveValue('65,00');
  await pick('TEST Novata'); await expect(amount).toHaveValue('32,50'); await expect(dialog.getByText(/Primeira compra deste aluno: 50% de desconto \(preço normal R\$\s65,00\)/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Trocar' }).click(); await pick('TEST Veterana'); await expect(amount).toHaveValue('65,00');
  await dialog.getByRole('button', { name: 'Trocar' }).click(); await pick('TEST Novata'); await expect(amount).toHaveValue('32,50');
  await dialog.getByLabel('Plano').selectOption(id('Pacote de 5 aulas')); await expect(amount).toHaveValue('280,00'); await dialog.getByLabel('Plano').selectOption(id('Aula avulsa'));
  await dialog.getByRole('radio', { name: 'Cortesia' }).check(); await expect(amount).toHaveValue('0,00'); await dialog.getByRole('radio', { name: 'Pix' }).check(); await expect(amount).toHaveValue('32,50');
  // Another amount typed by hand stays.
  await amount.fill('40,00'); await dialog.getByRole('button', { name: 'Trocar' }).click(); await pick('TEST Novata'); await expect(amount).toHaveValue('40,00');
  await amount.fill('32,50'); await dialog.getByRole('button', { name: 'Registrar pagamento' }).click();
  await expect(page.getByRole('status').filter({ hasText: /Pagamento de TEST Novata lançado \(Pix, R\$\s32,50\)\. O plano Aula avulsa já está ativo\./ })).toBeVisible();

  await plansTab(page); const single = card(page, 'Aula avulsa'); await expect(single).toContainText(/Primeira compra: R\$\s32,50 \(50% de desconto\)/); await expect(card(page, 'Pacote de 5 aulas')).not.toContainText('Primeira compra');
  await single.getByRole('button', { name: 'Editar' }).click(); const percent = dialog.getByLabel('Desconto na primeira compra (%)'); await expect(percent).toHaveValue('50');
  for (const bad of ['0', '100', '10,5', 'metade']) { await percent.fill(bad.slice(0, 3)); await dialog.getByRole('button', { name: 'Salvar plano' }).click(); await expect(dialog.getByText('Use um número inteiro de 1 a 90.'), bad).toBeVisible(); }
  await percent.fill('40'); await dialog.getByRole('button', { name: 'Salvar plano' }).click(); await expect(dialog).toHaveCount(0); await expect(single).toContainText(/Primeira compra: R\$\s39,00 \(40% de desconto\)/);
  await single.getByRole('button', { name: 'Editar' }).click(); await percent.fill(''); await dialog.getByRole('button', { name: 'Salvar plano' }).click(); await expect(dialog).toHaveCount(0); await expect(single).not.toContainText('Primeira compra');
  await single.getByRole('button', { name: 'Editar' }).click(); await percent.fill('50'); await dialog.getByRole('button', { name: 'Salvar plano' }).click(); await expect(dialog).toHaveCount(0); await expect(single).toContainText('50% de desconto');
  expect(await noHorizontalOverflow(page)).toBe(true); expect(admin.issues).toEqual([]); await admin.close();
});

test('aluno novo: vê a avulsa pela metade, paga uma, e depois o preço volta ao normal', async ({ browser }) => {
  test.setTimeout(120000); const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE, TOUCH); const { page } = student;
  await admin.page.goto('/admin'); await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra', requirePlan: true });
  await page.goto('/aluno'); await expect(page.getByRole('link', { name: /Escolha seu plano/ })).toContainText(/Primeira compra com 50% de desconto: Aula avulsa por R\$\s32,50\./);
  await page.goto('/aluno/planos'); const single = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Aula avulsa', exact: true, level: 3 }) }); await expect(single).toContainText('Primeira compra · 50% off');
  await expect(page.locator('main article h3')).toHaveText(['Aula avulsa', 'Pacote de 5 aulas', 'Pacote de 10 aulas', 'Pacote de 20 aulas', 'Mensal ilimitado']);
  await expect(single.locator('s')).toHaveText(/R\$\s65,00/); await expect(single).toContainText(/R\$\s32,50/); await expect(single).toContainText('O desconto vale uma vez só.'); await expect(single).toContainText('1 aula · validade de 15 dias'); await expect(single).not.toContainText('por aula');
  for (const [name, price, perClass, days] of [['Pacote de 5 aulas', '280,00', '56,00', 30], ['Pacote de 10 aulas', '450,00', '45,00', 45], ['Pacote de 20 aulas', '700,00', '35,00', 90]] as const) {
    const pack = card(page, name); await expect(pack).toContainText(new RegExp(`R\\$\\s${price}`)); await expect(pack).toContainText(new RegExp(`R\\$\\s${perClass} por aula`)); await expect(pack).toContainText(`validade de ${days} dias`); await expect(pack.locator('s')).toHaveCount(0);
  }
  await expect(card(page, 'Mensal ilimitado')).toContainText(/R\$\s389,90/);
  // The new card fits every size, with nothing cut.
  for (const [width, height] of [[320, 568], [390, 844], [844, 390], [820, 1180], [1180, 820], [1366, 768], [1920, 1080]]) { await page.setViewportSize({ width, height }); expect(await noHorizontalOverflow(page), `${width}`).toBe(true); expect(await a11yProbe(page), `${width}`).toEqual([]); }
  await page.setViewportSize(MOBILE);

  // Card in installments: never less than R$ 5,00 each.
  await page.route('**/api/v1/me/billing/asaas', route => route.fulfill({ json: { data: { enabled: true, pixAuto: false, cardMaxInstallments: 12 } } })); await page.reload();
  await single.getByRole('button', { name: 'Escolher plano' }).click(); await expect(page.getByRole('heading', { name: /Falta pagar: Aula avulsa, R\$\s32,50/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pagar com cartão (até 6x)' })).toBeVisible(); await expect(page.getByLabel('Pix copia e cola')).toHaveValue(/540532\.50/);

  await admin.page.goto('/admin/pagamentos'); const row = admin.page.getByRole('article').filter({ hasText: 'Aluno UI' }); await row.getByRole('button', { name: 'Conferir pagamento' }).click();
  const decision = admin.page.getByRole('dialog'); await expect(decision).toContainText(/R\$\s32,50 \(com desconto; preço normal R\$\s65,00\)/); await decision.getByRole('button', { name: 'Confirmar pagamento' }).click(); await expect(admin.page.getByText(/confirmado\. O plano já está ativo\./)).toBeVisible();

  // The class just bought is not "running out": nothing to renew.
  await page.goto('/aluno'); const line = page.getByRole('link', { name: /Aula avulsa · 1 aula restante · até \d{2}\/\d{2}/ }); await expect(line).toBeVisible(); await expect(line).not.toContainText('renovar');
  await page.goto('/aluno/planos'); await expect(page.getByText(/aula restante, para usar até/)).toBeVisible(); await expect(page.getByText('1 de 1 aula restante')).toBeVisible();
  await expect(single).toContainText(/R\$\s65,00/); await expect(single).not.toContainText('Primeira compra'); await expect(single.locator('s')).toHaveCount(0);
  await single.getByRole('button', { name: 'Escolher plano' }).click(); await expect(page.getByText(/Falta pagar: Aula avulsa, R\$\s65,00/)).toBeVisible(); await expect(page.getByLabel('Pix copia e cola')).toHaveValue(/540565\.00/);
  expect(student.issues).toEqual([]); expect(admin.issues).toEqual([]); await admin.close(); await student.close();
});

test('pagamento antigo com desconto aparece para o admin conferir', async ({ browser }) => {
  const { studentId } = await harnessState(); const admin = await signedIn(browser, 'admin', DESKTOP); const { page } = admin;
  await page.route('**/api/v1/admin/payments/reviews', route => route.fulfill({ json: { data: { items: [{ id: 'evt_9', outcome: 'discount_used', event: 'PAYMENT_RECEIVED', paidCents: 3250, amountCents: 3250, reference: 'SBMTESTE00000009', paymentStatus: 'cancelled', planName: 'Aula avulsa', studentId, studentName: 'Aluno UI', receivedAt: new Date().toISOString() }] } } }));
  await page.goto('/admin/pagamentos'); await expect(page.getByRole('region', { name: '1 pagamento para conferir' })).toContainText(/Entrou R\$\s32,50 por um pedido antigo com o desconto de primeira compra, mas o aluno já tinha usado o desconto\. A aula não foi liberada\./); await admin.close();
});

test('banco ainda sem a atualização: a edição de planos continua funcionando, sem o campo novo', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const { page } = admin; let sent: Record<string, unknown> | undefined;
  await page.route('**/api/v1/admin/billing', async route => { const response = await route.fetch(); const body = await response.json(); for (const plan of body.data.plans) { delete plan.firstPurchasePercent; delete plan.firstPurchasePriceCents; } await route.fulfill({ response, json: body }); });
  await page.route('**/api/v1/admin/plans/*', async route => { sent = route.request().postDataJSON(); await route.fulfill({ json: { data: {} } }); });
  await plansTab(page); await card(page, 'Aula avulsa').getByRole('button', { name: 'Editar' }).click(); const dialog = page.getByRole('dialog'); await expect(dialog.getByLabel('Preço oficial (R$)')).toHaveValue('65,00'); await expect(dialog.getByLabel(/primeira compra/i)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Salvar plano' }).click(); await expect(dialog).toHaveCount(0); expect(sent).toMatchObject({ name: 'Aula avulsa', priceCents: 6500 }); expect(sent).not.toHaveProperty('firstPurchasePercent'); await page.unrouteAll({ behavior: 'wait' }); await admin.close();
});
