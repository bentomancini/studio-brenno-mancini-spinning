// QA (main 8bb2f83): student flows end to end on a phone (390x844) and a
// desktop (1366x900), pt-BR, America/Sao_Paulo. Classes and policies are set
// up through the real admin API; the student acts only through the UI.
// Isolated harness: controlled Auth HTTP + original SQL (NOT GoTrue/SMTP).
import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { OPEN_POLICIES, VIEWPORTS, MOBILE, DESKTOP, actorHeaders, clipboard, createSession, daysFromNow, evidencePath, forgetLogins, harnessState, json, localISODate, minutesFromNow, noHorizontalOverflow, openDateTools, reserveApi, setBilling, setPolicies, signedIn, type HarnessState } from './qa-helpers';

let state: HarnessState;
test.beforeAll(async () => { state = await harnessState(); });

async function cancelAllFor(student: Page) {
  const list = (await json(await student.request.get('/api/v1/me/reservations?history=false&limit=100'))).data;
  for (const item of list.items ?? list) if (item.status === 'confirmed') await student.request.post(`/api/v1/reservations/${item.id}/cancel`, { headers: await actorHeaders(student, { 'Idempotency-Key': crypto.randomUUID() }), data: {} });
}
const hhmm = (date: Date) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).format(date);

VIEWPORTS.forEach(({ name, viewport }, index) => {
  test.describe(`aluno · ${name}`, () => {
    test(`início sem plano e sem reserva, depois com reserva marcada (${name})`, async ({ browser }) => {
      const admin = await signedIn(browser, 'admin'); const student = await signedIn(browser, 'student', viewport);
      try {
        await admin.page.goto('/admin');
        await student.page.goto('/aluno');
        await expect(student.page.getByRole('heading', { level: 1 })).toHaveText(/^Olá, .+\.$/);
        await expect(student.page.getByRole('link', { name: /Escolha seu plano/ })).toHaveAttribute('href', '/aluno/planos');
        await expect(student.page.getByRole('heading', { name: 'Você ainda não tem aula marcada.' })).toBeVisible();
        expect(await noHorizontalOverflow(student.page)).toBe(true);
        const session = await createSession(admin.page, state, { title: `TEST · QA início ${name}`, startsAt: daysFromNow(3 + index, 7) });
        await json(await reserveApi(student.page, session.id));
        await student.page.reload();
        const next = student.page.locator('section').filter({ has: student.page.getByRole('heading', { name: 'Sua próxima aula' }) });
        await expect(next.getByRole('heading', { name: session.title })).toBeVisible();
        await expect(next.getByText('07:00')).toBeVisible();
        await expect(next.getByRole('link', { name: 'Ver minha aula' })).toHaveAttribute('href', `/aluno/aulas/${session.id}`);
        expect(await noHorizontalOverflow(student.page)).toBe(true);
        await cancelAllFor(student.page);
      } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
    });

    test(`agenda: dia/semana, navegação de datas, próxima aula e estado vazio (${name})`, async ({ browser }) => {
      const admin = await signedIn(browser, 'admin'); const student = await signedIn(browser, 'student', viewport);
      try {
        await admin.page.goto('/admin');
        const far = await createSession(admin.page, state, { title: `TEST · QA agenda distante ${name}`, startsAt: daysFromNow(30 + index * 20, 8) });
        const page = student.page; await page.goto('/aluno/agenda'); await openDateTools(page);
        // Phones open in day mode (jumping to the next day with class); desktops in week mode.
        const dayButton = page.getByRole('button', { name: 'Dia', exact: true }); const weekButton = page.getByRole('button', { name: 'Semana', exact: true });
        if (viewport.width < 768) { await expect(dayButton).toHaveAttribute('aria-pressed', 'true'); await expect(page.getByLabel('Escolha a data')).toHaveValue(localISODate(new Date(state.startsAt))); }
        else await expect(weekButton).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByRole('heading', { name: 'TEST · Aula de integração UI' })).toBeVisible();
        await weekButton.click();
        await expect(page.getByRole('button', { name: /, com aula$/ }).first()).toBeVisible();
        // Next week button moves 7 days; "Hoje" comes back.
        const before = await page.getByLabel('Escolha a data').inputValue();
        await page.getByRole('button', { name: 'Próxima semana' }).click();
        const after = await page.getByLabel('Escolha a data').inputValue();
        expect((Date.parse(after) - Date.parse(before)) / 86400000).toBe(7);
        await page.getByRole('button', { name: 'Semana anterior' }).click();
        await expect(page.getByLabel('Escolha a data')).toHaveValue(before);
        // An empty week far ahead offers the next class and jumps to its day.
        const emptyDay = new Date(Date.parse(far.startsAt) - 10 * 86400000);
        await page.getByLabel('Escolha a data').fill(localISODate(emptyDay));
        await expect(page.getByRole('heading', { name: 'Nenhuma aula nesta semana.' })).toBeVisible();
        const jump = page.getByRole('button', { name: /^Ver próxima aula:/ });
        await expect(jump).toBeVisible(); await jump.click();
        await expect(dayButton).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByLabel('Escolha a data')).toHaveValue(localISODate(new Date(far.startsAt)));
        await expect(page.getByRole('heading', { name: far.title })).toBeVisible();
        // Day mode: previous day is empty and says so.
        await page.getByRole('button', { name: 'Dia anterior' }).click();
        await expect(page.getByRole('heading', { name: 'Nenhuma aula neste dia.' })).toBeVisible();
        await page.getByRole('button', { name: 'Hoje' }).click();
        await expect(page.getByLabel('Escolha a data')).toHaveValue(localISODate(new Date()));
        expect(await noHorizontalOverflow(page)).toBe(true);
        // Card link opens the class detail.
        await page.getByLabel('Escolha a data').fill(localISODate(new Date(far.startsAt)));
        await page.getByRole('article').filter({ hasText: far.title }).getByRole('link', { name: /^(Reservar|Ver aula)$/ }).click();
        await expect(page).toHaveURL(new RegExp(`/aluno/aulas/${far.id}$`));
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(far.title);
      } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
    });

    test(`detalhe: reservar com bike, repetir (idempotência), calendário .ics/Google e cancelar (${name})`, async ({ browser }, info) => {
      const student = await signedIn(browser, 'student', viewport); const page = student.page;
      try {
        await page.goto(`/aluno/aulas/${state.sessionId}`);
        await expect(page.getByRole('heading', { level: 1 })).toHaveText('TEST · Aula de integração UI');
        const confirm = page.getByRole('button', { name: 'Confirmar reserva', exact: true });
        await expect(confirm).toBeDisabled();
        await page.getByRole('radio', { name: /TEST-B02/ }).check();
        await expect(confirm).toBeEnabled();
        const posted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/v1/reservations'));
        await confirm.click();
        const request = await posted; const key = request.headers()['idempotency-key'];
        await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
        await expect(page.getByText(/Bike\s*TEST-B02/)).toBeVisible();
        // Same key replays; a new key is refused as already reserved.
        const replay = (await json(await reserveApi(page, state.sessionId, state.bikeIds[1], key))).data; expect(replay.replayed).toBe(true);
        expect((await json(await reserveApi(page, state.sessionId, state.bikeIds[0]), 409)).error.code).toBe('ALREADY_RESERVED');
        // Calendar: Google link and a valid .ics.
        const google = page.getByRole('link', { name: 'Google Agenda' });
        const href = new URL(await google.getAttribute('href') ?? '');
        expect(href.hostname).toBe('calendar.google.com');
        const start = new Date(state.startsAt).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
        expect(href.searchParams.get('dates')).toMatch(new RegExp(`^${start}/\\d{8}T\\d{6}Z$`));
        expect(href.searchParams.get('text')).toContain('TEST · Aula de integração UI');
        await expect(google).toHaveAttribute('target', '_blank');
        const downloading = page.waitForEvent('download'); await page.getByRole('button', { name: 'Outro calendário' }).click();
        const download = await downloading; expect(download.suggestedFilename()).toBe('aula-sprint-club-holambra.ics');
        const ics = await readFile((await download.path())!, 'utf8');
        expect(ics).toContain('BEGIN:VCALENDAR'); expect(ics).toContain(`DTSTART:${start}`); expect(ics).toContain(`UID:${state.sessionId}@studio-brenno-mancini`);
        await info.attach('aula.ics', { body: ics, contentType: 'text/calendar' });
        expect(await noHorizontalOverflow(page)).toBe(true);
        await page.screenshot({ path: evidencePath(info, `aluno-reserva-confirmada-${name}.png`), fullPage: true });
        // Cancel through the dialog (Escape keeps it).
        await page.getByRole('button', { name: 'Cancelar reserva', exact: true }).click();
        await expect(page.getByRole('dialog', { name: 'Cancelar esta reserva?' })).toBeVisible();
        await page.getByRole('button', { name: 'Não, manter reserva' }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await page.getByRole('button', { name: 'Cancelar reserva', exact: true }).click();
        await page.getByRole('button', { name: 'Sim, cancelar reserva' }).click();
        await expect(page.getByRole('status').filter({ hasText: 'Reserva cancelada' })).toBeVisible();
        await expect(page.getByRole('heading', { name: 'Reserve sua aula' })).toBeVisible();
        await expect(page.getByText('Sua reserva nesta aula foi cancelada. Se quiser, reserve de novo.')).toBeVisible();
      } finally { expect(student.issues).toEqual([]); await student.close(); }
    });

    test(`reservar aula sem escolha de bike (${name})`, async ({ browser }) => {
      const admin = await signedIn(browser, 'admin'); const student = await signedIn(browser, 'student', viewport);
      try {
        await admin.page.goto('/admin');
        const session = await createSession(admin.page, state, { title: `TEST · QA sem bike ${name}`, startsAt: daysFromNow(4 + index, 19), capacity: 2, bikeIds: [state.bikeIds[2], state.bikeIds[1]] });
        const page = student.page; await page.goto(`/aluno/aulas/${session.id}`);
        await expect(page.getByRole('radio')).toHaveCount(0);
        await page.getByRole('button', { name: 'Confirmar reserva', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
        await expect(page.getByText('Vagas livres').locator('..')).toContainText('1 de 2');
        await page.goto('/aluno/reservas');
        await expect(page.getByRole('article').filter({ hasText: session.title })).toBeVisible();
        await cancelAllFor(page);
      } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
    });
  });
});

test.describe('aluno · políticas configuradas pelo admin', () => {
  test.afterEach(async ({ browser }) => { const admin = await signedIn(browser, 'admin'); await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES); await setBilling(admin.page, { requirePlan: false }); await admin.close(); });

  test('cancelamento até 200 min antes (salvo pela tela de Políticas): dentro e fora do prazo', async ({ browser }, info) => {
    const admin = await signedIn(browser, 'admin'); const student = await signedIn(browser, 'student', MOBILE);
    try {
      const page = admin.page; await page.goto('/admin/configuracoes');
      const section = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Até quando o aluno pode cancelar?', exact: true }) });
      await page.locator('#policy-cancellation').selectOption('restricted');
      await section.getByLabel('Pode cancelar até quantos minutos antes?').fill('200');
      await page.getByRole('button', { name: 'Salvar políticas' }).click();
      await page.getByRole('button', { name: 'Sim, salvar' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Políticas salvas' })).toBeVisible();
      const soon = await createSession(page, state, { title: 'TEST · QA prazo encerrado', startsAt: minutesFromNow(150) });
      // Around 13h, 26 hours from now is the seeded class, which uses the same bike.
      const clash = Math.abs(minutesFromNow(60 * 26).getTime() - Date.parse(state.startsAt)) < 60 * 60000;
      const later = await createSession(page, state, { title: 'TEST · QA prazo aberto', startsAt: minutesFromNow(60 * (clash ? 28 : 26)) });
      await json(await reserveApi(student.page, soon.id)); await json(await reserveApi(student.page, later.id));
      await student.page.goto(`/aluno/aulas/${soon.id}`);
      await expect(student.page.getByRole('button', { name: 'Cancelar reserva', exact: true })).toBeDisabled();
      await expect(student.page.getByText('O prazo para cancelar pelo app terminou.')).toBeVisible();
      await expect(student.page.getByRole('link', { name: 'fale com o Studio' })).toHaveAttribute('href', /^https:\/\/wa\.me\/5519998381528\?text=/);
      await student.page.screenshot({ path: evidencePath(info, 'aluno-cancelamento-fora-do-prazo.png'), fullPage: true });
      const reservation = (await json(await student.page.request.get(`/api/v1/me/reservations?sessionId=${soon.id}`))).data.items[0];
      expect((await json(await student.page.request.post(`/api/v1/reservations/${reservation.id}/cancel`, { headers: await actorHeaders(student.page, { 'Idempotency-Key': crypto.randomUUID() }), data: {} }), 409)).error.code).toBe('CANCELLATION_WINDOW');
      await student.page.goto(`/aluno/aulas/${later.id}`);
      const deadline = new Date(Date.parse(later.startsAt) - 200 * 60000);
      await expect(student.page.getByText(/^Você pode cancelar até /)).toContainText(hhmm(deadline));
      await student.page.getByRole('button', { name: 'Cancelar reserva', exact: true }).click();
      await student.page.getByRole('button', { name: 'Sim, cancelar reserva' }).click();
      await expect(student.page.getByRole('status').filter({ hasText: 'Reserva cancelada' })).toBeVisible();
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });

  test('limite de reservas ativas e janela de reserva (cedo demais / tarde demais)', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin'); const student = await signedIn(browser, 'student', DESKTOP);
    try {
      await admin.page.goto('/admin'); await student.page.goto('/aluno');
      await cancelAllFor(student.page);
      await setPolicies(admin.page, { eligibility: { mode: 'restricted', maxActiveReservations: 1 } });
      const first = await createSession(admin.page, state, { title: 'TEST · QA limite 1', startsAt: daysFromNow(5, 6) });
      const second = await createSession(admin.page, state, { title: 'TEST · QA limite 2', startsAt: daysFromNow(5, 20) });
      await json(await reserveApi(student.page, first.id));
      await student.page.goto(`/aluno/aulas/${second.id}`);
      await expect(student.page.getByText('Você já tem o máximo de reservas ativas.')).toBeVisible();
      await expect(student.page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toBeDisabled();
      expect((await json(await reserveApi(student.page, second.id), 409)).error.code).toBe('RESERVATION_LIMIT');
      await cancelAllFor(student.page);
      await setPolicies(admin.page, { eligibility: { mode: 'unrestricted' }, bookingWindow: { mode: 'restricted', minNoticeMinutes: 10, maxAdvanceMinutes: 7 * 24 * 60 } });
      const tooEarly = await createSession(admin.page, state, { title: 'TEST · QA cedo demais', startsAt: daysFromNow(9, 9) });
      const tooLate = await createSession(admin.page, state, { title: 'TEST · QA tarde demais', startsAt: minutesFromNow(6) });
      for (const session of [tooEarly, tooLate]) {
        await student.page.goto(`/aluno/aulas/${session.id}`);
        await expect(student.page.getByText(session === tooEarly ? /^As reservas abrem \p{L}{3} \d\d\/\d\d, \d\d:\d\d\.$/u : 'As reservas para esta aula já fecharam.')).toBeVisible();
        await expect(student.page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toBeDisabled();
        expect((await json(await reserveApi(student.page, session.id), 409)).error.code).toBe('BOOKING_WINDOW');
      }
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });

  test('plano obrigatório: sem plano a aula explica e leva aos planos (PLAN_REQUIRED)', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin'); const student = await signedIn(browser, 'student', MOBILE);
    try {
      await admin.page.goto('/admin'); await setBilling(admin.page, { requirePlan: true });
      const session = await createSession(admin.page, state, { title: 'TEST · QA exige plano', startsAt: daysFromNow(6, 9) });
      await student.page.goto(`/aluno/aulas/${session.id}`);
      await expect(student.page.getByText('Para reservar, escolha um plano na aba Planos.')).toBeVisible();
      await expect(student.page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toBeDisabled();
      await student.page.getByRole('link', { name: 'Ver planos' }).click();
      await expect(student.page).toHaveURL(/\/aluno\/planos$/);
      await expect(student.page.getByText('Para reservar aulas, você precisa de um plano ativo.')).toBeVisible();
      expect((await json(await reserveApi(student.page, session.id), 409)).error.code).toBe('PLAN_REQUIRED');
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });
});

test.describe('aluno · Pix e plano', () => {
  test('Pix: gerar, copiar, cancelar, gerar outro, trocar de plano; admin confirma e créditos/validade aparecem', async ({ browser }, info) => {
    test.setTimeout(120000);
    const admin = await signedIn(browser, 'admin');
    const student = await signedIn(browser, 'student', MOBILE); await clipboard(student.context);
    try {
      await admin.page.goto('/admin');
      await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra', requirePlan: false });
      const page = student.page; await page.goto('/aluno/planos');
      const pack10 = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Pacote de 10 aulas', exact: true }) });
      await pack10.getByRole('button', { name: 'Escolher plano' }).click();
      await expect(page.getByRole('heading', { name: 'Pague com Pix' })).toBeVisible();
      await page.getByRole('button', { name: 'Copiar código Pix' }).click();
      await expect(page.getByRole('button', { name: 'Código copiado' })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^000201.*br\.gov\.bcb\.pix/);
      await page.screenshot({ path: evidencePath(info, 'aluno-pix-gerado-390.png'), fullPage: true });
      // Cancel the order: back to "no plan".
      await page.getByRole('button', { name: 'Cancelar pedido' }).click(); await page.getByRole('button', { name: 'Sim, cancelar pedido' }).click();
      await expect(page.getByRole('heading', { name: 'Nenhum plano ativo' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Pague com Pix' })).toHaveCount(0);
      // Generate another, then switch plans through the confirmation dialog.
      await page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Mensal ilimitado', exact: true }) }).getByRole('button', { name: 'Escolher plano' }).click();
      await expect(page.getByRole('heading', { name: /Falta pagar: Mensal ilimitado/ })).toBeVisible();
      await page.getByRole('button', { name: 'Quero trocar de plano' }).click();
      await page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Pacote de 5 aulas', exact: true }) }).getByRole('button', { name: 'Trocar para este' }).click();
      const dialog = page.getByRole('dialog', { name: 'Trocar para Pacote de 5 aulas?' });
      await expect(dialog).toContainText('Se você já pagou o pedido anterior, não troque');
      await dialog.getByRole('button', { name: 'Trocar de plano' }).click();
      await expect(page.getByRole('heading', { name: /Falta pagar: Pacote de 5 aulas/ })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Histórico de pagamentos' })).toBeVisible();
      expect(await noHorizontalOverflow(page)).toBe(true);
      // Admin confirms through the API (the admin UI is covered in qa-admin).
      const pending = (await json(await admin.page.request.get('/api/v1/admin/payments?status=pending'))).data;
      const order = (pending.items ?? pending).find((item: { planName: string }) => item.planName === 'Pacote de 5 aulas');
      await json(await admin.page.request.post(`/api/v1/admin/payments/${order.id}/confirm`, { headers: await actorHeaders(admin.page, { 'If-Match': `"${order.version}"` }), data: {} }));
      await page.reload();
      await expect(page.getByText('Plano ativo')).toBeVisible();
      await expect(page.getByText(/aulas restantes no pacote, para usar até \d{2}\/\d{2}/)).toBeVisible();
      await expect(page.getByText('5 de 5 aulas restantes')).toBeVisible();
      await page.goto('/aluno');
      await expect(page.getByRole('link', { name: /Pacote de 5 aulas · 5 aulas restantes · até \d{2}\/\d{2}/ })).toBeVisible();
      // Using a credit and cancelling within the deadline gives it back.
      const session = await createSession(admin.page, state, { title: 'TEST · QA crédito', startsAt: daysFromNow(8, 7) });
      await json(await reserveApi(page, session.id));
      await page.goto('/aluno/planos'); await expect(page.getByText('4 de 5 aulas restantes')).toBeVisible();
      await cancelAllFor(page);
      await page.reload(); await expect(page.getByText('5 de 5 aulas restantes')).toBeVisible();
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });

  // QA-PIX-1 (fixed): a student who already paid must not lose the pending order
  // with one tap: cancelling asks first, and "Não" keeps the order.
  test('Pix: cancelar pedido pede confirmação antes (pode já ter pago)', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin'); await admin.page.goto('/admin');
    await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra' }); await admin.close();
    const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
    try {
      await page.goto('/aluno/planos');
      const pack = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Pacote de 20 aulas', exact: true }) });
      await expect(page.getByRole('heading', { level: 1, name: 'Planos' })).toBeVisible(); await expect(page.locator('.loading')).toHaveCount(0);
      const change = page.getByRole('button', { name: 'Quero trocar de plano' }); if (await change.isVisible()) await change.click();
      await pack.getByRole('button', { name: /Escolher plano|Trocar para este/ }).click();
      const maybeDialog = page.getByRole('dialog'); if (await maybeDialog.isVisible().catch(() => false)) await maybeDialog.getByRole('button', { name: 'Trocar de plano' }).click();
      await expect(page.getByRole('heading', { name: 'Pague com Pix' })).toBeVisible();
      await page.getByRole('button', { name: 'Cancelar pedido' }).click();
      const ask = page.getByRole('dialog', { name: 'Cancelar este pedido?' }); await expect(ask).toContainText('Já pagou este Pix? Não cancele.');
      await ask.getByRole('button', { name: 'Não, manter pedido' }).click();
      await expect(page.getByRole('heading', { name: 'Pague com Pix' })).toBeVisible();
    } finally { await student.close(); }
  });
});

test.describe('aluno · listas, perfil, notificações e sair', () => {
  test('minhas reservas, histórico e "Somente canceladas"', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin'); const student = await signedIn(browser, 'student', MOBILE);
    try {
      await admin.page.goto('/admin');
      const kept = await createSession(admin.page, state, { title: 'TEST · QA lista ativa', startsAt: daysFromNow(10, 7) });
      const dropped = await createSession(admin.page, state, { title: 'TEST · QA lista cancelada', startsAt: daysFromNow(10, 9) });
      await json(await reserveApi(student.page, kept.id)); const created = (await json(await reserveApi(student.page, dropped.id))).data.currentResource;
      await json(await student.page.request.post(`/api/v1/reservations/${created.id}/cancel`, { headers: await actorHeaders(student.page, { 'Idempotency-Key': crypto.randomUUID() }), data: {} }));
      const page = student.page; await page.goto('/aluno/reservas');
      await expect(page.getByRole('link', { name: 'Próximas' })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('article').filter({ hasText: kept.title })).toBeVisible();
      await expect(page.getByRole('article').filter({ hasText: dropped.title })).toHaveCount(0);
      await page.getByRole('link', { name: 'Histórico' }).click();
      await expect(page).toHaveURL(/\/aluno\/historico$/);
      await page.getByLabel('Somente canceladas').check();
      const row = page.getByRole('article').filter({ hasText: dropped.title });
      await expect(row).toBeVisible(); await expect(row).toContainText('Cancelada');
      await expect(page.getByRole('article').filter({ hasText: kept.title })).toHaveCount(0);
      // Cancel from the list.
      await page.goto('/aluno/reservas');
      await page.getByRole('article').filter({ hasText: kept.title }).getByRole('button', { name: 'Cancelar reserva' }).click();
      await page.getByRole('button', { name: 'Sim, cancelar reserva' }).click();
      await expect(page.getByRole('article').filter({ hasText: kept.title })).toHaveCount(0);
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });

  test('perfil: editar nome/telefone e conflito de versão entre duas abas', async ({ browser }) => {
    const student = await signedIn(browser, 'student', DESKTOP);
    const second = await student.context.newPage();
    try {
      const tabA = student.page; await tabA.goto('/aluno/perfil'); await second.goto('/aluno/perfil');
      await tabA.getByRole('button', { name: 'Editar perfil' }).click(); await second.getByRole('button', { name: 'Editar perfil' }).click();
      await tabA.getByLabel('Nome completo').fill('TEST · Aluno UI');
      await tabA.getByLabel('Telefone (opcional)').fill('(19) 99999-0000');
      await tabA.getByRole('button', { name: 'Salvar alterações' }).click();
      await expect(tabA.getByRole('status').filter({ hasText: 'Perfil salvo.' })).toBeVisible();
      await expect(tabA.getByText('(19) 99999-0000')).toBeVisible();
      await second.getByLabel('Telefone (opcional)').fill('(19) 98888-1111');
      await second.getByRole('button', { name: 'Salvar alterações' }).click();
      await expect(second.getByRole('alert').filter({ hasText: 'Este registro foi alterado por outra pessoa.' })).toBeVisible();
      await second.getByRole('button', { name: 'Desfazer e atualizar' }).click();
      await expect(second.getByText('(19) 99999-0000')).toBeVisible();
      // A blank name is refused by the browser (required); spaces only by the app.
      await tabA.getByRole('button', { name: 'Editar perfil' }).click();
      await tabA.getByLabel('Nome completo').fill('   ');
      await tabA.getByRole('button', { name: 'Salvar alterações' }).click();
      await expect(tabA.getByText('Confira este campo e seu limite de caracteres.')).toBeVisible();
      await tabA.getByRole('button', { name: 'Não salvar', exact: true }).click();
    } finally { expect(student.issues).toEqual([]); await student.close(); }
  });

  test('notificações: ligar/desligar lembrete por e-mail persiste', async ({ browser }) => {
    const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
    try {
      await page.goto('/aluno/perfil');
      const toggle = page.getByRole('switch', { name: /Lembrete.*e-mail/i });
      await expect(toggle).toBeChecked();
      const saved = page.waitForResponse(response => response.url().endsWith('/api/v1/me/notifications') && response.request().method() === 'PATCH');
      await toggle.click(); expect((await saved).status()).toBe(200);
      await expect(toggle).not.toBeChecked();
      await page.reload(); await expect(page.getByRole('switch', { name: /Lembrete.*e-mail/i })).not.toBeChecked();
      const again = page.waitForResponse(response => response.url().endsWith('/api/v1/me/notifications') && response.request().method() === 'PATCH');
      await page.getByRole('switch', { name: /Lembrete.*e-mail/i }).click(); expect((await again).status()).toBe(200);
      await expect(page.getByRole('status').filter({ hasText: 'Lembretes por e-mail ligados.' })).toBeVisible();
      await expect(page.getByRole('switch', { name: /Lembrete.*e-mail/i })).toBeChecked();
      await page.reload(); await expect(page.getByRole('switch', { name: /Lembrete.*e-mail/i })).toBeChecked();
    } finally { expect(student.issues).toEqual([]); await student.close(); }
  });

  test('sair com intenção pendente limpa a intenção e bloqueia as páginas privadas', async ({ browser }) => {
    const student = await signedIn(browser, 'student', MOBILE); const page = student.page;
    try {
      await page.goto(`/aluno/aulas/${state.sessionId}`);
      await page.getByRole('radio', { name: /TEST-B03/ }).check();
      await page.route('**/api/v1/reservations', route => route.request().method() === 'POST' ? route.abort('failed') : route.continue());
      await page.getByRole('button', { name: 'Confirmar reserva', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Verifique sua reserva' })).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem('studio:intents:v1'))).toContain(state.sessionId);
      await page.unroute('**/api/v1/reservations');
      await page.getByRole('link', { name: 'Perfil' }).first().click();
      await page.getByRole('button', { name: 'Sair da conta' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Sair', exact: true }).click();
      await expect(page).toHaveURL(/\/entrar$/);
      expect(await page.evaluate(() => sessionStorage.getItem('studio:intents:v1'))).toBeNull();
      await page.goto('/aluno/reservas'); await expect(page).toHaveURL(/\/entrar\?returnTo=%2Faluno%2Freservas$/);
      await page.goBack(); await expect(page).toHaveURL(/\/entrar/);
    } finally { await forgetLogins(); expect(student.issues).toEqual([]); await student.close(); }
  });
});
