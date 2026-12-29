// Every notice the app sends (e-mail and phone), from the action that causes it to the
// message that arrives, through the real server, SQL queue and 5-minute job.
import { test, expect, type Page } from '@playwright/test';
import { createECDH, randomBytes } from 'node:crypto';
import { MOBILE, OPEN_POLICIES, actorHeaders, createSession, daysFromNow, harnessState, json, minutesFromNow, reserveApi, setPolicies, signedIn } from './qa-helpers';
import { control, mailsTo, mailTo, newStudent, providers, runCron } from './full-helpers';

test.use({ actionTimeout: 15000 });
/** Registers a phone with valid encryption keys, as the browser does when the person accepts. */
async function addPhone(page: Page) {
  const keys = createECDH('prime256v1'); keys.generateKeys();
  await json(await page.request.post('/api/v1/me/notifications/push', { headers: await actorHeaders(page), data: {
    endpoint: `https://fcm.googleapis.com/fcm/send/test-${randomBytes(12).toString('hex')}`, keys: { p256dh: keys.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } } }));
}

test('avisos na hora: recado, vaga na lista de espera e aula cancelada', async ({ browser }) => {
  test.setTimeout(150000);
  const state = await harnessState(); const admin = await signedIn(browser, 'admin');
  const gabi = await newStudent(browser, 'Gabi Reserva', MOBILE); const hugo = await newStudent(browser, 'Hugo Espera', MOBILE);
  try {
    await addPhone(gabi.page); await addPhone(hugo.page);
    await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES);
    const session = await createSession(admin.page, state, { title: 'TEST Aula dos avisos', startsAt: daysFromNow(4, 10), capacity: 1 });
    await gabi.page.goto(`/aluno/aulas/${session.id}`); await gabi.page.getByRole('button', { name: 'Confirmar reserva' }).click(); await expect(gabi.page.getByText('Sua reserva está confirmada.')).toBeVisible();
    await hugo.page.goto(`/aluno/aulas/${session.id}`); await hugo.page.getByRole('button', { name: 'Entrar na lista de espera' }).click(); await expect(hugo.page.getByText('Pronto! Você entrou na lista de espera.')).toBeVisible();

    // Message to the class: only who has a reservation.
    let pushes = (await providers()).push;
    await admin.page.goto(`/admin/aulas/${session.id}`); await admin.page.getByLabel('Recado', { exact: true }).fill('Tragam uma toalha, por favor.'); await admin.page.getByRole('button', { name: 'Enviar recado' }).click();
    await admin.page.getByRole('dialog').getByRole('button', { name: 'Enviar', exact: true }).click(); await expect(admin.page.getByText('Recado enviado para 1 aluno')).toBeVisible();
    expect((await mailTo(gabi.email, 'class_message')).text).toContain('Tragam uma toalha, por favor.'); expect(await mailsTo(hugo.email, 'class_message')).toHaveLength(0);
    expect((await providers()).push).toBe(pushes + 1);

    // Gabi gives up: Hugo is told, opens the link of the e-mail and books.
    pushes = (await providers()).push;
    await gabi.page.reload(); await gabi.page.getByRole('button', { name: 'Cancelar reserva' }).click(); await gabi.page.getByRole('button', { name: 'Sim, cancelar reserva' }).click(); await expect(gabi.page.getByText('Sua reserva nesta aula foi cancelada.')).toBeVisible();
    const spot = await mailTo(hugo.email, 'waitlist_spot'); expect((await providers()).push).toBe(pushes + 1);
    await hugo.page.goto(spot.link!); await hugo.page.getByRole('button', { name: 'Confirmar reserva' }).click(); await expect(hugo.page.getByText('Sua reserva está confirmada.')).toBeVisible();

    // The Studio cancels the class.
    pushes = (await providers()).push; await admin.page.goto(`/admin/aulas/${session.id}`); await admin.page.getByRole('button', { name: 'Cancelar aula', exact: true }).click();
    await admin.page.getByRole('button', { name: 'Sim, cancelar a aula', exact: true }).click();
    expect((await mailTo(hugo.email, 'session_cancelled')).subject).toContain('Aula cancelada'); expect(await mailsTo(gabi.email, 'session_cancelled')).toHaveLength(0); expect((await providers()).push).toBe(pushes + 1);
  } finally { for (const person of [admin, gabi, hugo]) { expect(person.issues).toEqual([]); await person.close(); } }
});

test('avisos automáticos: lembrete 2 horas antes e plano vencendo, uma vez só, e respeitando quem desligou', async ({ browser }) => {
  test.setTimeout(150000);
  const state = await harnessState(); const admin = await signedIn(browser, 'admin');
  const iris = await newStudent(browser, 'Iris Lembrete', MOBILE); const joao = await newStudent(browser, 'Joao Quieto', MOBILE);
  try {
    await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES);
    await joao.page.goto('/aluno/perfil'); await joao.page.getByRole('switch', { name: /Lembretes por e-mail/ }).click(); await expect(joao.page.getByText('Lembretes por e-mail desligados.')).toBeVisible();
    const session = await createSession(admin.page, state, { title: 'TEST Aula do lembrete', startsAt: minutesFromNow(100), capacity: 3, bikeIds: state.bikeIds });
    const plans = (await json(await admin.page.request.get('/api/v1/admin/billing'))).data.plans as { id: string; name: string; priceCents: number | null }[]; const plan = plans.find(item => item.name === 'Pacote de 5 aulas')!;
    for (const person of [iris, joao]) {
      await json(await reserveApi(person.page, session.id));
      const student = (await json(await admin.page.request.get(`/api/v1/admin/students?q=${person.name.split(' ')[0]}`))).data.items[0] as { id: string };
      const paid = (await json(await admin.page.request.post('/api/v1/admin/payments', { headers: await actorHeaders(admin.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId: student.id, planId: plan.id, method: 'courtesy' } }))).data as { id: string };
      await control('plan-expires-in-hours', 48, paid.id);
    }
    await control('reserved-hours-ago', 24, session.id);

    expect((await runCron('errado'.repeat(8))).status).toBe(401);
    for (let run = 0; run < 2; run++) expect((await runCron()).status).toBe(200);
    const reminders = await mailsTo(iris.email, 'class_reminder'); expect(reminders).toHaveLength(1); expect(reminders[0].text).toContain('TEST Aula do lembrete');
    expect(await mailsTo(joao.email, 'class_reminder')).toHaveLength(0); expect(await mailsTo(joao.email, 'plan_expiring')).toHaveLength(0);
    // Courtesy plans are announced too, even with the reminders off.
    expect(await mailsTo(joao.email, 'payment_confirmed')).toHaveLength(1);
    // Plan reminders only leave in daytime (08:00 to 20:59 in the Studio's time).
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    expect(await mailsTo(iris.email, 'plan_expiring')).toHaveLength(hour >= 8 && hour <= 20 ? 1 : 0);
    expect((await fetch('http://127.0.0.1:3210/api/health')).status).toBe(200);
  } finally { for (const person of [admin, iris, joao]) { expect(person.issues).toEqual([]); await person.close(); } }
});
