// Unlimited plan: the teacher marks "Faltou", the student is told, and the third absence of the
// month pauses the bookings for 7 days (migration 202701010001), through the real server, SQL and job.
import { test, expect } from '@playwright/test';
import { MOBILE, OPEN_POLICIES, actorHeaders, createSession, daysFromNow, evidencePath, harnessState, json, noHorizontalOverflow, reserveApi, setBilling, setPolicies, signedIn } from './qa-helpers';
import { control, mailsTo, newStudent, runCron } from './full-helpers';

test.use({ actionTimeout: 15000 });

test('mensal ilimitado: duas faltas avisadas, a terceira pausa as reservas por 7 dias, e desmarcar libera', async ({ browser }, info) => {
  test.setTimeout(180000);
  const state = await harnessState(); const admin = await signedIn(browser, 'admin'); const ana = await newStudent(browser, 'Ana Faltosa', MOBILE);
  try {
    const page = ana.page; await page.addInitScript(() => { try { sessionStorage.setItem('studio:push-gate-later', '1'); } catch { /* about:blank */ } }); // "Agora não" to the notifications window, where the browser shows it.
    await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES); await setBilling(admin.page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Holambra', requirePlan: true });
    await control('absence-rule-days-ago', 3);
    const plans = (await json(await admin.page.request.get('/api/v1/admin/billing'))).data.plans as { id: string; name: string }[];
    const student = (await json(await admin.page.request.get('/api/v1/admin/students?q=Ana'))).data.items[0] as { id: string };
    await json(await admin.page.request.post('/api/v1/admin/payments', { headers: await actorHeaders(admin.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId: student.id, planId: plans.find(item => item.name === 'Mensal ilimitado')!.id, method: 'courtesy' } }));
    const classes = []; for (let n = 1; n <= 3; n++) classes.push(await createSession(admin.page, state, { title: `TEST Falta ${n}`, startsAt: daysFromNow(n, 10) }));
    const booked = await createSession(admin.page, state, { title: 'TEST Já reservada', startsAt: daysFromNow(4, 10) }); const free = await createSession(admin.page, state, { title: 'TEST Quero reservar', startsAt: daysFromNow(5, 10) });
    for (const session of [...classes, booked]) await json(await reserveApi(page, session.id));
    await control('plans-started-days-ago', 2); // Before the classes she is going to miss.

    for (const [index, session] of classes.entries()) {
      await control('class-started-minutes-ago', 60, session.id);
      await admin.page.goto(`/admin/aulas/${session.id}`); await admin.page.getByRole('button', { name: 'Faltou', exact: true }).click(); await expect(admin.page.getByText('Presença registrada: faltou.')).toBeVisible();
      // The job runs at once: still time to correct a slip.
      expect((await runCron()).status).toBe(200); expect(await mailsTo(ana.email, 'absence_notice')).toHaveLength(index);
      await control('notices-waited-minutes', 11); for (let run = 0; run < 2; run++) expect((await runCron()).status).toBe(200);
      const mails = await mailsTo(ana.email, 'absence_notice'); expect(mails).toHaveLength(index + 1); expect(mails[index].text).toContain(`É a sua ${index + 1}ª falta sem cancelar em`);
      if (index < 2) { expect(mails[index].subject).toContain(`Falta sem cancelar: TEST Falta ${index + 1}`); await page.goto('/aluno'); await expect(page.getByText('Mensal ilimitado', { exact: false }).first()).toBeVisible(); await expect(page.getByText('Reservas pausadas')).toHaveCount(0); }
      else expect(mails[index].subject).toContain('Reservas pausadas até');
    }

    // The student reads it where she would notice: home, plans, agenda and the class.
    const label = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }).format(new Date(Date.now() + 7 * 86400000)); const shot = (name: string) => page.screenshot({ path: evidencePath(info, name), fullPage: true });
    await page.goto('/aluno'); await expect(page.getByText(`Reservas pausadas até ${label}`)).toBeVisible(); await expect(page.getByRole('heading', { name: 'TEST Já reservada' })).toBeVisible(); expect(await noHorizontalOverflow(page)).toBe(true); await shot('faltas-inicio.png');
    await page.goto('/aluno/planos'); await expect(page.getByText(new RegExp(`Suas reservas estão pausadas até \\S+ ${label}, \\d{2}:\\d{2}, porque você teve 3 faltas sem cancelar no mesmo mês\\.`))).toBeVisible(); expect(await noHorizontalOverflow(page)).toBe(true); await shot('faltas-planos.png');
    await page.goto(`/aluno/aulas/${free.id}`); await expect(page.getByText(new RegExp(`Suas reservas estão pausadas até \\S+ ${label}`))).toBeVisible(); await expect(page.getByRole('button', { name: 'Confirmar reserva' })).toBeDisabled(); await shot('faltas-aula.png');
    expect((await json(await reserveApi(page, free.id), 409)).error.code).toBe('ABSENCE_PAUSE');
    await page.getByRole('link', { name: 'Ver a regra' }).click(); await expect(page).toHaveURL(/\/regras#falta-mensal$/); await expect(page.getByRole('heading', { name: 'Falta no mensal ilimitado' })).toBeVisible();
    await page.goto(`/aluno/aulas/${booked.id}`); await expect(page.getByText('Sua reserva está confirmada.')).toBeVisible();

    // The owner sees it in the student's file, clears one absence, and the student books again.
    await admin.page.goto(`/admin/alunos/${student.id}`); await expect(admin.page.getByText(new RegExp(`Reservas pausadas até \\S+ ${label}`))).toBeVisible(); await admin.page.screenshot({ path: evidencePath(info, 'faltas-ficha.png'), fullPage: true });
    await admin.page.goto(`/admin/aulas/${classes[0].id}`); await admin.page.getByRole('button', { name: 'Faltou', exact: true }).click(); await expect(admin.page.getByText('Marcação removida.')).toBeVisible();
    await page.goto(`/aluno/aulas/${free.id}`); await page.getByRole('button', { name: 'Confirmar reserva' }).click(); await expect(page.getByText('Sua reserva está confirmada.')).toBeVisible();
  } finally { for (const person of [admin, ana]) { expect(person.issues).toEqual([]); await person.close(); } }
});
