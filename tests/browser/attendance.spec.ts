// Attendance ("Veio" / "Faltou") only from the class start (Studio decision, 20/12/2026;
// migration 202612200001). A started class can be marked and cleared; a future one has
// the buttons disabled with a hint, and the API refuses it (ATTENDANCE_TOO_EARLY).
import { test, expect } from '@playwright/test';
import { DESKTOP, MOBILE, actorHeaders, createSession, harnessState, json, signedIn } from './qa-helpers';

test('presença: aula que já começou marca e limpa; aula futura fica bloqueada (tela e API)', async ({ browser }) => {
  test.setTimeout(120000);
  const state = await harnessState();
  const admin = await signedIn(browser, 'admin', MOBILE); const student = await signedIn(browser, 'student', DESKTOP);
  try {
    const page = admin.page; await page.goto('/admin');
    // Started 5 minutes ago; booked by the admin (a started class is closed to the student).
    const started = await createSession(page, state, { title: 'TEST · Presença agora', startsAt: new Date(Date.now() - 5 * 60000), minutes: 45, bikeMode: 'none', capacity: 1, bikeIds: [state.bikeIds[2]] });
    await json(await page.request.post('/api/v1/admin/reservations', { headers: await actorHeaders(page, { 'Idempotency-Key': crypto.randomUUID() }), data: { sessionId: started.id, studentId: state.studentId } }));
    await page.goto('/admin/presencas'); await page.getByLabel('Selecione uma aula').selectOption(started.id);
    const came = page.getByRole('button', { name: 'Veio', exact: true }); const missed = page.getByRole('button', { name: 'Faltou', exact: true });
    await came.click();
    await expect(page.getByRole('status').filter({ hasText: 'Presença registrada: veio' })).toBeVisible();
    await expect(came).toHaveAttribute('aria-pressed', 'true');
    await missed.click();
    await expect(page.getByRole('status').filter({ hasText: 'Presença registrada: faltou' })).toBeVisible();
    await expect(missed).toHaveAttribute('aria-pressed', 'true');
    await missed.click();
    await expect(page.getByRole('status').filter({ hasText: 'Marcação removida' })).toBeVisible();
    await expect(missed).toHaveAttribute('aria-pressed', 'false');

    // The seeded class is tomorrow: disabled with the hint, and the API refuses it.
    await page.goto(`/admin/aulas/${state.sessionId}`);
    await expect(page.getByText(/A presença .* pode ser marcada a partir do início da aula/)).toHaveCount(0); // nobody booked yet
    await json(await page.request.post('/api/v1/admin/reservations', { headers: await actorHeaders(page, { 'Idempotency-Key': crypto.randomUUID() }), data: { sessionId: state.sessionId, studentId: state.studentId, bikeId: state.bikeIds[0] } }));
    await page.reload();
    await expect(page.getByText(/A presença .* pode ser marcada a partir do início da aula/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Veio', exact: true })).toBeDisabled();
    const reservation = (await json(await page.request.get(`/api/v1/admin/reservations?sessionId=${state.sessionId}`))).data.items[0];
    const refused = await page.request.put(`/api/v1/admin/reservations/${reservation.id}/attendance`, { headers: await actorHeaders(page, { 'If-Match': `"${reservation.version}"` }), data: { status: 'absent' } });
    expect(refused.status()).toBe(409);
    expect((await refused.json()).error.code).toBe('ATTENDANCE_TOO_EARLY');
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});
