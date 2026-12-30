// The pack of 20 shared with the family: who bought sends classes to another account, that person books
// alone after the e-mail, and what was not used can be taken back. Real sign-up and e-mail confirmation, original SQL.
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, OPEN_POLICIES, a11yProbe, actorHeaders, createSession, daysFromNow, evidencePath, harnessState, json, noHorizontalOverflow, setBilling, setPolicies, signedIn } from './qa-helpers';
import { mailsTo, mailTo, newStudent } from './full-helpers';
import { settle } from './layout-walk';

const SIZES = [[320, 568], [390, 844], [844, 390], [820, 1180], [1180, 820], [1366, 768]] as const;
const session = async (page: Page) => (await json(await page.request.get('/api/v1/session'))).data as { studentId: string };

test('dividir o pacote de 20 aulas com a família', async ({ browser }, info) => {
  test.setTimeout(300000);
  const state = await harnessState(); const admin = await signedIn(browser, 'admin', DESKTOP); await admin.page.goto('/admin');
  await setPolicies(admin.page, OPEN_POLICIES); await setBilling(admin.page, { requirePlan: true });
  const lesson = await createSession(admin.page, state, { title: 'TEST aula da família', startsAt: daysFromNow(1, 7), capacity: 1 });
  const plans = (await json(await admin.page.request.get('/api/v1/admin/billing'))).data.plans as { id: string; name: string }[];
  const give = async (studentId: string, name: string) => json(await admin.page.request.post('/api/v1/admin/payments', { headers: await actorHeaders(admin.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId, planId: plans.find(plan => plan.name === name)!.id, method: 'pix' } }));
  const ana = await newStudent(browser, 'Ana Souza', MOBILE); const { page } = ana; const anaId = (await session(page)).studentId;
  const share = page.getByRole('region', { name: 'Dividir com a família' }); const dialog = page.getByRole('dialog');

  await test.step('só aparece para quem tem o pacote de 20', async () => {
    await page.goto('/aluno/planos'); await settle(page); await expect(page.getByRole('article').filter({ hasText: 'Pacote de 20 aulas' })).toContainText('Dá para dividir com a família.'); await expect(share).toHaveCount(0);
    await give(anaId, 'Pacote de 5 aulas'); await page.reload(); await expect(page.getByText('aulas restantes no pacote')).toBeVisible(); await expect(share).toHaveCount(0);
    await give(anaId, 'Pacote de 20 aulas'); await page.reload(); await expect(share).toBeVisible(); await expect(share).toContainText('Ela precisa ter a própria conta aqui no site');
  });

  await test.step('e-mail errado, próprio e sem conta: a tela explica o que fazer', async () => {
    await share.getByRole('button', { name: 'Enviar aulas' }).click(); await expect(dialog).toContainText('Você tem 20 aulas para enviar');
    const email = dialog.getByLabel('E-mail da pessoa'); const amount = dialog.getByLabel('Quantas aulas'); const send = dialog.getByRole('button', { name: 'Enviar aulas' });
    await email.fill('maria'); await send.click(); await expect(dialog.getByText('Digite o e-mail da pessoa, por exemplo maria@gmail.com.')).toBeVisible(); await expect(email).toBeFocused();
    await email.fill('maria-souza@example.invalid'); for (const bad of ['', '0', '1.5']) { await amount.fill(bad); await send.click(); await expect(dialog.getByText('Escreva quantas aulas quer enviar.'), bad).toBeVisible(); }
    await amount.fill('21'); await send.click(); await expect(dialog.getByText('Você tem 20 aulas para enviar.')).toBeVisible(); await amount.fill('3');
    await email.fill(ana.email); await send.click(); await expect(dialog.getByRole('alert')).toContainText('Este é o seu próprio e-mail.'); await expect(dialog.getByRole('link', { name: 'Convidar pelo WhatsApp' })).toHaveCount(0);
    await email.fill('maria-souza@example.invalid'); await send.click(); await expect(dialog.getByRole('alert')).toContainText('Não achamos uma conta com este e-mail.');
    const invite = dialog.getByRole('link', { name: 'Convidar pelo WhatsApp' }); expect(decodeURIComponent((await invite.getAttribute('href'))!)).toMatch(/^https:\/\/wa\.me\/\?text=.*\/cadastro$/);
    for (const [width, height] of SIZES) { await page.setViewportSize({ width, height }); expect(await noHorizontalOverflow(page), `${width}`).toBe(true); expect(await a11yProbe(page), `${width}`).toEqual([]); }
    await page.setViewportSize(MOBILE); await page.screenshot({ path: evidencePath(info, 'dividir-sem-conta.png') });
  });

  const maria = await newStudent(browser, 'Maria Souza', MOBILE); expect(maria.email).toBe('maria-souza@example.invalid');
  await test.step('com a conta criada, o mesmo pedido envia as aulas', async () => {
    await dialog.getByRole('button', { name: 'Enviar aulas' }).click(); await expect(dialog).toHaveCount(0);
    await expect(share.getByRole('status')).toContainText('Pronto! Maria S. recebeu 3 aulas. Vamos avisar a pessoa por e-mail.'); await expect(share.getByRole('article')).toContainText('3 aulas · nenhuma usada ainda');
    await expect(page.getByText('17 de 20 aulas restantes · 3 com outras pessoas')).toBeVisible(); await expect(page.getByRole('region', { name: 'Seu plano atual' })).toContainText('22');
    for (const [width, height] of SIZES) { await page.setViewportSize({ width, height }); expect(await noHorizontalOverflow(page), `${width}`).toBe(true); expect(await a11yProbe(page), `${width}`).toEqual([]); }
    await page.setViewportSize(MOBILE); await page.screenshot({ path: evidencePath(info, 'dividir-dono.png'), fullPage: true });
    await page.setViewportSize(DESKTOP); await page.screenshot({ path: evidencePath(info, 'dividir-dono-pc.png'), fullPage: true }); await page.setViewportSize(MOBILE);
  });

  await test.step('Maria recebe o e-mail de quem enviou, com o link para reservar', async () => {
    const mail = await mailTo(maria.email, 'classes_received'); expect(mail.subject).toBe('Ana S. enviou 3 aulas para você'); expect(mail.text).toMatch(/Ana S\. enviou 3 aulas de spinning para você\. Use até \d{2}\/\d{2}\./);
    await maria.page.goto(mail.link!); await expect(maria.page).toHaveURL(/\/aluno\/agenda/); await expect(maria.page.getByText('TEST aula da família').first()).toBeVisible(); expect(await mailsTo(ana.email, 'classes_received')).toHaveLength(0);
  });

  await test.step('Maria vê de quem são as aulas e reserva sozinha', async () => {
    await maria.page.goto('/aluno'); const line = maria.page.getByRole('link', { name: /Aulas de Ana S\. · 3 aulas restantes · até \d{2}\/\d{2}/ }); await expect(line).toBeVisible(); await expect(line).not.toContainText('renovar'); await maria.page.screenshot({ path: evidencePath(info, 'dividir-maria-inicio.png') });
    await line.click(); const current = maria.page.getByRole('region', { name: 'Seu plano atual' }); await expect(current).toContainText('Plano ativo'); await expect(current).toContainText('Ana S. enviou 3 aulas para você, com validade até');
    await expect(maria.page.getByRole('region', { name: 'Dividir com a família' })).toHaveCount(0); expect(await noHorizontalOverflow(maria.page)).toBe(true); expect(await a11yProbe(maria.page)).toEqual([]); await maria.page.screenshot({ path: evidencePath(info, 'dividir-maria-planos.png') });
    // Receiving classes is not buying: her own first purchase still has the discount.
    await expect(maria.page.getByRole('article').filter({ hasText: 'Aula avulsa' })).toContainText('Primeira compra · 50% off');
    await maria.page.goto(`/aluno/aulas/${lesson.id}`); await maria.page.getByRole('button', { name: /Reservar|Confirmar reserva/ }).first().click(); await expect(maria.page.getByText(/Reserva confirmada|Sua reserva/).first()).toBeVisible();
    await maria.page.goto('/aluno/planos'); await expect(current).toContainText('Ana S. enviou 3 aulas para você (2 para usar), com validade até');
  });

  await test.step('quem comprou acompanha e pega de volta o que não foi usado', async () => {
    await page.reload(); const row = share.getByRole('article'); await expect(row).toContainText('3 aulas · 2 para usar'); await row.getByRole('button', { name: 'Pegar de volta as aulas de Maria S.' }).click();
    await expect(dialog).toContainText('As 2 aulas que ainda não foram usadas voltam para você. As aulas que Maria S. já reservou continuam valendo.'); await page.screenshot({ path: evidencePath(info, 'dividir-pegar-de-volta.png') });
    await dialog.getByRole('button', { name: 'Pegar de volta' }).click(); await expect(share.getByRole('status')).toContainText('2 aulas voltaram para você.'); await expect(row).toContainText('1 aula · todas usadas ou reservadas'); await expect(row.getByRole('button')).toHaveCount(0);
    await maria.page.goto('/aluno/planos'); await expect(maria.page.getByRole('heading', { name: 'Nenhum plano ativo' })).toBeVisible();
    // The booked class is still hers.
    await maria.page.goto('/aluno/reservas'); await expect(maria.page.getByText('TEST aula da família').first()).toBeVisible();
  });

  await test.step('internet cai no envio: tentar de novo não envia as aulas duas vezes', async () => {
    let cut = true; await page.route('**/api/v1/me/credits/share', async route => { if (!cut) return route.continue(); cut = false; await route.fetch(); await route.abort(); });
    await share.getByRole('button', { name: 'Enviar aulas' }).click(); await dialog.getByLabel('E-mail da pessoa').fill(maria.email); await dialog.getByLabel('Quantas aulas').fill('4'); await dialog.getByRole('button', { name: 'Enviar aulas' }).click();
    await expect(dialog.getByRole('alert')).toContainText('O app não respondeu.'); await dialog.getByRole('button', { name: 'Enviar aulas' }).click(); await expect(dialog).toHaveCount(0);
    await expect(share.getByRole('article')).toContainText('5 aulas · 4 para usar'); expect((await mailsTo(maria.email, 'classes_received')).map(mail => mail.subject)).toEqual(['Ana S. enviou 3 aulas para você', 'Ana S. enviou 4 aulas para você']); await page.unrouteAll({ behavior: 'wait' });
  });

  await test.step('o admin vê com quem as aulas foram divididas', async () => {
    await admin.page.goto(`/admin/alunos/${anaId}`); await settle(admin.page); await expect(admin.page.getByText('Enviou aulas para Maria S. (5 aulas, 4 para usar).')).toBeVisible(); await expect(admin.page.getByText(/15 de 20 aulas, 5 com outras pessoas/)).toBeVisible(); await admin.page.screenshot({ path: evidencePath(info, 'dividir-admin.png') });
    await admin.page.goto(`/admin/alunos/${(await session(maria.page)).studentId}`); await settle(admin.page); await expect(admin.page.getByText('Recebeu aulas de Ana S. (5 aulas, 4 para usar).')).toBeVisible();
    await admin.page.goto('/regras'); await expect(admin.page.getByRole('heading', { name: 'Dividir com a família' })).toBeVisible();
  });
  // The cut connection above is on purpose.
  expect(ana.issues.filter(issue => !/me\/credits\/share|ERR_FAILED|Failed to load resource/.test(issue))).toEqual([]); expect(maria.issues).toEqual([]); expect(admin.issues).toEqual([]);
  await maria.close(); await ana.close(); await admin.close();
});
