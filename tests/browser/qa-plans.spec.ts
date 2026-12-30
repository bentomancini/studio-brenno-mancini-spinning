// QA (main 8bb2f83): plan rules when "Exigir plano ativo" is on — package
// credits run out, package validity, monthly plan "reservas até a véspera".
// The two tests share the harness on purpose (credits are used up by the first).
// Isolated harness: controlled Auth HTTP + original SQL (NOT GoTrue/SMTP).
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, actorHeaders, createSession, daysFromNow, harnessState, json, reserveApi, setBilling, signedIn, type HarnessState } from './qa-helpers';

let state: HarnessState;
test.beforeAll(async () => { state = await harnessState(); });
async function buyAndConfirm(student: Page, admin: Page, planName: string) {
  const billing = (await json(await student.request.get('/api/v1/me/billing'))).data;
  const plan = billing.plans.find((item: { name: string }) => item.name === planName);
  const order = (await json(await student.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(student), data: { planId: plan.id } }))).data;
  await json(await admin.request.post(`/api/v1/admin/payments/${order.id}/confirm`, { headers: await actorHeaders(admin, { 'If-Match': `"${order.version}"` }), data: {} }));
}

test('pacote de 5 aulas: créditos acabam, aula fora da validade é recusada, cancelar devolve o crédito', async ({ browser }) => {
  test.setTimeout(120000);
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    await admin.page.goto('/admin'); await student.page.goto('/aluno');
    await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra', requirePlan: true });
    await buyAndConfirm(student.page, admin.page, 'Pacote de 5 aulas');
    const sessions = [];
    for (let day = 1; day <= 6; day++) sessions.push(await createSession(admin.page, state, { title: `TEST · QA crédito ${day}`, startsAt: daysFromNow(day, 6), bikeIds: [state.bikeIds[2]] }));
    const reservations = [];
    for (const session of sessions.slice(0, 5)) reservations.push((await json(await reserveApi(student.page, session.id))).data.currentResource);
    expect((await json(await reserveApi(student.page, sessions[5].id), 409)).error.code).toBe('PLAN_REQUIRED');
    const page = student.page;
    await page.goto(`/aluno/aulas/${sessions[5].id}`);
    await expect(page.getByText('Para reservar, escolha um plano na aba Planos.')).toBeVisible();
    await page.goto('/aluno/planos'); await expect(page.getByText('0 de 5 aulas restantes')).toBeVisible();
    // Cancel one: the credit comes back and can be used again.
    await json(await page.request.post(`/api/v1/reservations/${reservations[0].id}/cancel`, { headers: await actorHeaders(page, { 'Idempotency-Key': crypto.randomUUID() }), data: {} }));
    await page.reload(); await expect(page.getByText('1 de 5 aulas restantes')).toBeVisible();
    // A class after the 30-day validity cannot use the package.
    const late = await createSession(admin.page, state, { title: 'TEST · QA depois da validade', startsAt: daysFromNow(35, 6), bikeIds: [state.bikeIds[2]] });
    expect((await json(await reserveApi(page, late.id), 409)).error.code).toBe('PLAN_REQUIRED');
    await page.goto(`/aluno/aulas/${late.id}`);
    await expect(page.getByText('Você ainda tem 1 aula, mas ela vence antes desta data.')).toBeVisible();
    // Use the last credit (the monthly test below needs no credits left): the oldest class, booked last, comes first in the list.
    await json(await reserveApi(page, sessions[0].id));
    await page.goto('/aluno/reservas'); await expect(page.locator('main article h2')).toHaveText([1, 2, 3, 4, 5].map(day => `TEST · QA crédito ${day}`));
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});

test('mensal ilimitado: reserva só até a véspera da aula (PLAN_PREVIOUS_DAY)', async ({ browser }) => {
  const now = new Date(); const localHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }).format(now));
  test.skip(localHour >= 23, 'precisa de uma aula ainda hoje (fuso de São Paulo)');
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    await admin.page.goto('/admin'); await student.page.goto('/aluno');
    await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra', requirePlan: true });
    await buyAndConfirm(student.page, admin.page, 'Mensal ilimitado');
    const today = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(now)}T23:30:00-03:00`);
    const sameDay = await createSession(admin.page, state, { title: 'TEST · QA hoje à noite', startsAt: today, minutes: 25, bikeIds: [state.bikeIds[2]] });
    const nextDay = await createSession(admin.page, state, { title: 'TEST · QA amanhã cedo', startsAt: new Date(today.getTime() + 8 * 3600000), bikeIds: [state.bikeIds[2]] });
    expect((await json(await reserveApi(student.page, sameDay.id), 409)).error.code).toBe('PLAN_PREVIOUS_DAY');
    await student.page.goto(`/aluno/aulas/${sameDay.id}`);
    await expect(student.page.getByText('No plano mensal, você reserva até o dia anterior da aula.')).toBeVisible();
    await expect(student.page.getByRole('button', { name: 'Confirmar reserva', exact: true })).toBeDisabled();
    await json(await reserveApi(student.page, nextDay.id));
    await student.page.goto('/aluno/planos');
    await expect(student.page.getByText(/Aulas ilimitadas até \d{2}\/\d{2}\/\d{4}\. Reserve até o dia anterior de cada aula\./)).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});
