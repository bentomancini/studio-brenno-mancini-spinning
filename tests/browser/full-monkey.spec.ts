// Somebody who does not know the app: taps anything, types anything, goes back in the middle.
// Whatever they do, no screen may break, go blank or answer with an internal error.
// The number ("sorteio") is in the failure message: MONKEY_SEED repeats a run; MONKEY_STEPS makes it longer.
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, OPEN_POLICIES, SAFARI, actorHeaders, createSession, daysFromNow, forgetLogins, harnessState, json, setBilling, setPolicies, signedIn } from './qa-helpers';
import { APP, freshBrowser, mailTo, newStudent, openMailLink, secrets, signUp } from './full-helpers';

const seed = Number(process.env.MONKEY_SEED ?? Math.floor(Math.random() * 1e9)); const STEPS = Number(process.env.MONKEY_STEPS ?? 160);
const IPAD = { width: 820, height: 1180 };
type Who = 'student' | 'admin' | 'teacher';
const SCREENS: Record<Who, string[]> = {
  student: ['/aluno', '/aluno/agenda', '/aluno/planos', '/aluno/reservas', '/aluno/historico', '/aluno/perfil', '/regras'],
  admin: ['/admin', '/admin/agenda', '/admin/alunos', '/admin/aulas/nova', '/admin/bicicletas', '/admin/configuracoes', '/admin/instrutores', '/admin/pagamentos', '/admin/presencas', '/admin/relatorios', '/admin/reservas'],
  // Also what is closed to a teacher: it must answer with a page, never break.
  teacher: ['/admin', '/admin/agenda', '/admin/alunos', '/admin/aulas/nova', '/admin/bicicletas', '/admin/instrutores', '/admin/presencas', '/admin/reservas', '/admin/pagamentos', '/admin/configuracoes', '/admin/relatorios', '/aluno/planos'],
};
const TEACHER = { name: 'Professor Acaso', email: 'professor-teste@example.invalid', password: 'senha-de-teste-123' }; // Listed by harness.mts.
const NASTY = ['', ' ', '0', '-1', '999999999999', '1,5', 'R$ 10,00', 'ção ãé 🚴‍♀️🚴', '<img src=x onerror="document.title=\'HACK\'">', "'; drop table students; --", '../../etc/passwd', '%00%0a', 'a'.repeat(3000), '٣٤', 'null', '{{7*7}}', '2026-02-31', 'fulano@', 'x@example.invalid', 'convidada-acaso@example.invalid'];

// 503 is right only when an outside service is off; the generic code means a failure of ours.
const OUTSIDE = /PUSH_UNCONFIGURED|PAYMENT_PROVIDER_|INVITATION_PROVIDER_FAILED/;
function dice(start: number) { let state = start % 4294967296; const next = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; }; return { next, pick: <T>(list: T[]) => list[Math.floor(next() * list.length)] }; }

async function monkey(page: Page, role: Who, random: ReturnType<typeof dice>, steps: number) {
  const trail: string[] = []; const problems: string[] = []; const note = (text: string) => problems.push(`${text}\n    caminho: ${trail.slice(-8).join(' > ')}`);
  page.on('response', async response => { if (response.status() < 500) return; const text = await response.text().catch(() => ''); if (!OUTSIDE.test(text)) note(`HTTP ${response.status()} ${response.request().method()} ${new URL(response.url()).pathname} ${text.slice(0, 120)}`); });
  // Safari calls a request cancelled by leaving the page an "access control" error.
  page.on('pageerror', error => { if (!(SAFARI && /due to access control checks/.test(error.message))) note(`erro na tela: ${error.message.slice(0, 200)}`); });
  // Nothing leaves this computer: payment pages, WhatsApp, Instagram and calendars are not opened.
  await page.context().route(url => url.hostname !== '127.0.0.1', route => route.abort());
  page.on('dialog', dialog => { void (dialog.type() === 'beforeunload' || random.next() < .5 ? dialog.accept() : dialog.dismiss()).catch(() => {}); });
  const open = async (path: string) => { trail.push(path); await page.goto(path, { timeout: 15000 }).catch(() => {}); };
  await open(SCREENS[role][0]);
  for (let step = 0; step < steps; step++) {
    const chance = random.next();
    if (chance < .1) { await open(random.pick(SCREENS[role])); }
    else if (chance < .14) { trail.push('voltar'); await page.goBack({ timeout: 5000 }).catch(() => {}); }
    else if (chance < .17) { trail.push('recarregar'); await page.reload({ timeout: 15000 }).catch(() => {}); }
    else if (chance < .2) { trail.push('Esc'); await page.keyboard.press('Escape'); }
    else {
      // Only what a person can see and reach, never "Sair" and never another site.
      const dialog = page.locator('dialog[open], [role=dialog]').last(); const scope = await dialog.isVisible().catch(() => false) ? dialog : page.locator('body');
      const targets = scope.locator('button:visible, a[href^="/"]:visible, input:visible, select:visible, textarea:visible, summary:visible, [role=tab]:visible, label:visible:has(input)');
      const total = await targets.count().catch(() => 0); if (!total) { await page.waitForTimeout(150); if (!page.url().startsWith('http://127.0.0.1')) await open(SCREENS[role][0]); continue; }
      const target = targets.nth(Math.floor(random.next() * total));
      const info = await target.evaluate(element => ({ tag: element.tagName, type: (element as HTMLInputElement).type ?? '', disabled: !!(element as HTMLButtonElement).disabled, text: (element.getAttribute('aria-label') || element.textContent || element.getAttribute('name') || '').trim().slice(0, 40) }), undefined, { timeout: 1500 }).catch(() => null);
      if (!info || info.disabled || /^sair|encerrar sess|sair de/i.test(info.text)) continue;
      trail.push(`${info.tag.toLowerCase()} "${info.text}"`);
      if (info.tag === 'SELECT') { const options = await target.locator('option').count().catch(() => 0); if (options) await target.selectOption({ index: Math.floor(random.next() * options) }, { timeout: 1500 }).catch(() => {}); }
      else if (info.tag === 'TEXTAREA' || (info.tag === 'INPUT' && !['checkbox', 'radio', 'submit', 'button', 'file', 'range', 'color'].includes(info.type))) {
        const value = random.pick(NASTY); trail.push(`digitou "${value.slice(0, 20)}"`);
        if (['date', 'time', 'datetime-local', 'number', 'month'].includes(info.type)) { await target.click({ timeout: 1500 }).catch(() => {}); await page.keyboard.type(random.pick(['0', '31129999', '-5', '000000', '99999', '29022027', '12122027', '0101202612'])).catch(() => {}); }
        else await target.fill(value, { timeout: 1500 }).catch(() => {});
        if (random.next() < .25) await page.keyboard.press('Enter');
      } else {
        // Impatient people tap twice.
        await (random.next() < .25 ? target.dblclick({ timeout: 1500 }) : target.click({ timeout: 1500 })).catch(() => {});
      }
    }
    await page.waitForTimeout(60);
    if (page.url() === 'about:blank' || page.url().startsWith('chrome-error:')) { await open(SCREENS[role][0]); continue; } // Went back past the first page.
    if (!page.url().startsWith('http://127.0.0.1')) { note(`saiu do site: ${page.url()}`); await open(SCREENS[role][0]); continue; }
    // The public pages have an "Entrar" link: fine, as long as the person is still signed in.
    if (/\/(entrar|cadastro|recuperar-senha)/.test(page.url())) { await open(SCREENS[role][0]); if (page.url().includes('/entrar')) { note('perdeu a sessão'); return { problems, trail, lost: true }; } continue; }
    const blocked = () => page.url().startsWith('chrome-error:'); // Left for a payment page, which is not opened here.
    if (step % 5 === 4) {
      const healthy = async () => page.evaluate(() => { const text = document.body?.innerText.trim() ?? ''; return { empty: text.length < 20, crash: /application error|internal server error|unhandled|this page could not/i.test(text), leak: /\bundefined\b|\bNaN\b|\[object Object\]|Invalid Date/.exec(text)?.[0] ?? null, hacked: document.title === 'HACK', main: !!document.querySelector('main')?.textContent?.trim() }; }).catch(() => null);
      let state = await healthy(); for (let wait = 0; wait < 20 && !blocked() && (!state || state.empty || !state.main); wait++) { await page.waitForTimeout(250); state = await healthy(); }
      if (blocked()) { await open(SCREENS[role][0]); continue; }
      if (!state || state.empty || !state.main) note(`tela em branco em ${page.url()}`);
      if (state?.crash) note(`tela de erro em ${page.url()}`);
      if (state?.leak) note(`texto quebrado "${state.leak}" em ${page.url()}`);
      if (state?.hacked) note('texto digitado virou código');
    }
  }
  return { problems, trail, lost: false };
}

for (const [role, name, viewport] of [['student', 'aluno no celular', MOBILE], ['admin', 'admin no iPad', IPAD], ['admin', 'admin no celular', MOBILE], ['admin', 'admin no computador', DESKTOP], ['teacher', 'professor no celular', MOBILE]] as const) {
  test(`toques e textos ao acaso: ${name}`, async ({ browser }) => {
    test.setTimeout(600000);
    const state = await harnessState(); const admin = await signedIn(browser, 'admin', DESKTOP); await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES); await setBilling(admin.page, { pixKey: 'monkey@example.invalid', pixName: 'Monkey', pixCity: 'Holambra', requirePlan: false });
    await createSession(admin.page, state, { title: `TEST ${name}`.slice(0, 60), startsAt: daysFromNow(2, 6 + viewport.width % 9), capacity: 3 }).catch(() => {}); // The previous round may have changed the bikes.
    const enter = async () => { const session = await freshBrowser(browser, viewport); await signUp(session.page, TEACHER); await openMailLink(session.page, await mailTo(TEACHER.email, 'signup')); await expect(session.page).toHaveURL(/\/admin$/); return session; };
    const person = role === 'admin' ? admin : role === 'teacher' ? await enter() : await signedIn(browser, role, viewport); await person.page.setViewportSize(viewport);
    if (role === 'student') { // With a pack to share and somebody to receive, so that the taps also find those windows.
      await (await newStudent(browser, 'Convidada Acaso', MOBILE)).close(); const plans = (await json(await admin.page.request.get('/api/v1/admin/billing'))).data.plans as { id: string; name: string }[];
      for (let pack = 0; pack < 2; pack++) await json(await admin.page.request.post('/api/v1/admin/payments', { headers: await actorHeaders(admin.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId: state.studentId, planId: plans.find(plan => plan.name === 'Pacote de 20 aulas')!.id, method: 'pix' } }));
    }
    try {
      const { problems, lost } = await monkey(person.page, role, dice(seed + viewport.width), STEPS);
      expect(problems, `sorteio ${seed}`).toEqual([]); expect(lost).toBe(false);
      // After all that, every screen still opens.
      for (const path of SCREENS[role]) { await person.page.goto(path); await expect(person.page.locator('main h1').first(), path).toBeVisible(); }
    } finally { await person.close(); if (person !== admin) await admin.close(); }
  });
}

test('pedidos malformados em todas as rotas: nunca um erro interno', async ({ browser }) => {
  test.setTimeout(300000); const random = dice(seed); const state = await harnessState();
  // The random taps above may have archived the student, which (rightly) ends every session: restore and sign in again.
  await forgetLogins(); const admin = await signedIn(browser, 'admin', DESKTOP); await admin.page.goto('/admin');
  const { data: person } = await json(await admin.page.request.get(`/api/v1/admin/students/${state.studentId}`));
  if (person.archivedAt) await json(await admin.page.request.patch(`/api/v1/admin/students/${state.studentId}`, { headers: await actorHeaders(admin.page, { 'If-Match': `"${person.version}"` }), data: { restore: true } }));
  const student = await signedIn(browser, 'student', MOBILE); await student.page.goto('/aluno');
  const ID = state.sessionId; const ids = [ID, 'x', '00000000-0000-0000-0000-000000000000', '%27', '..%2f..', '1e999'];
  const paths = ['me', 'me/billing', 'me/billing/checkout', 'me/billing/asaas', 'me/billing/asaas-pix', 'me/billing/asaas-checkout', 'me/billing/payments/ID/cancel', 'me/credits/share', 'me/credits/ID/take-back', 'me/reservations', 'me/operations/ID', 'me/export', 'me/terms', 'me/notifications', 'me/notifications/push', 'me/notifications/push/remove',
    'session', 'sessions', 'sessions/ID', 'sessions/ID/bikes', 'sessions/ID/waitlist', 'sessions/ID/waitlist/leave', 'reservations', 'reservations/ID', 'reservations/ID/cancel', 'auth/login', 'auth/signup', 'auth/recovery', 'public/info', 'nada/disso',
    'admin/sessions', 'admin/sessions/ID', 'admin/sessions/ID/waitlist', 'admin/sessions/ID/message', 'admin/session-series', 'admin/students', 'admin/students/ID', 'admin/students/ID/invite', 'admin/students/ID/invite/cancel', 'admin/students/ID/anonymize', 'admin/bikes', 'admin/bikes/ID', 'admin/instructors', 'admin/instructors/ID',
    'admin/reservations', 'admin/reservations/ID', 'admin/reservations/ID/cancel', 'admin/reservations/ID/attendance', 'admin/attendance', 'admin/settings', 'admin/billing', 'admin/billing/installments', 'admin/billing/asaas-pix', 'admin/plans', 'admin/plans/ID', 'admin/memberships',
    'admin/payments', 'admin/payments/ID/confirm', 'admin/payments/ID/reject', 'admin/payments/ID/void', 'admin/payments/reviews', 'admin/payments/reviews/ID/resolve', 'admin/reports/month', 'admin/reports/export'];
  const values: unknown[] = [null, true, -1, 1e308, 0.1, '', 'x', 'a'.repeat(5000), '\u0000', [], [[]], {}, { a: 1 }, ID, '2026-02-31T99:00:00Z', '🚴'];
  const keys = ['sessionId', 'bikeId', 'planId', 'studentId', 'title', 'startsAt', 'endsAt', 'capacity', 'bikeIds', 'name', 'label', 'priceCents', 'policies', 'version', 'method', 'reason', 'fullName', 'status', 'unavailable', 'paymentId', 'email', 'credits', '__proto__', 'constructor'];
  const broken: string[] = []; let answered = 0;
  for (const person of [student, admin]) {
    const headers = await actorHeaders(person.page);
    for (const path of paths) for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) {
      const url = `/api/v1/${path.replace('ID', () => random.pick(ids))}${method === 'GET' ? `?${random.pick(['', 'limit=-1', 'limit=abc&offset=1e9', 'from=x&to=y', 'status=%00', 'history=talvez', 'a=1&a=2'])}` : ''}`;
      const raw = random.next(); const body = raw < .15 ? '{"a":' : raw < .25 ? '[]' : raw < .3 ? '' : JSON.stringify(Object.fromEntries(Array.from({ length: 1 + Math.floor(random.next() * 6) }, () => [random.pick(keys), random.pick(values)])));
      const response = await person.page.request.fetch(url, { method, maxRedirects: 0, headers: { ...headers, 'content-type': random.next() < .9 ? 'application/json' : 'text/plain', 'If-Match': random.pick(['"1"', '"x"', '*', '1', '"99999999999999999999"']), 'Idempotency-Key': random.pick([crypto.randomUUID(), 'x', '💥'.length ? 'a'.repeat(400) : '']) }, ...(method === 'GET' ? {} : { data: Buffer.from(body) }) });
      answered++; const text = await response.text();
      if (response.status() >= 500 && !OUTSIDE.test(text)) broken.push(`${response.status()} ${method} ${url.slice(0, 90)} ${body.slice(0, 160)} -> ${text.slice(0, 160)}`);
      if (/stack|at \w+ \(|app_private|plpgsql|syntax error/i.test(text)) broken.push(`mostrou detalhe interno: ${method} ${url.slice(0, 90)} -> ${text.slice(0, 200)}`);
    }
  }
  expect(answered).toBe(paths.length * 10);
  // The Asaas notice with the right token and any content.
  const { webhookToken } = await secrets();
  for (let i = 0; i < 60; i++) {
    const notice = random.pick<unknown>([null, [], 7, {}, { id: random.pick(values), event: random.pick(values), payment: random.pick(values) }, { id: `evt_m${i}`, event: 'PAYMENT_RECEIVED', payment: Object.fromEntries(['id', 'value', 'billingType', 'pixQrCodeId', 'paymentLink', 'externalReference', 'installment'].map(name => [name, random.pick(values)])) }]);
    const response = await fetch(`${APP}/api/webhooks/asaas`, { method: 'POST', headers: { 'content-type': 'application/json', 'asaas-access-token': webhookToken }, body: JSON.stringify(notice) });
    if (response.status >= 500) broken.push(`aviso do Asaas ${response.status} ${JSON.stringify(notice).slice(0, 200)} -> ${(await response.text()).slice(0, 160)}`);
  }
  expect(broken, `sorteio ${seed}`).toEqual([]);
  await admin.close(); await student.close();
});
