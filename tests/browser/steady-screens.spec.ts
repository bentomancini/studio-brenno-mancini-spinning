// Nothing a person can tap may move by itself after it is on the screen: late
// blocks above a button make people with little practice tap the wrong thing.
// Every request is delayed by a different amount, as on a slow phone network.
import { test, expect, type Page } from '@playwright/test';
import { OPEN_POLICIES, actorHeaders, createSession, daysFromNow, harnessState, json, setBilling, setPolicies, signedIn } from './qa-helpers';

const PHONE = { width: 390, height: 844 }; const TABLET = { width: 820, height: 1180 }; const DESKTOP = { width: 1280, height: 900 };

async function slowNetwork(page: Page) {
  await page.route('**/api/**', async route => {
    let hash = 7; for (const char of new URL(route.request().url()).pathname) hash = (hash * 31 + char.charCodeAt(0)) % 9973;
    await new Promise(resolve => setTimeout(resolve, 100 + hash % 700)); await route.continue().catch(() => {});
  });
}
async function watchMoves(page: Page) {
  await page.addInitScript(() => {
    const state = window as unknown as { moves: string[] }; state.moves = []; const seen = new Map<Element, { x: number; y: number }>();
    const step = () => {
      for (const element of document.querySelectorAll('main a[href], main button, main input, main select, main textarea, main summary')) {
        const box = element.getBoundingClientRect();
        if (!box.width || box.top > innerHeight || box.bottom < 0 || !element.checkVisibility({ visibilityProperty: true })) { seen.delete(element); continue; }
        const now = { x: Math.round(box.left), y: Math.round(box.top + scrollY) }; const before = seen.get(element);
        if (before && (Math.abs(before.x - now.x) > 6 || Math.abs(before.y - now.y) > 6)) state.moves.push(`"${(element.getAttribute('aria-label') || element.textContent || element.id).trim().slice(0, 40)}" x${now.x - before.x} y${now.y - before.y}`);
        seen.set(element, now);
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
const settle = async (page: Page) => { await page.waitForLoadState('networkidle'); await expect(page.locator('.loading:visible, .skeleton-screen:visible')).toHaveCount(0); await page.waitForTimeout(400); };
const moves = (page: Page) => page.evaluate(() => (window as unknown as { moves: string[] }).moves.splice(0));

test('com internet lenta, nenhum botão se mexe depois de aparecer', async ({ browser }) => {
  test.setTimeout(360000);
  const state = await harnessState(); const setup = await signedIn(browser, 'admin'); const a = setup.page; await a.goto('/admin');
  const post = async (path: string, data: unknown, headers: Record<string, string> = {}) => (await json(await a.request.post(`/api/v1/${path}`, { headers: await actorHeaders(a, headers), data }))).data;
  const reserve = (sessionId: string, studentId: string, bikeId: string) => post('admin/reservations', { sessionId, studentId, bikeId }, { 'Idempotency-Key': crypto.randomUUID() });
  await setPolicies(a, OPEN_POLICIES); await setBilling(a, { pixKey: 'pix-qa@example.invalid', pixName: 'Studio QA', pixCity: 'Holambra' });
  const bikeIds: string[] = []; for (let i = 1; i <= 6; i++) bikeIds.push((await post('admin/bikes', { label: `S${i}` })).id);
  const students: string[] = []; for (const [i, fullName] of ['Zilda Teste', 'Ana Teste', 'Marcos Teste'].entries()) students.push((await post('admin/students', { fullName, contactEmail: `steady${i}@example.invalid`, phone: null })).id);
  const options = { title: 'Spinning', capacity: 6, bikeMode: 'required' as const, bikeIds };
  const running = await createSession(a, state, { ...options, startsAt: new Date(Date.now() - 5 * 60000) });
  const open = await createSession(a, state, { ...options, startsAt: daysFromNow(1, 7) }); const mine = await createSession(a, state, { ...options, startsAt: daysFromNow(2, 7) });
  for (const [i, id] of students.entries()) await reserve(running.id, id, bikeIds[i]);
  await reserve(mine.id, state.studentId, bikeIds[1]);
  const plan = await post('admin/plans', { name: 'Pacote QA', kind: 'credits', classCredits: 8, priceCents: 24000, durationDays: 30, active: true });
  const booker = await signedIn(browser, 'student'); await booker.page.goto('/aluno');
  await booker.page.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(booker.page), data: { planId: plan.id } }); await booker.close();

  const screens = {
    student: ['/aluno', '/aluno/agenda', `/aluno/aulas/${open.id}`, `/aluno/aulas/${mine.id}`, '/aluno/reservas', '/aluno/historico', '/aluno/planos', '/aluno/perfil'],
    admin: ['/admin', '/admin/agenda', '/admin/aulas/nova', `/admin/aulas/${running.id}`, '/admin/presencas', '/admin/reservas', '/admin/pagamentos', '/admin/alunos', `/admin/alunos/${students[0]}`, '/admin/instrutores', '/admin/bicicletas', '/admin/configuracoes', '/admin/relatorios'],
  };
  const problems: string[] = [];
  for (const viewport of [PHONE, TABLET, DESKTOP]) for (const role of ['student', 'admin'] as const) {
    const actor = await signedIn(browser, role, viewport); const { page } = actor;
    await slowNetwork(page); await watchMoves(page);
    // A payment to check shows a block above the tabs of Pagamentos.
    await page.route('**/api/v1/admin/payments/reviews', async route => {
      await new Promise(resolve => setTimeout(resolve, 900));
      await route.fulfill({ json: { data: { items: [{ id: 'evt_steady', outcome: 'paid_twice', event: 'PAYMENT_RECEIVED', paidCents: 24000, paymentStatus: 'paid', amountCents: 24000, studentId: students[0], studentName: 'Zilda Teste', planName: 'Pacote QA', reference: 'SBMTESTE', receivedAt: new Date().toISOString() }] } } }).catch(() => {});
    });
    try {
      for (const path of screens[role]) { await page.goto(path); await settle(page); for (const move of await moves(page)) problems.push(`${viewport.width} ${path}: ${move}`); }
      if (role === 'admin') {
        // Coming back to the app refreshes the list in place.
        await page.goto('/admin/bicicletas'); await settle(page); await moves(page);
        await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await settle(page);
        for (const move of await moves(page)) problems.push(`${viewport.width} voltar ao app: ${move}`);
        await page.goto('/admin/pagamentos'); await page.getByRole('tab', { name: 'Planos e Pix' }).click(); await settle(page);
        for (const move of await moves(page)) problems.push(`${viewport.width} Planos e Pix: ${move}`);
        // Two taps in a row on the roster: the second name must be where it was.
        await page.goto('/admin/presencas'); await page.locator('#attendance-session').selectOption(running.id); await settle(page); await moves(page);
        for (const name of ['Ana Teste', 'Marcos Teste']) {
          const mark = page.getByRole('group', { name: `Presença de ${name}` }).getByRole('button', { name: viewport === PHONE ? 'Veio' : 'Faltou' });
          await mark.click(); await expect(mark).toHaveAttribute('aria-pressed', 'true'); await settle(page);
          for (const move of await moves(page)) problems.push(`${viewport.width} presença de ${name}: ${move}`);
        }
      }
    } finally { await actor.close(); }
  }
  expect(problems).toEqual([]);
  await setup.close();
});
