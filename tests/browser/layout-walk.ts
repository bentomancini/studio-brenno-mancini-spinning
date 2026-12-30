// Shared by the full-layout and full-devices specs: the scenario with long names and real data,
// and the walk that opens every window and panel of a screen and measures each one.
import { expect, type Browser, type Page, type TestInfo } from '@playwright/test';
import { OPEN_POLICIES, actorHeaders, createSession, daysFromNow, evidencePath, harnessState, json, reserveApi, setBilling, setPolicies, signedIn } from './qa-helpers';
import { asaasEvent, newStudent, providers } from './full-helpers';
import { DEVICES, layoutProblems } from './layout-probe';

const TOUCH = { hasTouch: true, isMobile: true }; const PHONE = { width: 390, height: 844 };
const PHOTOS = [320, 390, 844, 820, 1180];
export type Device = { name: string; width: number; height: number };
export type Actor = { page: Page; close: () => Promise<void> };
export const settle = async (page: Page) => { await page.waitForLoadState('networkidle'); await expect(page.locator('.loading:visible, .skeleton-screen:visible')).toHaveCount(0); };

/** Measures one state of the screen on every device; the same problem on several devices is one line. */
export async function inspect(page: Page, name: string, report: Map<string, string[]>, info: TestInfo, sizes: readonly Device[] = DEVICES, back = PHONE) {
  await page.mouse.move(0, 0); // A button under the pointer rises 1px and looks closer to the next one.
  for (const { name: device, ...size } of sizes) {
    await page.setViewportSize(size);
    for (const problem of await layoutProblems(page)) { const key = `${name} | ${problem}`; report.set(key, [...report.get(key) ?? [], device]); }
    if (process.env.QA_EVIDENCE_DIR && (sizes !== DEVICES || PHOTOS.includes(size.width))) { await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({ path: evidencePath(info, `${size.width}__${name.replace(/[^\w]+/g, '-').slice(0, 70)}.png`), fullPage: !(await page.locator('dialog[open]').count()) }); }
  }
  await page.setViewportSize(back);
}
/** Opens the screen and then, one by one, whatever each of its buttons opens. Nothing is saved. */
export async function walk({ page }: Actor, who: string, path: string, name: string, report: Map<string, string[]>, info: TestInfo, sizes: readonly Device[] = DEVICES, start = PHONE) {
  await page.setViewportSize(start); await page.goto(path); await settle(page); await inspect(page, `${who} ${name}`, report, info, sizes, start);
  const buttons = page.locator('main button:visible:enabled, main summary:visible, main [role=tab]:visible, header button:visible:enabled');
  const names = await buttons.evaluateAll(all => all.map(one => (one.getAttribute('aria-label') || (one as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim()));
  const seen = new Set<string>();
  for (const [index, text] of names.entries()) {
    // One of each kind: "Editar Ana" and "Editar Bia" open the same window.
    const kind = text.replace(/\d+/g, '#').split(' ').slice(0, 2).join(' '); if (!text || seen.has(kind)) continue; seen.add(kind);
    await page.setViewportSize(start); await page.goto(path); await settle(page);
    const target = buttons.nth(index); if (!await target.isVisible().catch(() => false)) continue;
    const before = await page.locator('body').innerHTML(); await target.click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(250); await settle(page).catch(() => {});
    if (new URL(page.url()).pathname !== path || await page.locator('body').innerHTML() === before) continue;
    await inspect(page, `${who} ${name} › ${text.slice(0, 40)}`, report, info, sizes, start);
    // A form sent empty shows its error messages.
    const submit = page.locator('dialog[open] button[type=submit]:enabled'); if (await submit.count()) { await submit.first().click({ timeout: 3000 }).catch(() => {}); await page.waitForTimeout(200); await inspect(page, `${who} ${name} › ${text.slice(0, 40)} › enviado`, report, info, sizes, start); }
  }
}
/** Buttons are pressed only to see what they open: no change reaches the server. */
export async function readOnly(page: Page) {
  await page.route('**/api/v1/**', route => route.request().method() === 'GET' || route.request().url().endsWith('/asaas-pix') ? route.continue() : route.fulfill({ status: 503, json: { error: { code: 'SERVICE_UNAVAILABLE', message: 'x', requestId: 'x' } } }));
}

export async function prepare(browser: Browser, device: Parameters<typeof signedIn>[3] = TOUCH, start = PHONE) {
  const state = await harnessState(); const admin = await signedIn(browser, 'admin', start, device); const a = admin.page; await a.goto('/admin');
  const post = async (path: string, data: unknown, headers: Record<string, string> = {}) => (await json(await a.request.post(`/api/v1/${path}`, { headers: await actorHeaders(a, headers), data }))).data;
  const reserve = (sessionId: string, studentId: string, bikeId: string) => post('admin/reservations', { sessionId, studentId, bikeId }, { 'Idempotency-Key': crypto.randomUUID() });
  await setPolicies(a, OPEN_POLICIES); await setBilling(a, { pixKey: 'studio.brenno.mancini@example.invalid', pixName: 'Brenno Mancini Spinning', pixCity: 'Holambra' });
  const bikeIds: string[] = []; for (let i = 1; i <= 10; i++) bikeIds.push((await post('admin/bikes', { label: String(i).padStart(2, '0') })).id);
  const students: string[] = [];
  for (const [i, fullName] of ['Maria Aparecida dos Santos Albuquerque de Oliveira', 'Ana Lu', 'Wolfeschlegelsteinhausenbergerdorff Silva', 'João Pedro Cavalcanti', 'Beatriz Nogueira Lins', 'Carlos Eduardo Montenegro', 'Zé'].entries())
    students.push((await post('admin/students', { fullName, contactEmail: `${fullName.toLowerCase().normalize('NFD').replace(/[^a-z]+/g, '.')}${i}@example.invalid`, phone: '+5519998765432' })).id);
  const options = { capacity: 10, bikeMode: 'required' as const, bikeIds };
  const running = await createSession(a, state, { ...options, title: 'Spinning Intervalado de Alta Intensidade com Música ao Vivo', startsAt: new Date(Date.now() - 5 * 60000) });
  const open = await createSession(a, state, { ...options, title: 'Ritmo da manhã', startsAt: daysFromNow(1, 7) }); const mine = await createSession(a, state, { ...options, title: 'Subida forte', startsAt: daysFromNow(2, 7) });
  const full = await createSession(a, state, { ...options, title: 'Aula cheia', capacity: 1, bikeIds: [bikeIds[0]], startsAt: daysFromNow(1, 19) });
  for (let i = 0; i < 6; i++) await createSession(a, state, { ...options, title: `Spinning ${i + 1}`, startsAt: daysFromNow(3 + i, 7 + i) });
  for (const [i, id] of students.entries()) await reserve(running.id, id, bikeIds[i]);
  await reserve(running.id, state.studentId, bikeIds[8]); await reserve(mine.id, state.studentId, bikeIds[1]); await reserve(full.id, students[0], bikeIds[0]); await reserve(open.id, students[1], bikeIds[4]);
  const plans: { id: string }[] = [];
  for (const plan of [{ name: 'Pacote de 20 aulas para usar quando quiser', kind: 'credits', classCredits: 20, priceCents: 69990, durationDays: 60, active: true, description: 'Ideal para quem pedala duas vezes por semana e quer liberdade de horário.' }, { name: 'Mensal ilimitado', kind: 'period', classCredits: null, priceCents: 1034990, durationDays: 30, active: true }]) plans.push(await post('admin/plans', plan));
  await a.request.post('/api/v1/admin/payments', { headers: await actorHeaders(a, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId: students[0], planId: plans[0].id, method: 'cash' } });

  const student = await signedIn(browser, 'student', start, device); await student.page.goto('/aluno');
  const buy = async (page: Page) => { await json(await page.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(page), data: { planId: plans[0].id } })); await page.goto('/aluno/planos'); await expect(page.getByText('Aguardando o pagamento.')).toBeVisible(); };
  await buy(student.page); const code = (await providers()).asaas.pix.at(-1)!;
  expect((await asaasEvent({ billingType: 'PIX', pixQrCodeId: code.id, externalReference: code.reference, value: code.value })).status).toBe(200);
  await reserveApi(student.page, open.id, bikeIds[2]);
  const buyer = await newStudent(browser, 'Bruna Compradora', start); await buy(buyer.page); const fresh = await newStudent(browser, 'Novato Sem Nada', start);
  return { admin, student, buyer, fresh, running, open, mine, full, students };
}

