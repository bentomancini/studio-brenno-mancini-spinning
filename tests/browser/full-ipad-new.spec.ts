// The newest screens on an iPad, with the finger only: sharing the pack of 20 and the teacher's panel.
// Turning the iPad with a window open, the keyboard on the screen and the screen shared with another app.
import { test, expect, type Browser, type Locator, type Page } from '@playwright/test';
import { DESKTOP, OPEN_POLICIES, a11yProbe, actorHeaders, createSession, daysFromNow, harnessState, json, setBilling, setPolicies, signedIn } from './qa-helpers';
import { APP, control, freshBrowser, mailTo, newStudent, openMailLink, signUp } from './full-helpers';
import { inspect, settle, type Device } from './layout-walk';

const TOUCH = { hasTouch: true, isMobile: true };
const UP = { width: 820, height: 1180 }; const DOWN = { width: 1180, height: 820 }; const HALF = { width: 507, height: 768 };
const IPADS: Device[] = [
  { name: 'mini em pé', width: 744, height: 1133 }, { name: 'mini deitado', width: 1133, height: 744 },
  { name: 'ipad em pé', ...UP }, { name: 'ipad deitado', ...DOWN },
  { name: 'pro 11 em pé', width: 834, height: 1194 }, { name: 'pro 11 deitado', width: 1194, height: 834 },
  { name: 'pro 13 em pé', width: 1032, height: 1376 }, { name: 'pro 13 deitado', width: 1376, height: 1032 },
  { name: 'dividido 1/3', width: 320, height: 1024 }, { name: 'dividido 1/2', ...HALF },
  { name: 'pro dividido 1/2', width: 678, height: 1024 }, { name: 'dividido 2/3', width: 694, height: 834 },
];
/** What is left of the screen when the iPad keyboard is open. */
const KEYBOARD: Device[] = [{ name: 'em pé com teclado', width: 820, height: 800 }, { name: 'deitado com teclado', width: 1180, height: 400 }, { name: 'mini deitado com teclado', width: 1133, height: 340 }];
const lines = (report: Map<string, string[]>) => [...report].map(([problem, devices]) => `${problem} (${devices.join(', ')})`);

/** The same account, now on an iPad. */
async function onIpad(browser: Browser, from: { context: { storageState: () => Promise<Awaited<ReturnType<Awaited<ReturnType<Browser['newContext']>>['storageState']>>> } }, viewport = UP) {
  const context = await browser.newContext({ viewport, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce', baseURL: APP, storageState: await from.context.storageState(), ...TOUCH });
  const page = await context.newPage(); const issues: string[] = []; page.on('pageerror', error => issues.push(error.message));
  return { page, issues, close: () => context.close() };
}
/** Safari zooms the page into a field with letters under 16px, and a small target is hard to hit with the finger. */
async function fingerFriendly(dialog: Locator) {
  const controls = await dialog.locator('input, select, button').evaluateAll(all => all.map(one => {
    const box = one.getBoundingClientRect();
    return { what: `${one.tagName} ${one.getAttribute('aria-label') || one.textContent?.slice(0, 30) || one.id}`, side: Math.min(box.height, box.width), letters: one.tagName === 'BUTTON' ? 16 : parseFloat(getComputedStyle(one).fontSize) };
  }));
  expect(controls.length).toBeGreaterThan(1);
  for (const item of controls) { expect(item.side, item.what).toBeGreaterThanOrEqual(44); expect(item.letters, item.what).toBeGreaterThanOrEqual(16); }
}
/** With the keyboard open the person reaches every field and button by sliding the window. */
async function reachable(page: Page, dialog: Locator, items: Locator[]) {
  for (const { name, ...size } of KEYBOARD) {
    await page.setViewportSize(size);
    for (const item of items) {
      await item.scrollIntoViewIfNeeded(); await expect(item, name).toBeInViewport({ ratio: .95 });
      const free = await item.evaluate(one => { const box = one.getBoundingClientRect(); const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return !!hit && (one === hit || one.contains(hit)); });
      expect(free, `${name}: nada cobre`).toBe(true);
    }
    const box = (await dialog.boundingBox())!; expect(box.y, name).toBeGreaterThanOrEqual(0); expect(box.y + box.height, name).toBeLessThanOrEqual(size.height + 1);
  }
}

test('iPad: dividir o pacote de 20 só com o dedo', async ({ browser }, info) => {
  test.setTimeout(300000); const report = new Map<string, string[]>(); const state = await harnessState();
  const admin = await signedIn(browser, 'admin', UP, TOUCH); await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES); await setBilling(admin.page, { requirePlan: true });
  const lesson = await createSession(admin.page, state, { title: 'TEST aula no iPad', startsAt: daysFromNow(2, 7), capacity: 1 });
  const plans = (await json(await admin.page.request.get('/api/v1/admin/billing'))).data.plans as { id: string; name: string }[]; const planId = plans.find(plan => plan.name === 'Pacote de 20 aulas')!.id;
  const iara = await newStudent(browser, 'Iara Dona', UP); const caio = await newStudent(browser, 'Caio Irmao', UP);
  const owner = await onIpad(browser, iara); const guest = await onIpad(browser, caio, HALF); const { page } = owner;
  const ownerId = (await json(await iara.page.request.get('/api/v1/session'))).data.studentId as string;
  const give = async () => (await json(await admin.page.request.post('/api/v1/admin/payments', { headers: await actorHeaders(admin.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId: ownerId, planId, method: 'pix' } }))).data as { id: string };
  await control('plan-expires-in-hours', 240, (await give()).id); await give();
  const region = page.getByRole('region', { name: 'Dividir com a família' }); const dialog = page.getByRole('dialog');
  const email = dialog.getByLabel('E-mail da pessoa'); const amount = dialog.getByLabel('Quantas aulas'); const which = dialog.getByLabel('De qual pacote'); const send = dialog.getByRole('button', { name: 'Enviar aulas' });

  await test.step('a janela cabe, os alvos são grandes e o teclado não esconde nada', async () => {
    await page.goto('/aluno/planos'); await settle(page); expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true); await inspect(page, 'planos', report, info, IPADS, UP);
    await region.getByRole('button', { name: 'Enviar aulas' }).tap(); await expect(dialog).toBeVisible(); await fingerFriendly(dialog); expect(await a11yProbe(page)).toEqual([]); await inspect(page, 'enviar aulas', report, info, IPADS, UP);
    await email.tap(); await reachable(page, dialog, [email, amount, send, dialog.getByRole('button', { name: 'Cancelar' })]); await page.setViewportSize(UP);
  });

  await test.step('girar o iPad no meio não perde o que foi escrito', async () => {
    await which.selectOption({ index: 1 }); const chosen = await which.inputValue(); await email.fill(caio.email); await amount.fill('4');
    for (const size of [DOWN, HALF, UP]) { await page.setViewportSize(size); await expect(email).toHaveValue(caio.email); await expect(amount).toHaveValue('4'); await expect(which).toHaveValue(chosen); }
    await send.tap(); await expect(dialog).toHaveCount(0); await expect(region.getByRole('status')).toContainText('Pronto! Caio I. recebeu 4 aulas.'); await expect(region.getByRole('status')).toBeInViewport();
    expect((await mailTo(caio.email, 'classes_received')).subject).toBe('Iara D. enviou 4 aulas para você'); await inspect(page, 'planos depois de enviar', report, info, IPADS, UP);
  });

  await test.step('quem recebeu reserva com a tela dividida, e volta de outro app sem perder nada', async () => {
    await guest.page.goto('/aluno'); await guest.page.getByRole('link', { name: /Aulas de Iara D\. · 4 aulas restantes/ }).tap(); await expect(guest.page.getByText(/enviou 4 aulas para você/)).toBeVisible();
    await settle(guest.page); await inspect(guest.page, 'planos de quem recebeu', report, info, IPADS, HALF);
    await guest.page.goto(`/aluno/aulas/${lesson.id}`); const reserve = guest.page.getByRole('button', { name: 'Confirmar reserva' }); await expect(reserve).toBeEnabled();
    await guest.page.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); }); await reserve.tap(); await expect(guest.page.getByText('Sua reserva está confirmada.')).toBeVisible();
  });

  await test.step('pegar de volta, com o dedo', async () => {
    await page.reload(); await settle(page); await region.getByRole('button', { name: 'Pegar de volta as aulas de Caio I.' }).tap(); await expect(dialog).toContainText('As 3 aulas'); await fingerFriendly(dialog); await inspect(page, 'pegar de volta', report, info, IPADS, UP);
    const confirm = dialog.getByRole('button', { name: 'Pegar de volta' }); await reachable(page, dialog, [confirm]); await page.setViewportSize(DOWN); await confirm.tap(); await expect(region.getByRole('status')).toContainText('3 aulas voltaram para você.'); await page.setViewportSize(UP);
  });

  await test.step('a ficha do aluno no iPad do Studio', async () => {
    await admin.page.goto(`/admin/alunos/${ownerId}`); await settle(admin.page); await expect(admin.page.getByText('Enviou aulas para Caio I. (1 aula, todas usadas).')).toBeVisible(); await inspect(admin.page, 'ficha do aluno', report, info, IPADS, UP);
  });
  expect(lines(report)).toEqual([]);
  for (const person of [owner, guest, admin, iara, caio]) { expect(person.issues).toEqual([]); await person.close(); }
});

test('iPad: o professor trabalha só com o dedo', async ({ browser }, info) => {
  test.setTimeout(300000); const report = new Map<string, string[]>(); const state = await harnessState();
  const TEACHER = { name: 'Professor iPad', email: 'professor-teste@example.invalid', password: 'senha-de-teste-123' }; // Listed by harness.mts.
  const owner = await signedIn(browser, 'admin', DESKTOP); await owner.page.goto('/admin'); await setPolicies(owner.page, OPEN_POLICIES); await setBilling(owner.page, { requirePlan: false });
  const now = await createSession(owner.page, state, { title: 'TEST aula de agora', startsAt: new Date(Date.now() - 5 * 60000), capacity: 2, bikeIds: state.bikeIds.slice(0, 2) });
  const later = await createSession(owner.page, state, { title: 'TEST aula de amanhã', startsAt: daysFromNow(1, 7), capacity: 1 });
  await json(await owner.page.request.post('/api/v1/admin/reservations', { headers: await actorHeaders(owner.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId: state.studentId, sessionId: now.id } }));
  const first = await freshBrowser(browser, UP); await signUp(first.page, TEACHER); await openMailLink(first.page, await mailTo(TEACHER.email, 'signup')); await expect(first.page).toHaveURL(/\/admin$/);
  const teacher = await onIpad(browser, first); const { page } = teacher; const dialog = page.getByRole('dialog');

  await test.step('em pé o menu abre pelo botão; deitado fica do lado', async () => {
    const seven = ['Início', 'Agenda', 'Reservas', 'Presenças', 'Alunos', 'Professores', 'Bikes'];
    await page.goto('/admin'); await settle(page); await page.getByRole('button', { name: /^Mais opções/ }).tap(); const drawer = page.getByRole('navigation', { name: 'Administração mobile' }); await expect(drawer.getByRole('link')).toHaveText(seven);
    for (const link of await drawer.getByRole('link').all()) expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // Turned with the menu open, it still closes.
    await page.setViewportSize(DOWN); await dialog.getByRole('button', { name: /Fechar/ }).tap(); await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Administração', exact: true }).getByRole('link')).toHaveText(seven); await page.setViewportSize(UP);
  });

  await test.step('todas as telas dele cabem em todos os iPads e não falam de dinheiro', async () => {
    for (const [path, name] of [['/admin', 'inicio'], ['/admin/agenda', 'agenda'], ['/admin/reservas', 'reservas'], ['/admin/presencas', 'presencas'], ['/admin/alunos', 'alunos'], [`/admin/alunos/${state.studentId}`, 'ficha'], ['/admin/instrutores', 'professores'], ['/admin/bicicletas', 'bikes'], [`/admin/aulas/${now.id}`, 'aula'], ['/admin/aulas/nova', 'criar aula sem acesso'], ['/admin/pagamentos', 'sem acesso']]) {
      await page.goto(path); await settle(page); await expect(page.locator('main h1').first(), path).toBeVisible();
      expect(await page.locator('body').innerText(), path).not.toMatch(/R\$|receita|\bpix\b|aguardando pagamento/i); await inspect(page, `professor ${name}`, report, info, IPADS, UP);
    }
  });

  await test.step('presença e reserva para um aluno, com o dedo', async () => {
    await page.goto('/admin/presencas'); await settle(page); await page.getByLabel('Qual aula?').selectOption(now.id); const came = page.getByRole('button', { name: 'Veio', exact: true }); await came.tap(); await expect(came).toHaveAttribute('aria-pressed', 'true');
    await page.goto('/admin'); await settle(page); await page.getByRole('button', { name: 'Reservar para aluno' }).first().tap(); await expect(dialog.getByLabel('Qual aluno?')).toBeVisible(); await fingerFriendly(dialog); await inspect(page, 'professor reservar para aluno', report, info, IPADS, UP);
    await dialog.getByLabel('Qual aluno?').selectOption(state.studentId); await dialog.getByLabel(/^Qual aula|^Aula/).first().selectOption(later.id); await dialog.getByRole('button', { name: /Reservar|Confirmar/ }).first().tap(); await expect(dialog).toHaveCount(0);
    await page.goto(`/admin/aulas/${later.id}`); await settle(page); await expect(page.getByRole('heading', { name: 'Alunos (1)' })).toBeVisible();
  });

  await test.step('o atalho do app na tela do iPad abre em /aluno e cai no painel', async () => {
    for (const size of [UP, DOWN]) { await page.setViewportSize(size); await page.goto('/aluno'); await expect(page).toHaveURL(/\/admin$/); await expect(page.getByRole('heading', { name: 'Início', level: 1 })).toBeVisible(); }
  });
  expect(lines(report)).toEqual([]);
  for (const person of [teacher, first, owner]) { expect(person.issues).toEqual([]); await person.close(); }
});
