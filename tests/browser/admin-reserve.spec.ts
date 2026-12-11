import { test, expect } from '@playwright/test';

test('admin can reserve a student from a class detail without loading the entire class catalog', async ({ page, request }) => {
  const state = await (await request.get('http://127.0.0.1:3211/__test/state')).json() as { sessionId: string; studentId: string };
  await page.goto('/entrar');
  await page.getByLabel('E-mail', { exact: true }).fill('admin-ui@example.invalid');
  await page.getByLabel('Senha', { exact: true }).fill('test-browser-password-123');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  // Only requests issued BY the class detail page count. The overview (/admin)
  // used to fire its own paged admin/sessions read right after login; when it
  // landed after the listener below, this test failed about once in four runs.
  await page.waitForLoadState('networkidle');
  const classRequests: string[] = [];
  page.on('request', req => { if (req.url().includes('/api/v1/admin/sessions')) classRequests.push(req.url()); });
  await page.goto(`/admin/aulas/${state.sessionId}`);
  await page.getByRole('button', { name: 'Reservar para aluno' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Aula publicada')).toHaveValue(state.sessionId);
  await dialog.getByLabel('Aluno ativo').selectOption(state.studentId);
  await dialog.getByLabel('Bicicleta disponível').selectOption({ label: 'TEST-B01' });
  await dialog.getByRole('button', { name: 'Confirmar reserva para aluno' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Reserva confirmada' })).toBeVisible();
  expect(classRequests.some(url => url.includes(`/admin/sessions/${state.sessionId}`))).toBe(true);
  expect(classRequests.some(url => /\/admin\/sessions\?(?:.*&)?(?:limit|offset)=/.test(url))).toBe(false);
  const reservations = await page.request.get(`/api/v1/admin/reservations?sessionId=${state.sessionId}`);
  expect(reservations.status()).toBe(200);
  expect((await reservations.json()).data.items).toEqual(expect.arrayContaining([expect.objectContaining({ studentId: state.studentId, status: 'confirmed' })]));
});
