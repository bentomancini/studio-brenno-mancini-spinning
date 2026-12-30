// Sharing the pack of 20 outside the straight path: two packs, a balance that changes with the window open,
// many people, waitlist, a class cancelled by the Studio, an erased account and every size of screen.
import { test, expect, type Browser, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, OPEN_POLICIES, actorHeaders, createSession, daysFromNow, harnessState, json, reserveApi, setBilling, setPolicies, signedIn } from './qa-helpers';
import { control, mailsTo, mailTo, newStudent } from './full-helpers';
import { inspect, settle } from './layout-walk';

const PACK = 'Pacote de 20 aulas';
const idOf = async (page: Page) => (await json(await page.request.get('/api/v1/session'))).data.studentId as string;
const share = (page: Page) => page.getByRole('region', { name: 'Dividir com a família' });
const membership = async (page: Page) => (await json(await page.request.get('/api/v1/me/billing'))).data.membership as { credits: number; status: string; shared: { given: { credits: number; left: number }[]; received: { credits: number; left: number; studentName: string }[] } };
async function studio(browser: Browser) {
  const state = await harnessState(); const admin = await signedIn(browser, 'admin', DESKTOP); await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES); await setBilling(admin.page, { requirePlan: true });
  const plans = (await json(await admin.page.request.get('/api/v1/admin/billing'))).data.plans as { id: string; name: string }[];
  const post = async (path: string, data: unknown, headers: Record<string, string> = {}) => (await json(await admin.page.request.post(`/api/v1/admin/${path}`, { headers: await actorHeaders(admin.page, headers), data }))).data;
  return { state, admin, post, give: (studentId: string, name = PACK) => post('payments', { studentId, planId: plans.find(plan => plan.name === name)!.id, method: 'pix' }, { 'Idempotency-Key': crypto.randomUUID() }) as Promise<{ id: string }> };
}
const send = async (page: Page, paymentId: string, email: string, credits: number) => page.request.post('/api/v1/me/credits/share', { headers: await actorHeaders(page, { 'Idempotency-Key': crypto.randomUUID() }), data: { paymentId, email, credits } });

test('dois pacotes de 20, saldo que muda com a janela aberta e muitos envios seguidos', async ({ browser }) => {
  test.setTimeout(240000); const { admin, give } = await studio(browser);
  const owner = await newStudent(browser, 'Dora Dois Pacotes', MOBILE); const guest = await newStudent(browser, 'Gil Convidado', MOBILE); const { page } = owner; const ownerId = await idOf(page); const dialog = page.getByRole('dialog');
  const fill = async (amount: string, email = guest.email) => { await dialog.getByLabel('E-mail da pessoa').fill(email); await dialog.getByLabel('Quantas aulas').fill(amount); await dialog.getByRole('button', { name: 'Enviar aulas' }).click(); };

  await test.step('o saldo mudou em outro aparelho com a janela aberta: a janela mostra o saldo de agora', async () => {
    const first = await give(ownerId); await control('plan-expires-in-hours', 240, first.id); await page.goto('/aluno/planos'); await share(page).getByRole('button', { name: 'Enviar aulas' }).click(); await expect(dialog).toContainText('Você tem 20 aulas para enviar');
    await json(await send(page, first.id, guest.email, 17));
    await fill('5'); await expect(dialog.getByRole('alert')).toContainText('Você não tem mais tantas aulas para enviar.'); await expect(dialog).toContainText('Você tem 3 aulas para enviar');
    await fill('4'); await expect(dialog.getByText('Você tem 3 aulas para enviar.')).toBeVisible(); await fill('2'); await expect(share(page).getByRole('status')).toContainText('Pronto! Gil C. recebeu 2 aulas.');
  });

  await test.step('com dois pacotes, a pessoa escolhe de qual enviar', async () => {
    await give(ownerId); await page.reload(); await expect(page.getByRole('region', { name: 'Seu plano atual' })).toContainText(/21aulas restantes: 1 vence em \d{2}\/\d{2}\/\d{4} e as outras, depois\./);
    await page.goto('/aluno'); await expect(page.getByRole('link', { name: /21 aulas restantes · 1 vence em \d{2}\/\d{2}/ })).toBeVisible(); await page.goto('/aluno/planos'); await share(page).getByRole('button', { name: 'Enviar aulas' }).click();
    const which = dialog.getByLabel('De qual pacote'); await expect(which.getByRole('option')).toHaveText([/^1 aula, até \d{2}\/\d{2}\/\d{4}$/, /^20 aulas, até \d{2}\/\d{2}\/\d{4}$/]);
    await fill('6'); await expect(dialog.getByText('Este pacote tem 1 aula para enviar.')).toBeVisible();
    await which.selectOption({ index: 1 }); await fill('6'); await expect(share(page).getByRole('status')).toContainText('Pronto! Gil C. recebeu 6 aulas.'); await expect(share(page).getByRole('article')).toHaveCount(2);
    expect((await membership(guest.page)).credits).toBe(25); expect((await membership(page)).credits).toBe(15);
    // The classes that end first are used first, and the person sees one line for each pack.
    await guest.page.goto('/aluno/planos'); await expect(guest.page.getByRole('region', { name: 'Seu plano atual' })).toContainText(/25aulas restantes: 19 vencem em \d{2}\/\d{2}\/\d{4} e as outras, depois\./); await expect(guest.page.getByText(/Dora P\. enviou 19 aulas para você/)).toBeVisible(); await expect(guest.page.getByText(/Dora P\. enviou 6 aulas para você/)).toBeVisible();
  });

  await test.step('muitos envios seguidos: a tela pede para esperar e nada se perde', async () => {
    const before = (await membership(page)).credits; const packs = (await json(await page.request.get('/api/v1/me/billing'))).data.payments as { id: string; creditsLeft: number }[]; const pack = packs.find(item => item.creditsLeft > 5)!; const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await send(page, pack.id, guest.email, 1)).status()); const done = codes.filter(code => code === 200).length; expect(codes.at(-1)).toBe(429); expect((await membership(page)).credits).toBe(before - done);
    await page.reload(); await share(page).getByRole('button', { name: 'Enviar aulas' }).click(); await fill('1'); await expect(dialog.getByRole('alert')).toContainText('Aguarde um minuto'); await expect(dialog.getByLabel('E-mail da pessoa')).toHaveValue(guest.email); expect((await membership(page)).credits).toBe(before - done);
  });
  expect(owner.issues.filter(issue => !/409|429|Failed to load resource/.test(issue))).toEqual([]); expect(guest.issues).toEqual([]); for (const person of [owner, guest, admin]) await person.close();
});

test('aula recebida: lista de espera, aula cancelada pelo Studio e conta apagada', async ({ browser }) => {
  test.setTimeout(240000); const { state, admin, post, give } = await studio(browser);
  const owner = await newStudent(browser, 'Olga Compradora', MOBILE); const guest = await newStudent(browser, 'Nina Sobrinha', MOBILE); const rival = await newStudent(browser, 'Rui Rival', MOBILE);
  const pack = await give(await idOf(owner.page)); await give(await idOf(rival.page), 'Pacote de 5 aulas'); await json(await send(owner.page, pack.id, guest.email, 1));
  const full = await createSession(admin.page, state, { title: 'TEST aula disputada', startsAt: daysFromNow(3, 8), capacity: 1 }); const { page } = guest;

  await test.step('com uma aula recebida entra na lista de espera, é avisada e reserva', async () => {
    await json(await reserveApi(rival.page, full.id)); await page.goto(`/aluno/aulas/${full.id}`); await page.getByRole('button', { name: 'Entrar na lista de espera' }).click(); await expect(page.getByText('Pronto! Você entrou na lista de espera.')).toBeVisible();
    await rival.page.goto(`/aluno/aulas/${full.id}`); await rival.page.getByRole('button', { name: 'Cancelar reserva' }).click(); await rival.page.getByRole('button', { name: 'Sim, cancelar reserva' }).click(); await expect(rival.page.getByText('Sua reserva nesta aula foi cancelada.')).toBeVisible();
    await page.goto((await mailTo(guest.email, 'waitlist_spot')).link!); await page.getByRole('button', { name: 'Confirmar reserva' }).click(); await expect(page.getByText('Sua reserva está confirmada.')).toBeVisible(); expect(await membership(page)).toMatchObject({ credits: 0 });
  });

  await test.step('sem aulas sobrando, a tela explica e não deixa reservar', async () => {
    const other = await createSession(admin.page, state, { title: 'TEST outra aula', startsAt: daysFromNow(4, 8), capacity: 2, bikeIds: state.bikeIds.slice(0, 2) }); await page.goto(`/aluno/aulas/${other.id}`); await expect(page.getByRole('link', { name: 'Ver planos' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Confirmar reserva' })).toBeDisabled();
    await page.goto('/aluno/planos'); await settle(page); await expect(page.getByRole('heading', { name: 'Nenhum plano ativo' })).toBeVisible(); await page.goto('/aluno'); await settle(page); await expect(page.getByRole('main')).not.toContainText('undefined');
  });

  await test.step('o Studio cancela a aula: ela volta para quem recebeu, não para quem comprou', async () => {
    await admin.page.goto(`/admin/aulas/${full.id}`); await admin.page.getByRole('button', { name: 'Cancelar aula', exact: true }).click(); await admin.page.getByRole('button', { name: 'Sim, cancelar a aula', exact: true }).click();
    expect((await mailTo(guest.email, 'session_cancelled')).text).toContain('voltou para o seu saldo'); expect(await membership(page)).toMatchObject({ credits: 1, status: 'active' }); expect((await membership(owner.page)).credits).toBe(19); expect(await mailsTo(owner.email, 'session_cancelled')).toHaveLength(0);
  });

  await test.step('quem comprou apaga a conta: as aulas enviadas continuam com quem recebeu, sem o nome', async () => {
    const id = await idOf(owner.page); const file = (await json(await admin.page.request.get(`/api/v1/admin/students/${id}`))).data as { version: number }; await post(`students/${id}/anonymize`, { confirm: 'ANONIMIZAR' }, { 'If-Match': `"${file.version}"` });
    await page.goto('/aluno'); await expect(page.getByRole('link', { name: /1 aula restante/ })).toBeVisible(); await expect(page.locator('body')).not.toContainText('Olga'); await page.goto('/aluno/planos'); await settle(page); await expect(page.locator('body')).not.toContainText('Olga'); await expect(page.getByRole('region', { name: 'Seu plano atual' })).toContainText('Plano ativo');
    const last = await createSession(admin.page, state, { title: 'TEST depois', startsAt: daysFromNow(5, 8), capacity: 1 }); await page.goto(`/aluno/aulas/${last.id}`); await page.getByRole('button', { name: 'Confirmar reserva' }).click(); await expect(page.getByText('Sua reserva está confirmada.')).toBeVisible();
  });
  expect(guest.issues).toEqual([]); for (const person of [guest, rival, admin, owner]) await person.close();
});

test('as janelas de dividir cabem em todos os tamanhos, com nomes e e-mails compridos', async ({ browser }, info) => {
  test.setTimeout(300000); const { admin, give } = await studio(browser); const report = new Map<string, string[]>();
  const owner = await newStudent(browser, 'Maria Aparecida Wolfeschlegelsteinhausenbergerdorff', MOBILE); const guest = await newStudent(browser, 'Bartholomeuzinhodasilvasauro Albuquerque', MOBILE); const { page } = owner; const id = await idOf(page); const dialog = page.getByRole('dialog');
  const first = await give(id); await control('plan-expires-in-hours', 240, first.id); await give(id); await json(await send(page, first.id, guest.email, 7));
  await page.goto('/aluno/planos'); await settle(page); await inspect(page, 'planos com divisao', report, info);
  await share(page).getByRole('button', { name: 'Enviar aulas' }).click(); await inspect(page, 'enviar aulas', report, info);
  await dialog.getByRole('button', { name: 'Enviar aulas' }).click(); await inspect(page, 'enviar aulas com erro', report, info);
  await dialog.getByLabel('E-mail da pessoa').fill(`${'um-e-mail-muito-comprido-mesmo-'.repeat(3)}@example.invalid`); await dialog.getByRole('button', { name: 'Enviar aulas' }).click(); await expect(dialog.getByRole('alert')).toBeVisible(); await inspect(page, 'enviar aulas sem conta', report, info);
  page.once('dialog', prompt => void prompt.accept()); await dialog.getByRole('button', { name: 'Cancelar' }).click(); await share(page).getByRole('button', { name: /Pegar de volta/ }).click(); await inspect(page, 'pegar de volta', report, info);
  for (const [path, name] of [['/aluno', 'inicio de quem recebeu'], ['/aluno/planos', 'planos de quem recebeu']]) { await guest.page.goto(path); await settle(guest.page); await inspect(guest.page, name, report, info); }
  await admin.page.goto(`/admin/alunos/${id}`); await settle(admin.page); await inspect(admin.page, 'ficha no admin', report, info);
  expect([...report].map(([problem, devices]) => `${problem} (${devices.join(', ')})`)).toEqual([]); for (const person of [owner, guest, admin]) await person.close();
});