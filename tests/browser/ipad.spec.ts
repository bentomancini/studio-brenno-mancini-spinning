// The teachers use an iPad: upright it must use the whole width (not the narrow phone
// column), without sideways scrolling, and "Veio"/"Faltou" must be large touch targets.
import { test, expect } from '@playwright/test';
import { actorHeaders, createSession, harnessState, json, signedIn } from './qa-helpers';

const TOUCH = { hasTouch: true, isMobile: true };
const SIZES = [{ name: 'mini em pé', width: 744, height: 1133 }, { name: 'em pé', width: 820, height: 1180 }, { name: 'deitado', width: 1180, height: 820 }];

for (const [index, { name, ...viewport }] of SIZES.entries()) {
  test(`iPad ${name}: largura toda, sem rolagem lateral e presença com botões grandes`, async ({ browser }) => {
    test.setTimeout(120000);
    const state = await harnessState();
    const admin = await signedIn(browser, 'admin', viewport, TOUCH); const student = await signedIn(browser, 'student', viewport, TOUCH);
    try {
      const page = admin.page; await page.goto('/admin');
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      // One class per size: started, with one student, each on its own bike (no schedule conflict).
      const started = await createSession(page, state, { title: `TEST · iPad ${name}`, startsAt: new Date(Date.now() - 5 * 60000), bikeMode: 'none', bikeIds: [state.bikeIds[index]] });
      await json(await page.request.post('/api/v1/admin/reservations', { headers: await actorHeaders(page, { 'Idempotency-Key': crypto.randomUUID() }), data: { sessionId: started.id, studentId: state.studentId } }));
      const screens = [
        ...['/admin', '/admin/agenda', `/admin/aulas/${started.id}`, '/admin/reservas', '/admin/pagamentos', '/admin/alunos', '/admin/bicicletas', '/admin/configuracoes', '/admin/relatorios'].map(path => ({ page, path })),
        ...['/aluno', '/aluno/agenda', `/aluno/aulas/${state.sessionId}`, '/aluno/reservas', '/aluno/planos', '/aluno/perfil'].map(path => ({ page: student.page, path })),
      ];
      for (const screen of screens) {
        await screen.page.goto(screen.path); await expect(screen.page.locator('h1').first()).toBeVisible();
        await expect(screen.page.locator('.loading:visible, .skeleton-screen:visible')).toHaveCount(0);
        expect(await screen.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), screen.path).toBe(true);
        if (viewport.width < 1024) expect((await screen.page.locator('main').boundingBox())!.width, screen.path).toBeGreaterThan(viewport.width * .95);
      }
      await page.goto('/admin/presencas'); await page.getByLabel('Selecione uma aula').selectOption(started.id);
      const came = page.getByRole('button', { name: 'Veio', exact: true });
      const box = (await came.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(52); expect(box.width).toBeGreaterThanOrEqual(100);
      await came.tap();
      await expect(came).toHaveAttribute('aria-pressed', 'true');
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });
}
