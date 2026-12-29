// Day-to-day use with the Studio's real week (five classes on weekdays, four on weekends), which the
// other tests do not have: the next class comes first, the class going on now is chosen in "Presenças",
// a slip of the mouse does not throw away what was typed, and names are found without accents.
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, OPEN_POLICIES, SAFARI, actorHeaders, createSession, daysFromNow, harnessState, json, setPolicies, signedIn } from './qa-helpers';

const TOUCH = { hasTouch: true, isMobile: true }; const IPAD = { width: 820, height: 1180 };
const DAYS = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];
type Item = { id: string; title: string; startsAt: string; endsAt: string };
function twoWeeks(monday: string) {
  const items: Item[] = [];
  for (let day = 0; day < 14; day++) for (const hour of day % 7 < 5 ? [6, 7, 17, 18, 19] : [7, 8, 9, 10]) {
    const start = Date.parse(`${monday}T00:00:00-03:00`) + (day * 24 + hour) * 3600000;
    items.push({ id: `00000000-0000-4000-8000-${String(day * 100 + hour).padStart(12, '0')}`, title: `${DAYS[day % 7]} ${hour}h`, startsAt: new Date(start).toISOString(), endsAt: new Date(start + 45 * 60000).toISOString() });
  }
  return items;
}
/** The API answers with the real week, and the device's clock says `now`. */
async function realWeek(page: Page, now: string, { mine = '' } = {}) {
  const admin = (await page.request.get('/api/v1/admin/sessions')).ok(); const { items: [sample] } = (await json(await page.request.get(`/api/v1/${admin ? 'admin/' : ''}sessions`))).data;
  await page.clock.setFixedTime(new Date(now)); const all = twoWeeks('2027-03-01');
  await page.route(/\/api\/v1\/(admin\/)?sessions\?/, route => {
    const query = new URL(route.request().url()).searchParams; const limit = Number(query.get('limit') ?? 30); const offset = Number(query.get('offset') ?? 0);
    const items = all.filter(item => (!query.get('from') || item.startsAt >= query.get('from')!) && (!query.get('to') || item.startsAt < query.get('to')!)).slice(offset, offset + limit).map(item => {
      const over = Date.parse(item.startsAt) <= Date.parse(now);
      return { ...sample, ...item, durationMinutes: 45, availability: 7, capacity: 10, myReservation: item.title === mine ? { id: item.id, status: 'confirmed', version: 1 } : null, allowedActions: { ...sample.allowedActions, reserve: !over, reasonCode: over ? 'SESSION_NOT_BOOKABLE' : null } };
    });
    return route.fulfill({ json: { data: { items, limit, offset } } });
  });
}
const titles = (page: Page) => page.locator('main article h3').allTextContents();

test('Presenças abre na aula de agora', async ({ browser }) => {
  test.setTimeout(120000); const admin = await signedIn(browser, 'admin', IPAD, TOUCH); const { page } = admin; await page.goto('/admin');
  for (const [now, expected] of [
    ['2027-03-04T05:30', 'Quinta-feira 6h'], ['2027-03-04T06:10', 'Quinta-feira 6h'], ['2027-03-04T12:00', 'Quinta-feira 7h'],
    ['2027-03-04T18:05', 'Quinta-feira 18h'], ['2027-03-04T23:30', 'Quinta-feira 19h'], ['2027-03-15T09:00', 'Domingo 10h'],
  ]) {
    await page.unroute(/\/api\/v1\/(admin\/)?sessions\?/); await realWeek(page, `${now}:00-03:00`); await page.goto('/admin/presencas');
    await expect(page.getByLabel('Qual aula?').locator('option:checked'), now).toContainText(expected);
  }
  await admin.close();
});

for (const [name, viewport, touch] of [['computador', DESKTOP, {}], ['iPad', IPAD, TOUCH], ['iPad deitado', { width: 1180, height: 820 }, TOUCH], ['celular', MOBILE, TOUCH]] as const) test(`agenda do aluno: a próxima aula vem primeiro (${name})`, async ({ browser }) => {
  test.setTimeout(90000); const student = await signedIn(browser, 'student', viewport, touch); const { page } = student; await page.goto('/aluno'); await realWeek(page, '2027-03-04T18:05:00-03:00', { mine: 'Quinta-feira 18h' });
  await page.goto('/aluno/agenda'); const toggle = page.getByRole('button', { name: /aulas que já começaram/ });
  // The student's own class, going on now, stays; the others that started are behind the button.
  await expect(toggle).toHaveText(/^Mostrar as \d+ aulas que já começaram$/); expect((await titles(page)).slice(0, 2)).toEqual(['Quinta-feira 18h', 'Quinta-feira 19h']);
  const next = page.locator('main article').filter({ hasText: 'Quinta-feira 19h' }).getByRole('link', { name: 'Reservar', exact: true });
  expect((await next.boundingBox())!.y, 'a próxima aula aparece logo').toBeLessThan(viewport.height * 1.35);
  const hidden = Number((await toggle.textContent())!.match(/\d+/)![0]); const before = (await titles(page)).length;
  await toggle.click(); await expect(toggle).toHaveText(`Esconder as ${hidden} aulas que já começaram`); expect((await titles(page)).length).toBe(before + hidden);
  await toggle.click(); await expect(toggle).toHaveText(/^Mostrar/); expect((await titles(page)).length).toBe(before);
  await student.close();
});

test('agenda: num dia em que tudo já passou, as aulas continuam à vista', async ({ browser }) => {
  test.setTimeout(90000); const student = await signedIn(browser, 'student', MOBILE, TOUCH); const { page } = student; await page.goto('/aluno'); await realWeek(page, '2027-03-04T21:00:00-03:00');
  await page.goto('/aluno/agenda'); await expect(page.locator('main article')).toHaveCount(5); await expect(page.getByRole('button', { name: /que já começ/ })).toHaveCount(0); await student.close();
  // For the teacher a class is over when it ends: the one going on now is the most important of all.
  const admin = await signedIn(browser, 'admin', DESKTOP); await admin.page.goto('/admin'); await realWeek(admin.page, '2027-03-04T18:05:00-03:00'); await admin.page.goto('/admin/agenda');
  await expect(admin.page.getByRole('button', { name: /^Mostrar as 18 aulas que já terminaram$/ })).toBeVisible(); expect((await titles(admin.page))[0]).toBe('Quinta-feira 18h'); await admin.close();
});

test('celular: durante a última aula do dia a agenda fica nela; depois, vai para a próxima', async ({ browser }) => {
  test.setTimeout(120000); const chosen = (page: Page) => page.locator('main button[aria-pressed=true]').filter({ hasText: /^\D+\d{2}$/ });
  for (const [role, mine, now, day, first] of [
    ['admin', '', '2027-03-04T19:05', '04', 'Quinta-feira 19h'], ['admin', '', '2027-03-04T19:50', '05', 'Sexta-feira 6h'],
    ['student', 'Quinta-feira 19h', '2027-03-04T19:05', '04', 'Quinta-feira 19h'], ['student', '', '2027-03-04T19:05', '05', 'Sexta-feira 6h'],
  ] as const) {
    const actor = await signedIn(browser, role, MOBILE, TOUCH); const { page } = actor; await page.goto(role === 'admin' ? '/admin' : '/aluno'); await realWeek(page, `${now}:00-03:00`, { mine });
    await page.goto(role === 'admin' ? '/admin/agenda' : '/aluno/agenda'); await expect(chosen(page), `${role} ${now}`).toContainText(day);
    await expect(page.locator('main article h3').first(), `${role} ${now}`).toHaveText(first); await actor.close();
  }
});
test('reservar para aluno: oferece as próximas duas semanas, na ficha e no início', async ({ browser }) => {
  test.setTimeout(90000); const { studentId } = await harnessState(); const admin = await signedIn(browser, 'admin', DESKTOP); const { page } = admin; await page.goto('/admin'); await realWeek(page, '2027-03-01T05:00:00-03:00');
  for (const path of [`/admin/alunos/${studentId}`, '/admin']) {
    await page.goto(path); await page.getByRole('button', { name: 'Reservar para aluno' }).first().click();
    await expect(page.getByRole('dialog').getByLabel('Qual aula?').locator('option'), path).toHaveCount(67); // 66 classes and "Selecione".
  }
  await admin.close();
});

test('computador: um escorregão do mouse não apaga o que foi digitado', async ({ browser }) => {
  test.setTimeout(120000); const admin = await signedIn(browser, 'admin', { width: 1366, height: 641 }); const { page } = admin; await page.goto('/admin/alunos');
  const open = page.getByRole('button', { name: 'Adicionar aluno' }); const dialog = page.getByRole('dialog'); const name = dialog.getByLabel('Nome completo');
  const asked: string[] = []; let answer = false; page.on('dialog', async question => { asked.push(question.message()); await (answer ? question.accept() : question.dismiss()); });
  // Nothing typed: a click outside closes, as always.
  await open.click(); await expect(dialog).toBeVisible(); await page.mouse.click(40, 300); await expect(dialog).toHaveCount(0);
  // Selecting the text with the mouse and letting go outside the window.
  await open.click(); await name.fill('Maria Aparecida'); const box = (await name.boundingBox())!;
  await page.mouse.move(box.x + 120, box.y + 20); await page.mouse.down(); await page.mouse.move(box.x - 150, box.y + 20, { steps: 6 }); await page.mouse.up(); await expect(name).toHaveValue('Maria Aparecida');
  await page.mouse.click(40, 300); await expect(name).toHaveValue('Maria Aparecida'); expect(asked).toEqual([]);
  // Esc asks. Refusing keeps the window, also the second time in a row, when Chrome closes it by force.
  for (let time = 1; time <= 3; time++) { await page.keyboard.press('Escape'); await expect.poll(() => asked.length).toBe(time); await expect(dialog).toBeVisible(); await expect(name).toHaveValue('Maria Aparecida'); }
  answer = true; await page.keyboard.press('Escape'); await expect.poll(() => asked.length).toBe(4); await expect(dialog).toHaveCount(0);
  await open.click(); await expect(name).toHaveValue(''); await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0); expect(asked).toHaveLength(4); // Nothing typed, nothing asked.
  // The wheel over a number field scrolls the page, it does not change the number.
  await page.goto('/admin/aulas/nova'); const seats = page.getByLabel('Quantas vagas?'); await expect(seats).not.toHaveValue(''); const before = await seats.inputValue();
  await seats.click(); await page.mouse.wheel(0, 120); await page.waitForTimeout(250); await expect(seats).toHaveValue(before);
  await admin.close();
});

test('buscar sem acento encontra o aluno, e a página não rola atrás da janela', async ({ browser }) => {
  test.setTimeout(120000); const admin = await signedIn(browser, 'admin', DESKTOP); const { page } = admin; await page.goto('/admin');
  for (const fullName of ['João Pedro', 'Antônio Conceição', 'Bia', 'Caio', 'Dora', 'Eva', 'Fábio', 'Gil']) await json(await page.request.post('/api/v1/admin/students', { headers: await actorHeaders(page), data: { fullName } }));
  await page.goto('/admin/alunos'); const names = page.locator('main article h2');
  for (const [term, expected] of [['joao', 'João Pedro'], ['CONCEICAO', 'Antônio Conceição'], ['fábio', 'Fábio']]) { await page.getByLabel(/Buscar aluno/).fill(term); await expect(names, term).toHaveText([expected]); }
  await page.getByLabel(/Buscar aluno/).fill('');  await expect(names.nth(5)).toBeVisible();
  await page.getByRole('button', { name: 'Arquivar' }).first().click(); await expect(page.getByRole('dialog')).toBeVisible();
  await page.mouse.move(60, 400); await page.mouse.wheel(0, 400); await page.waitForTimeout(300); expect(await page.evaluate(() => scrollY)).toBe(0); await page.keyboard.press('Escape');
  await page.goto('/admin/pagamentos'); await page.getByRole('button', { name: /^Todos/ }).click(); await page.getByLabel('Buscar aluno').fill('joao'); await expect(names).toHaveText(['João Pedro']);
  await page.getByRole('button', { name: /Registrar pagamento/ }).first().click(); await page.getByRole('dialog').getByLabel('Aluno').fill('antonio'); await expect(page.getByRole('dialog').getByRole('listitem')).toHaveText([/Antônio Conceição/]);
  await admin.close();
});

// The test browser hides the scrollbars; a Windows computer shows them and they take 15px of the page.
test('computador com barra de rolagem: abrir uma janela não desloca a página', async ({ playwright }) => {
  test.skip(SAFARI, 'só o Chromium mostra a barra de rolagem aqui'); test.setTimeout(120000);
  const browser = await playwright.chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
  try {
    // A student screen: it is centered, so any change of the page's width moves it (the admin's hangs on the side menu).
    const student = await signedIn(browser, 'student', { width: 1366, height: 641 }); const { page } = student;
    const measure = () => page.evaluate(() => ({ x: document.querySelector('main h1')!.getBoundingClientRect().x, bar: innerWidth - document.documentElement.clientWidth }));
    for (const [height, bar] of [[4000, false], [400, true]] as const) { // The same page, first too short to scroll and then with a scrollbar.
      await page.setViewportSize({ width: 1366, height }); await page.goto('/aluno/perfil'); const leave = page.locator('main').getByRole('button', { name: 'Sair da conta' }); await expect(leave).toBeVisible(); await page.waitForLoadState('networkidle'); const before = await measure(); expect(before.bar > 0, `barra com ${height}px`).toBe(bar);
      await leave.click(); await expect(page.getByRole('dialog')).toBeVisible(); expect((await measure()).x, `com ${height}px`).toBe(before.x);
      await page.keyboard.press('Escape'); await expect(page.getByRole('dialog')).toHaveCount(0); expect(await measure()).toEqual(before);
    }
    await student.close();
  } finally { await browser.close(); }
});

// Two windows side by side on a computer, or an iPad with a split screen: the site loses the focus all the time.
for (const [name, viewport, touch] of [['computador', { width: 960, height: 900 }, {}], ['iPad dividido', { width: 678, height: 1024 }, TOUCH]] as const) test(`ir para outra janela e voltar: a tela não muda e o primeiro toque funciona (${name})`, async ({ browser }) => {
  test.setTimeout(120000); const away = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('blur'))); const back = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const slowCheck = (page: Page) => page.route('**/api/v1/session', async route => { await new Promise(resolve => setTimeout(resolve, 500)); await route.continue().catch(() => {}); });
  const warning = 'Não conseguimos confirmar sua conta agora'; const state = await harnessState();
  const admin = await signedIn(browser, 'admin', viewport, touch); await admin.page.goto('/admin/alunos'); await setPolicies(admin.page, OPEN_POLICIES);
  const add = admin.page.getByRole('button', { name: 'Adicionar aluno' }); await expect(add).toBeEnabled(); await admin.page.waitForLoadState('networkidle'); const before = (await add.boundingBox())!;
  await slowCheck(admin.page); await away(admin.page); await admin.page.waitForTimeout(200);
  await expect(admin.page.getByText(warning)).toHaveCount(0); await expect(add).toBeEnabled(); expect(await add.boundingBox()).toEqual(before);
  // The browser gives the focus back and then the click, in the same touch.
  await admin.page.mouse.move(before.x + before.width / 2, before.y + before.height / 2); await back(admin.page); await admin.page.mouse.down(); await admin.page.waitForTimeout(80); await admin.page.mouse.up();
  await expect(admin.page.getByRole('dialog')).toBeVisible(); await expect(admin.page.getByText(warning)).toHaveCount(0);
  const [first, second] = [3, 4].map(days => ({ title: `Janela ${name} ${days}`, startsAt: daysFromNow(days, 15 + (touch === TOUCH ? 3 : 0)), capacity: 1, bikeMode: 'required' as const, bikeIds: [state.bikeIds[0]] }));
  const booked = await createSession(admin.page, state, first); const refused = await createSession(admin.page, state, second); await admin.close();
  // A booking made on the way back waits for the check, goes out once and is confirmed.
  const student = await signedIn(browser, 'student', viewport, touch); const { page } = student; const order: string[] = [];
  page.on('response', response => { const { pathname } = new URL(response.url()); if (/\/(session|reservations)$/.test(pathname)) order.push(`${response.request().method()} ${pathname.split('/').pop()} ${response.status()}`); });
  const confirm = page.getByRole('button', { name: 'Confirmar reserva', exact: true }); const choose = async (id: string) => { await page.goto(`/aluno/aulas/${id}`); await page.getByRole('radio').first().check({ force: true }); await expect(confirm).toBeEnabled(); await page.waitForLoadState('networkidle'); };
  await choose(booked.id); await slowCheck(page); await away(page); order.length = 0; await back(page); await confirm.click();
  await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible(); expect(order.filter(line => line.startsWith('POST'))).toEqual(['POST reservations 200']); expect(order.indexOf('GET session 200')).toBeLessThan(order.indexOf('POST reservations 200')); expect(order[0]).toBe('GET session 200');
  // The account could not be confirmed: nothing is sent, the person is told, and no booking is left "to be checked".
  await page.unroute('**/api/v1/session'); await choose(refused.id);
  await page.route('**/api/v1/session', async route => { await new Promise(resolve => setTimeout(resolve, 500)); await route.fulfill({ status: 503, json: { error: { code: 'SERVICE_UNAVAILABLE', message: 'x', requestId: 'x' } } }); });
  await away(page); order.length = 0; await back(page); await confirm.click(); await expect(page.getByText(warning)).toBeVisible(); await expect(page.locator('.unresolved')).toHaveCount(0); await expect(confirm).toBeDisabled(); expect(order.filter(line => line.startsWith('POST'))).toEqual([]);
  await page.unroute('**/api/v1/session'); await page.getByRole('region', { name: 'Verificação da conta' }).getByRole('button', { name: 'Tentar de novo' }).click(); await expect(page.getByText(warning)).toHaveCount(0); await confirm.click(); await expect(page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
  await student.close();
});

test('alinhamento: seletor de presenças na margem e botões dos planos na mesma altura', async ({ browser }) => {
  test.setTimeout(90000); const admin = await signedIn(browser, 'admin', { width: 683, height: 800 }); const { page } = admin; await page.goto('/admin/presencas');
  const left = async (selector: string) => Math.round((await page.locator(selector).first().boundingBox())!.x);
  await expect(page.locator('#attendance-session')).toBeVisible(); expect(await left('#attendance-session')).toBe(await left('main h1'));
  for (const [name, description] of [['Pacote curto', null], ['Pacote com descrição', 'Para quem pedala duas vezes por semana e quer liberdade de horário.']]) await json(await page.request.post('/api/v1/admin/plans', { headers: await actorHeaders(page), data: { name, description, kind: 'credits', classCredits: 5, priceCents: 10000, durationDays: 30, active: true } }));
  await admin.close(); const student = await signedIn(browser, 'student', DESKTOP); await student.page.goto('/aluno/planos');
  const cards = student.page.locator('main article').filter({ has: student.page.getByRole('button', { name: 'Escolher plano' }) }); await expect(cards.nth(1)).toBeVisible();
  const boxes = await cards.evaluateAll(list => list.map(card => ({ top: Math.round(card.getBoundingClientRect().top), button: Math.round(card.querySelector('button')!.getBoundingClientRect().bottom), space: Math.round(card.querySelector('button')!.getBoundingClientRect().top - card.querySelector('p:last-of-type')!.getBoundingClientRect().bottom) })));
  for (const box of boxes) { expect(box.space, 'respiro acima do botão').toBeGreaterThanOrEqual(14); expect(boxes.filter(other => other.top === box.top).every(other => Math.abs(other.button - box.button) <= 1)).toBe(true); }
  await student.close();
});
