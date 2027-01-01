// Screens fixed in the review of 26/12/2026, against the real app and database.
import { test, expect } from '@playwright/test';
import { DESKTOP, MOBILE, actorHeaders, createSession, daysFromNow, evidencePath, harnessState, json, localISODate, minutesFromNow, noHorizontalOverflow, OPEN_POLICIES, reserveApi, setBilling, setPolicies, signedIn } from './qa-helpers';

test('iPhone antigo (sem AbortSignal.any): as telas carregam; celular deitado continua com menu; logo volta ao início', async ({ browser }, info) => {
  const student = await signedIn(browser, 'student', MOBILE, { isMobile: true, hasTouch: true });
  try {
    const { page } = student;
    await page.addInitScript(() => { delete (AbortSignal as unknown as { any?: unknown }).any; });
    await page.goto('/aluno'); await expect(page.getByRole('heading', { name: 'Sua próxima aula' })).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    const menu = page.getByRole('navigation', { name: 'Navegação rápida do aluno' }); await expect(menu).toBeVisible();
    for (const link of await menu.getByRole('link').all()) { const box = (await link.boundingBox())!; expect(box.height).toBeGreaterThanOrEqual(44); expect(box.width).toBeGreaterThanOrEqual(44); }
    await page.screenshot({ path: evidencePath(info, 'celular-deitado.png') });
    await menu.getByRole('link', { name: 'Planos' }).click(); await expect(page).toHaveURL(/\/aluno\/planos$/);
    await page.getByRole('link', { name: 'Sprint Club Holambra, início' }).click(); await expect(page).toHaveURL(/\/aluno$/);
  } finally { expect(student.issues).toEqual([]); await student.close(); }
});

test('admin: "Exigir plano ativo" fica como foi salvo; trocar de plano com erro mostra o motivo no próprio aviso', async ({ browser }, info) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    const { page } = admin; await page.goto('/admin'); await setBilling(page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra', requirePlan: false });
    // A slow reload used to bring the old value back.
    await page.route('**/api/v1/admin/billing', async route => { if (route.request().method() === 'GET') await new Promise(resolve => setTimeout(resolve, 700)); await route.continue(); });
    await page.goto('/admin/pagamentos'); await page.getByRole('tab', { name: 'Planos e Pix' }).click();
    const box = page.getByLabel('Exigir plano ativo para o aluno reservar aulas');
    for (const on of [true, false]) {
      await box.setChecked(on); await page.getByRole('button', { name: 'Salvar configurações' }).click();
      await expect(page.getByText('Configurações de pagamento salvas.')).toBeVisible(); await expect(box).toBeChecked({ checked: on });
      await page.waitForTimeout(900); await expect(box).toBeChecked({ checked: on }); await expect(page.getByRole('button', { name: 'Salvar configurações' })).toBeDisabled();
    }

    const own = student.page; await own.goto('/aluno/planos');
    const plans = (await json(await own.request.get('/api/v1/me/billing'))).data.plans as { id: string; name: string }[];
    const order = (await json(await own.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(own), data: { planId: plans.find(plan => plan.name === 'Pacote de 5 aulas')!.id } }))).data as { id: string };
    await own.reload(); await own.route('**/api/v1/me/billing/checkout', route => route.fulfill({ status: 409, json: { error: { code: 'PLAN_UNAVAILABLE' } } }));
    await own.getByRole('button', { name: 'Quero trocar de plano' }).click();
    await own.getByRole('article').filter({ has: own.getByRole('heading', { name: 'Pacote de 10 aulas', exact: true }) }).getByRole('button').click();
    const dialog = own.getByRole('dialog'); await dialog.getByRole('button', { name: 'Trocar de plano' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Este plano não está disponível'); await own.screenshot({ path: evidencePath(info, 'troca-com-erro.png') });
    await dialog.getByRole('button', { name: 'Manter pedido atual' }).click(); await expect(own.getByRole('alert').filter({ hasText: 'plano' })).toHaveCount(0);
    await own.unrouteAll(); await json(await own.request.post(`/api/v1/me/billing/payments/${order.id}/cancel`, { headers: await actorHeaders(own), data: {} }));
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('admin: pagamentos para conferir, convite cancelado e exclusão por concluir', async ({ browser }, info) => {
  const admin = await signedIn(browser, 'admin', MOBILE);
  try {
    const { page } = admin; const state = await harnessState();
    let items = [{ id: 'evt_1', outcome: 'paid_twice', event: 'PAYMENT_RECEIVED', paidCents: 27990, amountCents: 27990, reference: 'SBMTESTE00000001', paymentStatus: 'paid', planName: 'Pacote de 5 aulas', studentId: state.studentId, studentName: 'Maria Teste', receivedAt: new Date().toISOString() },
      { id: 'evt_2', outcome: 'amount_mismatch', event: 'PAYMENT_RECEIVED', paidCents: 100, amountCents: 27990, reference: 'SBMTESTE00000002', paymentStatus: 'pending', planName: 'Pacote de 5 aulas', studentId: state.studentId, studentName: 'João Teste', receivedAt: new Date().toISOString() }];
    await page.route('**/api/v1/admin/payments/reviews', route => route.fulfill({ json: { data: { items } } }));
    await page.route('**/api/v1/admin/payments/reviews/evt_1/resolve', route => { items = items.slice(1); return route.fulfill({ json: { data: { resolved: true } } }); });
    await page.goto('/admin/pagamentos'); const panel = page.getByRole('region', { name: '2 pagamentos para conferir' });
    await expect(panel).toContainText('Pagou duas vezes'); await expect(panel).toContainText('Entrou R$ 1,00, mas o plano custa R$ 279,90'); expect(await noHorizontalOverflow(page)).toBe(true);
    await page.screenshot({ path: evidencePath(info, 'pagamentos-para-conferir.png'), fullPage: true });
    await panel.getByRole('button', { name: 'Já resolvi o pagamento de Maria Teste' }).click(); await expect(page.getByRole('region', { name: '1 pagamento para conferir' })).toBeVisible();

    const created = (await json(await page.request.post('/api/v1/admin/students', { headers: await actorHeaders(page), data: { fullName: 'Convite Errado', contactEmail: 'errado@example.invalid' } }))).data as { id: string };
    let invited = true; let cancelled = 0;
    await page.route(url => /\/api\/v1\/admin\/students\?/.test(url.href), async route => { const response = await route.fetch(); const body = await response.json(); for (const item of body.data.items) if (item.id === created.id) item.invited = invited; await route.fulfill({ response, json: body }); });
    await page.route(`**/api/v1/admin/students/${created.id}/invite/cancel`, route => { cancelled++; invited = false; return route.fulfill({ json: { data: { invited: false } } }); });
    await page.goto('/admin/alunos'); const row = page.getByRole('article').filter({ hasText: 'Convite Errado' });
    await row.getByRole('button', { name: 'Cancelar convite' }).click(); await page.getByRole('dialog').getByRole('button', { name: 'Sim, cancelar convite' }).click();
    await expect(page.getByText('Convite cancelado.')).toBeVisible(); expect(cancelled).toBe(1); await expect(row.getByRole('button', { name: 'Convidar para o app' })).toBeVisible();

    await page.route(`**/api/v1/admin/students/${created.id}`, async route => { const response = await route.fetch(); const body = await response.json(); Object.assign(body.data, { fullName: 'Aluno removido', archivedAt: new Date().toISOString(), erasurePending: true }); await route.fulfill({ response, json: body }); });
    await page.goto(`/admin/alunos/${created.id}`); await page.getByRole('button', { name: 'Concluir exclusão' }).click(); await expect(page.getByRole('dialog')).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); await admin.close(); }
});

test('reservar: nada de "Não confirmamos" enquanto a resposta chega; aula cancelada pelo Studio diz quem cancelou', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    const { page } = student; await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES); const state = await harnessState();
    const slow = await createSession(admin.page, state, { title: 'Aula lenta', startsAt: daysFromNow(9, 7) }); await page.goto(`/aluno/aulas/${slow.id}`);
    await page.route('**/api/v1/reservations', async route => { await new Promise(resolve => setTimeout(resolve, 1500)); await route.continue(); });
    await page.getByRole('button', { name: 'Confirmar reserva' }).click(); await page.waitForTimeout(500);
    await expect(page.getByText('Não confirmamos')).toHaveCount(0); await expect(page.getByText('Sua reserva está confirmada.')).toBeVisible();
    const gone = await createSession(admin.page, state, { title: 'Aula cancelada', startsAt: daysFromNow(10, 7) }); await page.goto('/aluno'); await json(await reserveApi(page, gone.id));
    await json(await admin.page.request.delete(`/api/v1/admin/sessions/${gone.id}`, { headers: await actorHeaders(admin.page, { 'If-Match': `"${gone.version}"` }), data: {} }));
    await page.goto(`/aluno/aulas/${gone.id}`); await expect(page.getByText('O Studio cancelou esta aula e a sua reserva.')).toBeVisible();
    // Nothing to book on a class that will not happen; and one label, not two, in the history.
    await expect(page.getByRole('heading', { name: 'Aula cancelada', level: 2 })).toBeVisible(); await expect(page.getByRole('button', { name: 'Confirmar reserva' })).toHaveCount(0); await expect(page.getByRole('link', { name: 'Ver outros horários' })).toBeVisible();
    await page.goto('/aluno/historico'); await expect(page.getByRole('article').filter({ hasText: 'Aula cancelada' }).locator('.badge')).toHaveText([/Cancelada/]);
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('prazo de cancelamento que já passou e aula que ainda não abriu: o aluno lê isso antes de tocar', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', { width: 820, height: 1180 });
  try {
    const { page } = student; await admin.page.goto('/admin'); const state = await harnessState();
    await setPolicies(admin.page, { ...OPEN_POLICIES, bookingWindow: { mode: 'restricted', minNoticeMinutes: 10, maxAdvanceMinutes: 7 * 24 * 60 }, cancellation: { mode: 'restricted', minNoticeMinutes: 24 * 60 } });
    const soon = await createSession(admin.page, state, { title: 'Aula de daqui a pouco', startsAt: minutesFromNow(600) }); const later = await createSession(admin.page, state, { title: 'Aula de outro dia', startsAt: daysFromNow(4, 7) });
    const closed = await createSession(admin.page, state, { title: 'Aula que não abriu', startsAt: daysFromNow(12, 7) });
    await page.goto(`/aluno/aulas/${soon.id}`); await expect(page.getByText('O prazo para cancelar esta aula já passou. Depois de reservar, não dá para cancelar pelo app.')).toBeVisible(); await expect(page.getByText('Se desistir, você pode cancelar até')).toHaveCount(0);
    await page.getByRole('button', { name: 'Confirmar reserva' }).click(); await expect(page.getByText('Sua reserva está confirmada.')).toBeVisible(); await expect(page.getByRole('button', { name: 'Cancelar reserva' })).toBeDisabled();
    await page.goto(`/aluno/aulas/${later.id}`); await expect(page.getByText('Se desistir, você pode cancelar até')).toBeVisible(); await json(await reserveApi(page, later.id));
    // My classes: the button is there only while it works.
    await page.goto('/aluno/reservas'); const row = (title: string) => page.getByRole('article').filter({ has: page.getByRole('heading', { name: title }) });
    await expect(row('Aula de outro dia').getByRole('button', { name: 'Cancelar reserva' })).toBeVisible(); await expect(row('Aula de daqui a pouco').getByText('O prazo para cancelar pelo app terminou.')).toBeVisible(); await expect(row('Aula de daqui a pouco').getByRole('button')).toHaveCount(0);
    // The agenda says when the bookings open, below the name of the class and not squeezed beside it.
    await page.goto('/aluno/agenda'); await expect(page.getByLabel('Escolha a data')).not.toHaveValue(''); await page.waitForLoadState('networkidle'); await page.getByLabel('Escolha a data').fill(localISODate(daysFromNow(12, 7))); const opens = row('Aula que não abriu').getByText(/^As reservas abrem \p{L}{3} \d\d\/\d\d, \d\d:\d\d\.$/u);
    await expect(opens).toBeVisible(); const box = (await opens.boundingBox())!; const name = (await row('Aula que não abriu').getByRole('heading').boundingBox())!; expect(Math.abs(box.x - name.x)).toBeLessThan(2); expect(box.y).toBeGreaterThan(name.y + name.height); expect(box.height).toBeLessThan(24);
    await page.goto(`/aluno/aulas/${closed.id}`); await expect(page.getByText(/^As reservas abrem /)).toBeVisible();
    await setPolicies(admin.page, OPEN_POLICIES);
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('iPhone com entalhe, deitado: nenhum texto nem botão embaixo do entalhe', async ({ browser }) => {
  test.skip(process.env.PLAYWRIGHT_BROWSER === 'webkit', 'the simulated notch is a Chromium tool');
  const student = await signedIn(browser, 'student', { width: 874, height: 402 }, { isMobile: true, hasTouch: true });
  try {
    const { page } = student; const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setSafeAreaInsetsOverride' as never, { insets: { top: 0, bottom: 21, left: 62, right: 62 } } as never);
    for (const path of ['/aluno', '/aluno/agenda', '/aluno/reservas', '/aluno/planos', '/aluno/perfil', '/regras']) {
      await page.goto(path); await page.waitForLoadState('networkidle'); await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      expect(await page.evaluate(() => [...document.querySelectorAll('h1, h2, h3, p, a, button, input, label')].filter(one => !one.closest('.sr-only, .skip-link') && one.checkVisibility({ visibilityProperty: true, opacityProperty: true })).map(one => ({ text: (one as HTMLElement).innerText?.slice(0, 40), box: one.getBoundingClientRect() })).filter(({ box }) => box.width > 2 && box.height > 2 && (box.left < 61 || box.right > innerWidth - 61)).map(({ text }) => text)), path).toEqual([]);
    }
  } finally { expect(student.issues).toEqual([]); await student.close(); }
});
