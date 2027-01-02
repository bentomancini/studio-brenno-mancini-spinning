// A teacher creates the account like anybody and, because of the e-mail, enters as administrator:
// runs the classes, but sees nothing about money (payments, plans, prices, revenue), nor the Studio rules,
// the reports and the student area. Only the owners do.
import { test, expect, type Page } from '@playwright/test';
import { DESKTOP, MOBILE, OPEN_POLICIES, actorHeaders, createSession, daysFromNow, harnessState, json, setBilling, setPolicies, signedIn } from './qa-helpers';
import { asaasEvent, freshBrowser, login, mailTo, newStudent, openMailLink, providers, signUp } from './full-helpers';
import { settle, walk } from './layout-walk';

const TEACHER = { name: 'Professor Teste', email: 'professor-teste@example.invalid', password: 'senha-de-teste-123' }; // Listed by harness.mts.
const OWNER_API = /\/api\/v1\/admin\/(billing|plans|memberships|payments|settings|reports|pending-accounts)/; const OWNER_LINKS = 'a[href="/admin/pagamentos"], a[href="/admin/configuracoes"], a[href="/admin/relatorios"], a[href="/admin/aulas/nova"], a[href="/admin/instrutores"], a[href^="/aluno"]';
const MONEY_TEXT = /R\$|receita|\bpix\b|pagamento de|registrar pagamento|ver pagamentos|exportar pagamentos|planos vencendo|plano e aulas restantes|aguardando pagamento/i;
const IPAD = { width: 820, height: 1180 };

test('professor: cria a conta, entra como admin e não vê nada de dinheiro', async ({ browser }, info) => {
  test.setTimeout(900000);
  const state = await harnessState(); const owner = await signedIn(browser, 'admin', DESKTOP); await owner.page.goto('/admin');
  await setPolicies(owner.page, OPEN_POLICIES); await setBilling(owner.page, { requirePlan: false });
  const lesson = await createSession(owner.page, state, { title: 'TEST aula do professor', startsAt: daysFromNow(1, 7), capacity: 1 });
  // A student with a paid plan and another with an open order: what the teacher must not see.
  const paid = await newStudent(browser, 'Aluna Que Pagou', MOBILE); const waiting = await newStudent(browser, 'Aluno Devendo', MOBILE);
  const { plans } = (await json(await paid.page.request.get('/api/v1/me/billing'))).data; const plan = plans.find((item: { name: string }) => item.name === 'Mensal ilimitado');
  for (const person of [paid, waiting]) await json(await person.page.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(person.page), data: { planId: plan.id } }));
  await json(await paid.page.request.post('/api/v1/me/billing/asaas-pix', { headers: await actorHeaders(paid.page), data: {} }));
  const code = (await providers()).asaas.pix.at(-1)!; expect((await asaasEvent({ billingType: 'PIX', value: code.value, pixQrCodeId: code.id })).status).toBe(200);
  const studentId = (await json(await paid.page.request.get('/api/v1/session'))).data.studentId as string;

  const teacher = await freshBrowser(browser, MOBILE); const { page } = teacher;
  await signUp(page, TEACHER); await openMailLink(page, await mailTo(TEACHER.email, 'signup')); await expect(page).toHaveURL(/\/admin$/);
  await page.goto('/admin'); await expect(page.getByRole('heading', { name: 'Início', level: 1 })).toBeVisible();
  const asked: string[] = []; const refused: string[] = [];
  page.on('request', request => { if (OWNER_API.test(request.url())) asked.push(request.url()); }); page.on('response', response => { if (response.status() === 403) refused.push(response.url()); });

  await test.step('nenhuma tela do painel mostra dinheiro, no celular, no iPad e no computador', async () => {
    const screens = ['/admin', '/admin/agenda', '/admin/reservas', '/admin/presencas', '/admin/alunos', `/admin/alunos/${studentId}`, '/admin/bicicletas', `/admin/aulas/${lesson.id}`];
    for (const viewport of [MOBILE, IPAD, DESKTOP]) {
      await page.setViewportSize(viewport);
      for (const path of screens) {
        await page.goto(path); await settle(page); await expect(page.locator('main h1').first(), path).toBeVisible();
        expect(MONEY_TEXT.exec(await page.locator('body').innerText())?.[0] ?? null, `${path} em ${viewport.width}`).toBeNull();
        await expect(page.locator(OWNER_LINKS), path).toHaveCount(0); await expect(page.getByText(/criar aula/i), path).toHaveCount(0);
      }
    }
    // The whole menu, on the phone.
    await page.setViewportSize(MOBILE); await page.goto('/admin'); await page.getByRole('button', { name: /^Mais opções/ }).click(); const menu = page.getByRole('navigation', { name: 'Administração mobile' });
    await expect(menu.getByRole('link')).toHaveText(['Início', 'Agenda', 'Reservas', 'Presenças', 'Alunos', 'Bikes']);
    expect(asked, 'the screens do not even ask').toEqual([]); expect(refused).toEqual([]);
  });

  await test.step('pelo endereço direto e pela API também não', async () => {
    for (const path of ['/admin/pagamentos', '/admin/configuracoes', '/admin/relatorios', '/admin/aulas/nova', '/admin/instrutores']) {
      await page.goto(path); await expect(page.getByRole('heading', { name: 'Acesso não permitido' }), path).toBeVisible(); await expect(page.locator('body')).toContainText('só com os responsáveis pelo Studio');
      await page.getByRole('link', { name: 'Voltar ao painel' }).click(); await expect(page).toHaveURL(/\/admin$/);
    }
    const headers = { ...await actorHeaders(page), 'If-Match': '"1"', 'Idempotency-Key': crypto.randomUUID() }; const month = new Date().toISOString().slice(0, 7);
    for (const [method, path] of [['GET', 'billing'], ['PATCH', 'billing'], ['GET', 'billing/installments'], ['PATCH', 'billing/installments'], ['GET', 'billing/asaas-pix'], ['POST', 'plans'], ['PATCH', `plans/${plan.id}`], ['GET', 'memberships'], ['GET', 'pending-accounts'], ['POST', `pending-accounts/${plan.id}/confirm`], ['GET', 'payments'], ['POST', 'payments'], ['POST', `payments/${plan.id}/confirm`],
      ['POST', `payments/${plan.id}/reject`], ['POST', `payments/${plan.id}/void`], ['GET', 'payments/reviews'], ['POST', 'payments/reviews/evt_1/resolve'], ['GET', 'settings'], ['PATCH', 'settings'], ['GET', `reports/month?month=${month}`], ...['payments', 'reservations'].map(kind => ['GET', `reports/export?kind=${kind}&from=${month}-01&to=${month}-28`])]) {
      const response = await page.request.fetch(`/api/v1/admin/${path}`, { method, headers, ...(method === 'GET' ? {} : { data: {} }) }); expect(response.status(), `${method} ${path}`).toBe(403); expect(await response.text()).not.toMatch(/Cents|38990/);
    }
    // A valid change of the rules, right in everything but who asks: refused, and the rules stay as they were.
    const rules = async () => (await json(await owner.page.request.get('/api/v1/admin/settings'))).data; const before = await rules();
    const change = await page.request.patch('/api/v1/admin/settings', { headers: { ...await actorHeaders(page), 'If-Match': `"${before.version}"` }, data: { policies: { ...before.policies, adminOnBehalf: { mode: 'restricted', allowed: false } } } });
    expect(change.status()).toBe(403); expect(await rules()).toEqual(before);
  });

  await test.step('não cria aula, nem uma nem em série, mas edita e cancela as que existem', async () => {
    const start = daysFromNow(3, 13); const end = new Date(start.getTime() + 45 * 60000); const base = { title: 'TEST aula que não pode nascer', instructorId: state.instructorId, timezone: 'America/Sao_Paulo', capacity: 1, bikeMode: 'none', bikeIds: [state.bikeIds[1]], status: 'published' }; const day = start.toISOString().slice(0, 10);
    const bodies = [['sessions', { ...base, startsAt: start.toISOString(), endsAt: end.toISOString() }], ['session-series', { ...base, startDate: day, startTime: '13:00', endDate: day, endTime: '13:45', untilDate: day }]] as const;
    const send = async (who: Page, path: string, data: object) => who.request.post(`/api/v1/admin/${path}`, { headers: await actorHeaders(who, { 'Idempotency-Key': crypto.randomUUID() }), data });
    for (const [path, data] of bodies) expect((await send(page, path, data)).status(), path).toBe(403);
    const seen = async () => ((await json(await owner.page.request.get(`/api/v1/admin/sessions?from=${start.toISOString()}&to=${new Date(end.getTime() + 60000).toISOString()}`))).data.items as { id: string }[]).length; expect(await seen()).toBe(0);
    // The very same body works for an owner: what refuses is who asks.
    const own = (await json(await send(owner.page, 'sessions', bodies[0][1]))).data as { id: string; version: number }; expect(await seen()).toBe(1);
    await page.goto(`/admin/aulas/${own.id}`); await settle(page); await page.getByRole('button', { name: 'Editar aula' }).click(); const dialog = page.getByRole('dialog'); await expect(dialog.getByLabel('Professor', { exact: true }).locator('option:not([value=""])')).not.toHaveCount(0); await dialog.getByLabel('Nome da aula').fill('TEST aula com outro nome'); await dialog.getByRole('button', { name: /^Salvar/ }).click(); await expect(dialog).toHaveCount(0); await expect(page.getByRole('heading', { name: 'TEST aula com outro nome' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancelar aula' }).click(); await dialog.getByRole('button', { name: 'Sim, cancelar a aula' }).click(); await expect(page.getByText('Aula cancelada. As reservas também foram canceladas')).toBeVisible();
  });

  await test.step('não mexe no cadastro de professores, mas lê a lista para escolher quem dá a aula', async () => {
    const list = async () => (await json(await owner.page.request.get('/api/v1/admin/instructors'))).data.items as { id: string; name: string; version: number }[]; const before = await list(); const one = before.find(item => item.id === state.instructorId)!;
    const headers = { ...await actorHeaders(page), 'If-Match': `"${one.version}"` };
    for (const [method, path, data] of [['POST', 'instructors', { name: 'TEST que não pode nascer' }], ['PATCH', `instructors/${one.id}`, { name: 'TEST trocado' }], ['DELETE', `instructors/${one.id}`, {}]] as const) expect((await page.request.fetch(`/api/v1/admin/${path}`, { method, headers, data })).status(), `${method} ${path}`).toBe(403);
    expect(await list()).toEqual(before); expect((await json(await page.request.get('/api/v1/admin/instructors'))).data.items).toHaveLength(before.length);
    // The same change works for an owner: what refuses is who asks.
    const own = await json(await owner.page.request.patch(`/api/v1/admin/instructors/${one.id}`, { headers: { ...await actorHeaders(owner.page), 'If-Match': `"${one.version}"` }, data: { name: one.name } })); expect(own.data.name).toBe(one.name);
  });
  await test.step('só existe o painel: sem "Ver como aluno", e todo endereço de aluno volta para ele', async () => {
    for (const viewport of [MOBILE, IPAD, DESKTOP]) { await page.setViewportSize(viewport); await page.goto('/admin'); await settle(page); await expect(page.getByText('Ver como aluno')).toHaveCount(0); }
    await page.setViewportSize(MOBILE);
    for (const path of ['/aluno', '/aluno/agenda', '/aluno/reservas', '/aluno/historico', '/aluno/planos', '/aluno/perfil', `/aluno/aulas/${lesson.id}`, '/entrar', '/entrar?returnTo=%2Faluno']) {
      await page.goto(path); await expect(page, path).toHaveURL(/\/admin$/); await expect(page.getByRole('heading', { name: 'Início', level: 1 }), path).toBeVisible();
    }
  });

  await test.step('o trabalho do dia a dia funciona', async () => {
    await page.goto(`/admin/alunos/${studentId}`); await settle(page); await page.getByRole('button', { name: 'Reservar para aluno' }).click();
    const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible(); await dialog.getByRole('button', { name: /Fechar|Cancelar/ }).first().click();
    const made = await json(await page.request.post('/api/v1/admin/reservations', { headers: { ...await actorHeaders(page), 'Idempotency-Key': crypto.randomUUID() }, data: { studentId, sessionId: lesson.id } })); expect(made.data.outcome).toBe('applied');
    await page.goto(`/admin/aulas/${lesson.id}`); await settle(page); await expect(page.getByRole('main')).toContainText('Aluna Que Pagou');
  });

  await test.step('só reserva para quem tem plano; sem plano a tela explica, e os donos continuam podendo', async () => {
    await setBilling(owner.page, { requirePlan: true }); const free = await createSession(owner.page, state, { title: 'TEST aula só com plano', startsAt: daysFromNow(2, 13), capacity: 1, bikeIds: [state.bikeIds[2]] });
    const waitingId = (await json(await waiting.page.request.get('/api/v1/session'))).data.studentId as string; const dialog = page.getByRole('dialog');
    const reserve = async (student: string) => { await page.goto(`/admin/aulas/${free.id}`); await settle(page); await page.getByRole('button', { name: 'Reservar para aluno' }).click(); await expect(dialog.getByText('Só dá para reservar para quem tem plano válido ou aulas restantes.')).toBeVisible(); await dialog.getByLabel('Qual aluno?').selectOption(student); await dialog.getByRole('button', { name: 'Confirmar reserva para aluno' }).click(); await expect(dialog).toHaveCount(0); };
    await reserve(waitingId); const refusal = page.getByText('Nada foi reservado: este aluno não tem plano válido nem aulas restantes para esta aula.'); await expect(refusal).toBeVisible(); await expect(refusal).toBeInViewport(); await expect(page.getByRole('heading', { name: 'Alunos (0)' })).toBeVisible(); expect(MONEY_TEXT.exec(await page.locator('body').innerText())?.[0] ?? null).toBeNull();
    await reserve(studentId); await expect(page.getByRole('heading', { name: 'Alunos (1)' })).toBeVisible(); await expect(refusal).toHaveCount(0);
    const other = await createSession(owner.page, state, { title: 'TEST aula do dono', startsAt: daysFromNow(2, 15), capacity: 1, bikeIds: [state.bikeIds[2]] }); await owner.page.goto(`/admin/aulas/${other.id}`); await settle(owner.page); await owner.page.getByRole('button', { name: 'Reservar para aluno' }).click(); const own = owner.page.getByRole('dialog'); await expect(own.getByText('Só dá para reservar para quem')).toHaveCount(0); await own.getByLabel('Qual aluno?').selectOption(waitingId); await own.getByRole('button', { name: 'Confirmar reserva para aluno' }).click(); await expect(owner.page.getByRole('heading', { name: 'Alunos (1)' })).toBeVisible();
    await setBilling(owner.page, { requirePlan: false });
  });

  await test.step('aluno com pacote dividido: o professor não vê com quem nem quantas aulas; aulas recebidas não abrem a área do aluno para ele', async () => {
    const shared = plans.find((item: { name: string }) => item.name === 'Pacote de 20 aulas'); const pack = (await json(await owner.page.request.post('/api/v1/admin/payments', { headers: await actorHeaders(owner.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { studentId, planId: shared.id, method: 'pix' } }))).data as { id: string };
    await json(await paid.page.request.post('/api/v1/me/credits/share', { headers: await actorHeaders(paid.page, { 'Idempotency-Key': crypto.randomUUID() }), data: { paymentId: pack.id, email: TEACHER.email, credits: 2 } }));
    await page.goto(`/admin/alunos/${studentId}`); await settle(page); await expect(page.locator('body')).not.toContainText(/Enviou aulas|com outras pessoas|aulas restantes/); expect(MONEY_TEXT.exec(await page.locator('body').innerText())).toBeNull();
    await page.goto((await mailTo(TEACHER.email, 'classes_received')).link!); await expect(page).toHaveURL(/\/admin$/); await expect(page.getByRole('heading', { name: 'Início', level: 1 })).toBeVisible();
  });

  await test.step('esqueci a senha: sem a tela de Perfil, é por aqui que o professor troca a senha', async () => {
    const other = await freshBrowser(browser, MOBILE); await other.page.goto('/recuperar-senha'); await other.page.getByLabel('E-mail', { exact: true }).fill(TEACHER.email); await other.page.getByRole('button', { name: 'Enviar link por e-mail' }).click();
    await openMailLink(other.page, await mailTo(TEACHER.email, 'recovery')); await other.page.getByLabel('Nova senha', { exact: true }).fill('senha-nova-do-professor'); await other.page.getByRole('textbox', { name: 'Confirme a nova senha' }).fill('senha-nova-do-professor');
    await other.page.getByRole('button', { name: 'Salvar nova senha' }).click(); await expect(other.page.getByText('Senha atualizada.')).toBeVisible(); await login(other.page, TEACHER.email, 'senha-nova-do-professor'); await expect(other.page).toHaveURL(/\/admin$/); await expect(other.page.getByRole('heading', { name: 'Início', level: 1 })).toBeVisible();
    expect(other.issues).toEqual([]); await other.close();
    // The old phone is signed out; the teacher enters again with the new password.
    await login(page, TEACHER.email, 'senha-nova-do-professor'); await expect(page).toHaveURL(/\/admin$/);
  });

  await test.step('as telas que mudaram cabem em todos os tamanhos', async () => {
    const report = new Map<string, string[]>();
    for (const [path, name] of [['/admin', 'inicio'], ['/admin/alunos', 'alunos'], [`/admin/alunos/${studentId}`, 'ficha'], ['/admin/relatorios', 'sem acesso']]) await walk({ page, close: teacher.close }, 'professor', path, name, report, info);
    await page.setViewportSize(MOBILE); expect([...report].map(([problem, devices]) => `${problem} (${devices.join(', ')})`)).toEqual([]);
  });

  await test.step('Bento e Brenno continuam vendo tudo', async () => {
    const seen = async (target: Page, path: string, text: RegExp) => { await target.goto(path); await settle(target); await expect(target.locator('body')).toContainText(text); };
    await seen(owner.page, '/admin', /Pagamentos/); await seen(owner.page, '/admin/configuracoes', /Quando o aluno pode reservar/); await seen(owner.page, '/admin/instrutores', /Adicionar professor/); await seen(owner.page, '/admin/relatorios', /Receita/);
    const [file] = await Promise.all([owner.page.waitForEvent('download'), owner.page.getByRole('button', { name: 'Exportar reservas' }).click()]); expect(file.suggestedFilename()).toMatch(/^studio-reservations-/);
    await seen(owner.page, `/admin/alunos/${studentId}`, /389,90/); await seen(owner.page, '/admin/pagamentos', /Aluno Devendo/);
    await owner.page.goto('/admin/agenda'); await owner.page.getByRole('link', { name: 'Criar aula' }).click(); await expect(owner.page.getByRole('dialog', { name: 'Criar aula' })).toBeVisible();
    await owner.page.goto('/admin'); await owner.page.getByRole('link', { name: 'Ver como aluno' }).first().click(); await expect(owner.page).toHaveURL(/\/aluno$/); await expect(owner.page.getByRole('link', { name: 'Painel', exact: true })).toBeVisible();
  });
  expect(teacher.issues).toEqual([]);
  for (const person of [teacher, paid, waiting, owner]) await person.close();
});
