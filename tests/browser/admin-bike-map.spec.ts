// Admin class page: the same room drawing the student sees (4-3-4, instructor in
// front), with who is on each bike. It follows the reservations and never offers a choice.
import { test, expect } from '@playwright/test';
import { DESKTOP, MOBILE, a11yProbe, actorHeaders, createSession, daysFromNow, harnessState, json, noHorizontalOverflow, signedIn } from './qa-helpers';

test('mapa das bikes na aula do admin: nome em cada bike, livre, indisponível e atualização ao cancelar', async ({ browser }) => {
  test.setTimeout(120000);
  const state = await harnessState();
  const admin = await signedIn(browser, 'admin', DESKTOP);
  try {
    const page = admin.page; await page.goto('/admin');
    const post = async (path: string, data: unknown) => (await json(await page.request.post(`/api/v1/admin/${path}`, { headers: await actorHeaders(page, { 'Idempotency-Key': crypto.randomUUID() }), data }))).data;
    const bikes: { id: string }[] = []; for (let number = 1; number <= 11; number++) bikes.push(await post('bikes', { label: String(number) }));
    const rider = await post('students', { fullName: 'Carlos Eduardo Pereira da Silva', contactEmail: 'carlos@example.invalid', phone: '19998000001' });
    const session = await createSession(page, state, { title: 'TEST · Mapa admin', startsAt: daysFromNow(2, 6), capacity: 11, bikeMode: 'required', bikeIds: bikes.map(bike => bike.id) });
    await post('reservations', { sessionId: session.id, studentId: rider.id, bikeId: bikes[4].id });

    for (const viewport of [{ width: 360, height: 780 }, MOBILE, { width: 820, height: 1180 }, DESKTOP]) {
      await page.setViewportSize(viewport); await page.goto(`/admin/aulas/${session.id}`);
      const map = page.getByRole('region', { name: 'Bikes (1 de 11 ocupadas)' });
      await expect(map).toBeVisible();
      for (const [index, count] of [4, 3, 4].entries()) await expect(map.getByRole('list', { name: `Fileira ${index + 1}` }).getByRole('listitem')).toHaveCount(count);
      const taken = map.getByRole('listitem').filter({ hasText: 'Carlos S.' });
      await expect(taken).toHaveCount(1); await expect(taken).toContainText('Bike 5'); await expect(taken).toContainText('Carlos Eduardo Pereira da Silva');
      await expect(map.getByRole('listitem').filter({ hasText: 'Livre' })).toHaveCount(10);
      await expect(map.getByRole('radio')).toHaveCount(0);
      expect(await noHorizontalOverflow(page)).toBe(true);
      expect(await a11yProbe(page)).toEqual([]);
    }

    // Cancelling the reservation frees the bike in the map without reloading the page.
    await page.getByRole('button', { name: 'Cancelar reserva de Carlos Eduardo Pereira da Silva' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirmar cancelamento' }).click();
    const empty = page.getByRole('region', { name: 'Bikes (0 de 11 ocupadas)' });
    await expect(empty.getByRole('listitem').filter({ hasText: 'Livre' })).toHaveCount(11);

    // A bike marked unavailable is shown as such.
    await page.goto('/admin/bicicletas');
    await page.getByRole('article').filter({ has: page.getByRole('heading', { name: '11', exact: true }) }).getByRole('button', { name: 'Marcar indisponível' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Marcar indisponível' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Bike 11 marcada como indisponível.' })).toBeVisible();
    await page.goto(`/admin/aulas/${session.id}`);
    await expect(empty.getByRole('listitem').filter({ hasText: 'Indisponível' })).toContainText('Bike 11');
  } finally { expect(admin.issues).toEqual([]); await admin.close(); }
});
