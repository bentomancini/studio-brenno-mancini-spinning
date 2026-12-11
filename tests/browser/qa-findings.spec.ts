// QA (main 8bb2f83): demonstrations of defects found by the QA pass. Each
// test states the EXPECTED behaviour and is marked test.fail() while the bug
// exists; when a fix lands, the test starts passing and Playwright flags it,
// so the test.fail() line must then be removed.
// Isolated harness: controlled Auth HTTP + original SQL (NOT GoTrue/SMTP).
import { test, expect } from '@playwright/test';
import { DESKTOP, actorHeaders, evidencePath, createSession, harnessState, json, localISODate, reserveApi, signedIn, type HarnessState } from './qa-helpers';

let state: HarnessState;
test.beforeAll(async () => { state = await harnessState(); });

// BUG QA-TZ-1 (média): with the phone/computer in another time zone, the agenda
// groups classes by the BROWSER's day but prints the time in the CLASS time
// zone. A 22:30 (São Paulo) Wednesday class shows "22:30" under THURSDAY for a
// browser in Lisbon. Cause: src/components/student-screens.tsx:73 (Schedule:
// groups/heading use browserTimezone(), SessionRow uses session.timezone).
test('agenda com o aparelho em outro fuso: dia do agrupamento e horário exibido concordam', async ({ browser }, info) => {
  test.fail(true, 'BUG QA-TZ-1: agrupamento por fuso do navegador x horário no fuso da aula');
  const admin = await signedIn(browser, 'admin', DESKTOP);
  const student = await signedIn(browser, 'student', DESKTOP, { timezoneId: 'Europe/Lisbon' });
  try {
    await admin.page.goto('/admin');
    const day = new Date(); day.setUTCDate(day.getUTCDate() + 21); while (day.getUTCDay() !== 3) day.setUTCDate(day.getUTCDate() + 1);
    const startsAt = new Date(`${day.toISOString().slice(0, 10)}T22:30:00-03:00`);
    const session = await createSession(admin.page, state, { title: 'TEST · QA fuso', startsAt });
    const page = student.page; await page.goto('/aluno/agenda');
    await expect(page.getByRole('heading', { name: 'TEST · Aula de integração UI' })).toBeVisible();
    await page.getByLabel('Data de referência').fill(day.toISOString().slice(0, 10));
    await page.getByRole('button', { name: 'Semana', exact: true }).click();
    const article = page.getByRole('article').filter({ hasText: session.title });
    await expect(article).toBeVisible();
    const shownTime = (await article.locator('time').first().textContent())?.trim();
    const groupHeading = (await article.locator('xpath=ancestor::section[1]/h2').textContent()) ?? '';
    const dayOfMonth = String(Number(day.toISOString().slice(8, 10)));
    await article.scrollIntoViewIfNeeded(); await page.screenshot({ path: evidencePath(info, 'BUG-QA-TZ-1-agenda-fuso-lisboa.png'), fullPage: true });
    // Studio-time label "22:30" must sit under Wednesday (the class' day), not Thursday.
    expect(shownTime).toBe('22:30');
    expect(groupHeading).toMatch(new RegExp(`^Quarta-feira, ${dayOfMonth} de`));
  } finally { await admin.close(); await student.close(); }
});

// BUG QA-A11Y-1 (baixa): each day block of the agenda is a region whose
// accessible name is the raw ISO date ("2026-12-12"), so screen readers announce
// "2026-12-12 região" instead of "Sábado, 12 de dezembro". Cause:
// src/components/student-screens.tsx:73 `<section key={date} aria-label={date}>`.
test('agenda: blocos de dia têm nome acessível legível (não a data ISO)', async ({ browser }) => {
  test.fail(true, 'BUG QA-A11Y-1: região da agenda nomeada com data ISO');
  const student = await signedIn(browser, 'student', DESKTOP); const page = student.page;
  try {
    await page.goto('/aluno/agenda');
    await page.getByLabel('Data de referência').fill(localISODate(new Date(state.startsAt)));
    const heading = page.getByRole('heading', { name: 'TEST · Aula de integração UI' });
    await expect(heading).toBeVisible();
    const names = await page.locator('main section[aria-label]').evaluateAll(sections => sections.map(section => section.getAttribute('aria-label')));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).not.toMatch(/^\d{4}-\d{2}-\d{2}$/);
  } finally { await student.close(); }
});

// BUG QA-A11Y-2 (baixa): the four policy selects on /admin/configuracoes are all
// named just "Decisão" (and both minute fields "Antecedência mínima (minutos)"),
// so a screen reader user cannot tell which policy each control changes.
// Cause: src/components/admin-screens.tsx:395 (label "Decisão" without the
// policy title; no aria-describedby/fieldset legend).
test('políticas: cada seletor de decisão tem nome acessível distinto', async ({ browser }, info) => {
  test.fail(true, 'BUG QA-A11Y-2: 4 seletores com o mesmo nome "Decisão"');
  const admin = await signedIn(browser, 'admin', DESKTOP); const page = admin.page;
  try {
    await page.goto('/admin/configuracoes');
    await expect(page.locator('select[id^="policy-"]')).toHaveCount(4);
    await info.attach('arvore-acessibilidade', { body: await page.getByRole('main').ariaSnapshot(), contentType: 'text/plain' });
    const names: string[] = [];
    for (const id of ['bookingWindow', 'cancellation', 'eligibility', 'adminOnBehalf']) names.push((await page.locator(`#policy-${id}`).evaluate(element => (element as HTMLSelectElement).labels?.[0]?.textContent ?? '')).trim());
    expect(new Set(names).size).toBe(4);
  } finally { await admin.close(); }
});

// BUG QA-ATT-1 (média — confirmar regra com o Studio): attendance ("Veio" /
// "Faltou") can be recorded for a class that has not started yet, through the
// UI and the API. The student then sees "Presença: Faltou" on a future class.
// Cause: supabase/migrations/202611290002_timezone_lookup_once.sql:186-197
// (admin.attendance.mark has no starts_at <= now() check) and
// src/components/admin-screens.tsx (attendance buttons enabled for future classes).
test('presença: não deve ser possível marcar presença antes da aula começar', async ({ browser }) => {
  test.fail(true, 'BUG QA-ATT-1: presença aceita em aula futura');
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', DESKTOP);
  try {
    await admin.page.goto('/admin'); await student.page.goto('/aluno');
    const start = new Date(Date.now() + 3 * 86400000);
    const session = await createSession(admin.page, state, { title: 'TEST · QA presença futura', startsAt: start });
    const reservation = (await json(await reserveApi(student.page, session.id))).data.currentResource;
    const current = (await json(await admin.page.request.get(`/api/v1/admin/reservations/${reservation.id}`))).data;
    const response = await admin.page.request.put(`/api/v1/admin/reservations/${reservation.id}/attendance`, { headers: await actorHeaders(admin.page, { 'If-Match': `"${current.version}"` }), data: { status: 'absent' } });
    expect(response.status(), 'marcar falta 3 dias antes da aula deveria ser recusado').toBeGreaterThanOrEqual(400);
  } finally { await admin.close(); await student.close(); }
});

// BUG QA-BOOK-1 (média, latente em produção): with the booking window set to
// "Sem restrição", a student can book a class that already STARTED or even
// already ENDED (consuming a package credit for a past class). Production uses
// "10 min..7 dias", which masks it, but the admin can pick "Sem restrição" at
// any time. Cause: app_private.booking_reason in
// supabase/migrations/202612100001_active_reservations_health_housekeeping.sql:21-44
// only checks start time inside the "restricted" branch (no starts_at > now()).
test('reserva em aula que já começou ou terminou é recusada mesmo com janela "Sem restrição"', async ({ browser }) => {
  test.fail(true, 'BUG QA-BOOK-1: reserva aceita em aula passada com janela sem restrição');
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', DESKTOP);
  try {
    await admin.page.goto('/admin'); await student.page.goto('/aluno');
    const ended = await createSession(admin.page, state, { title: 'TEST · QA já terminou', startsAt: new Date(Date.now() - 26 * 3600000), minutes: 45 });
    const started = await createSession(admin.page, state, { title: 'TEST · QA já começou', startsAt: new Date(Date.now() - 5 * 60000), minutes: 60 });
    const results: Record<string, number> = {};
    const ids: Record<string, string> = {};
    for (const session of [ended, started]) { const response = await reserveApi(student.page, session.id); results[session.title] = response.status(); if (response.ok()) ids[session.title] = (await response.json()).data.currentResource.id; }
    // Same function, cancel branch: with "Sem restrição" the student can cancel
    // (and get the package credit back) after the class has already happened.
    if (ids['TEST · QA já terminou']) results['cancelar depois da aula'] = (await student.page.request.post(`/api/v1/reservations/${ids['TEST · QA já terminou']}/cancel`, { headers: await actorHeaders(student.page, { 'Idempotency-Key': crypto.randomUUID() }), data: {} })).status();
    await test.info().attach('resultado.json', { body: JSON.stringify(results, null, 2), contentType: 'application/json' });
    expect(results, 'reservas aceitas em aulas passadas').toEqual({ 'TEST · QA já terminou': 409, 'TEST · QA já começou': 409 });
  } finally { await admin.close(); await student.close(); }
});