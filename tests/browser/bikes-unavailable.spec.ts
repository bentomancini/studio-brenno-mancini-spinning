// Bike "indisponível" (migration 202612140001): the admin marks it in
// Admin → Bicicletas; it stays in the class map, disabled and labelled, and the
// server refuses it. Freeing it makes it bookable again.
import { test, expect } from '@playwright/test';
import { DESKTOP, MOBILE, harnessState, json, reserveApi, signedIn } from './qa-helpers';

test('admin marca a bike indisponível; o aluno a vê no mapa sem poder escolher; liberar devolve a bike', async ({ browser }) => {
  test.setTimeout(120000);
  const state = await harnessState();
  const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
  try {
    const page = admin.page;
    await page.goto('/admin/bicicletas');
    const row = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'TEST-B03', exact: true }) });
    await row.getByRole('button', { name: 'Marcar indisponível' }).click();
    const dialog = page.getByRole('dialog', { name: 'Marcar a bike TEST-B03 como indisponível?' });
    await dialog.getByRole('button', { name: 'Marcar indisponível' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Bike TEST-B03 marcada como indisponível.' })).toBeVisible();
    await expect(row).toContainText('Indisponível para reserva');
    await expect(row.getByRole('button', { name: 'Liberar para reserva' })).toBeVisible();

    // Student: the bike is in the map, disabled, and says why.
    const s = student.page;
    await s.goto(`/aluno/aulas/${state.sessionId}`);
    const gate = s.getByRole('dialog', { name: 'Ative as notificações' });
    if (await gate.isVisible().catch(() => false)) await gate.getByRole('button', { name: 'Agora não' }).click();
    const blocked = s.getByRole('radio', { name: /TEST-B03/ });
    await expect(blocked).toBeDisabled();
    await expect(s.locator('label').filter({ has: blocked })).toContainText('Indisponível');
    await expect(s.getByRole('radio', { name: /TEST-B01/ })).toBeEnabled();
    // The server refuses it even if the screen is bypassed.
    expect((await json(await reserveApi(s, state.sessionId, state.bikeIds[2]), 409)).error.code).toBe('BIKE_UNAVAILABLE');

    // Freeing it: bookable again.
    await row.getByRole('button', { name: 'Liberar para reserva' }).click();
    await page.getByRole('dialog', { name: 'Liberar a bike TEST-B03 para reserva?' }).getByRole('button', { name: 'Liberar para reserva' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Bike TEST-B03 liberada para reserva.' })).toBeVisible();
    await s.reload();
    if (await gate.isVisible().catch(() => false)) await gate.getByRole('button', { name: 'Agora não' }).click();
    await expect(s.getByRole('radio', { name: /TEST-B03/ })).toBeEnabled();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});
