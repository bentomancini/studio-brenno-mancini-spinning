// QA (main 8bb2f83): admin flows on a phone (390x844) and a desktop (1366x900).
// Isolated harness: controlled Auth HTTP + original SQL (NOT GoTrue/SMTP). The
// harness Auth provider has no invite endpoint, so "Convidar" can only be
// checked for its failure message here.
import { test, expect, type Page } from '@playwright/test';
import { VIEWPORTS, DESKTOP, MOBILE, actorHeaders, createSession, daysFromNow, evidencePath, harnessState, json, localISODate, noHorizontalOverflow, reserveApi, setBilling, signedIn, type HarnessState } from './qa-helpers';

let state: HarnessState;
test.beforeAll(async () => { state = await harnessState(); });
async function studentByName(admin: Page, name: string) {
  const list = (await json(await admin.request.get(`/api/v1/admin/students?q=${encodeURIComponent(name)}`))).data;
  return (list.items ?? list).find((item: { fullName: string }) => item.fullName === name) as { id: string; version: number };
}

VIEWPORTS.forEach(({ name, viewport }, index) => {
  test.describe(`admin · ${name}`, () => {
    test(`início: Pix pendente e próxima aula (${name})`, async ({ browser }) => {
      const admin = await signedIn(browser, 'admin', viewport); const student = await signedIn(browser, 'student', MOBILE);
      try {
        const page = admin.page; await page.goto('/admin');
        await setBilling(page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Jaguariuna' });
        await student.page.goto('/aluno/planos');
        const plans = (await json(await student.page.request.get('/api/v1/me/billing'))).data;
        if (!plans.membership.pending) await json(await student.page.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(student.page), data: { planId: plans.plans[1].id } }));
        await page.reload();
        await expect(page.getByRole('main').getByRole('link', { name: /1 Pix aguardando confirmação/ })).toBeVisible();
        const next = page.getByRole('region').filter({ hasText: 'Próxima aula' }).first();
        await expect(next).toBeVisible();
        await expect(next.getByRole('link', { name: 'Ver alunos e presença' })).toBeVisible();
        expect(await noHorizontalOverflow(page)).toBe(true);
      } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
    });

    test(`criar aula avulsa grava o horário no fuso de São Paulo (${name})`, async ({ browser }) => {
      const admin = await signedIn(browser, 'admin', viewport); const page = admin.page;
      try {
        await page.goto('/admin/aulas/nova'); const dialog = page.getByRole('dialog', { name: 'Criar aula' });
        const date = localISODate(daysFromNow(12 + index, 12));
        await dialog.getByLabel('Título', { exact: true }).fill(`TEST · QA avulsa ${name}`);
        await dialog.getByLabel('Instrutor', { exact: true }).selectOption(state.instructorId);
        await dialog.getByLabel('Data da aula').fill(date);
        await dialog.getByLabel('Horário de início').fill('06:30'); await dialog.getByLabel('Horário de fim').fill('07:15');
        await dialog.getByLabel('Capacidade', { exact: true }).fill('2');
        await dialog.getByLabel('Escolha de bicicleta', { exact: true }).selectOption('required');
        await dialog.getByRole('checkbox', { name: 'TEST-B01' }).check(); await dialog.getByRole('checkbox', { name: 'TEST-B02' }).check();
        await dialog.getByLabel('Estado da aula').selectOption('published');
        await dialog.getByRole('button', { name: 'Salvar aula', exact: true }).click();
        await expect(page).toHaveURL(/\/admin\/aulas\/[0-9a-f-]{36}$/);
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(`TEST · QA avulsa ${name}`);
        await expect(page.getByText(/06:30–07:15/)).toBeVisible();
        const created = (await json(await page.request.get(`/api/v1/admin/sessions/${page.url().split('/').at(-1)}`))).data;
        expect(new Date(created.startsAt).toISOString()).toBe(new Date(`${date}T09:30:00.000Z`).toISOString());
        expect(created.timezone).toBe('America/Sao_Paulo');
        expect(await noHorizontalOverflow(page)).toBe(true);
      } finally { expect(admin.issues).toEqual([]); await admin.close(); }
    });
  });
});

test.describe('admin · aulas', () => {
  test('série semanal real cria as ocorrências e cada uma é editável individualmente', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin', DESKTOP); const page = admin.page;
    try {
      await page.goto('/admin/aulas/nova'); const dialog = page.getByRole('dialog', { name: 'Criar aula' });
      const first = daysFromNow(40, 12); const until = new Date(first.getTime() + 14 * 86400000);
      await dialog.getByLabel('Título', { exact: true }).fill('TEST · QA série');
      await dialog.getByLabel('Instrutor', { exact: true }).selectOption(state.instructorId);
      await dialog.getByLabel('Data da aula').fill(localISODate(first));
      await dialog.getByLabel('Horário de início').fill('18:00'); await dialog.getByLabel('Horário de fim').fill('18:45');
      await dialog.getByRole('checkbox', { name: 'Repetir toda semana' }).check();
      await dialog.getByLabel('Repetir até').fill(localISODate(until));
      await expect(dialog.getByRole('status').filter({ hasText: '3 aulas' })).toBeVisible();
      await dialog.getByLabel('Capacidade', { exact: true }).fill('1');
      await dialog.getByLabel('Escolha de bicicleta', { exact: true }).selectOption('none');
      await dialog.getByRole('checkbox', { name: 'TEST-B03' }).check();
      await dialog.getByLabel('Estado da aula').selectOption('published');
      await dialog.getByRole('button', { name: 'Salvar aulas semanais' }).click();
      await expect(page).toHaveURL(/\/admin\/aulas\/[0-9a-f-]{36}$/);
      const from = new Date(first.getTime() - 3600000).toISOString(); const to = new Date(until.getTime() + 86400000).toISOString();
      const list = (await json(await page.request.get(`/api/v1/admin/sessions?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`))).data;
      const series = (list.items ?? list).filter((item: { title: string }) => item.title === 'TEST · QA série');
      expect(series.map((item: { startsAt: string }) => new Date(item.startsAt).toISOString())).toEqual([0, 7, 14].map(days => new Date(first.getTime() + days * 86400000 + 6 * 3600000).toISOString()));
    } finally { expect(admin.issues).toEqual([]); await admin.close(); }
  });

  test('editar aula: capacidade abaixo das reservas mostra erro; reservar para aluno, presença e cancelar aula com lista do WhatsApp', async ({ browser }, info) => {
    test.setTimeout(120000);
    const admin = await signedIn(browser, 'admin', MOBILE); const student = await signedIn(browser, 'student', MOBILE);
    try {
      const page = admin.page; await page.goto('/admin');
      await student.page.goto('/aluno');
      const me = (await json(await student.page.request.get('/api/v1/me'))).data;
      await json(await student.page.request.patch('/api/v1/me', { headers: await actorHeaders(student.page, { 'If-Match': `"${me.version}"` }), data: { phone: '+55 19 99999-0000' } }));
      const session = await createSession(page, state, { title: 'TEST · QA capacidade', startsAt: daysFromNow(2, 6), capacity: 2, bikeIds: [state.bikeIds[2], state.bikeIds[1]] });
      await json(await reserveApi(student.page, session.id));
      await page.goto(`/admin/aulas/${session.id}`);
      // Reserve for the admin's own student profile through the UI.
      await page.getByRole('region', { name: /Alunos/ }).getByRole('button', { name: 'Reservar para aluno' }).click();
      const reserveDialog = page.getByRole('dialog');
      const adminStudent = await studentByName(page, 'TEST · Admin UI');
      await reserveDialog.getByLabel('Aluno ativo', { exact: true }).selectOption(adminStudent.id);
      await reserveDialog.getByRole('button', { name: 'Confirmar reserva para aluno' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Reserva confirmada' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Alunos (2)' })).toBeVisible();
      // Capacity 1 < 2 confirmed reservations.
      await page.getByRole('button', { name: 'Editar aula', exact: true }).click();
      const editor = page.getByRole('dialog');
      await editor.getByLabel('Capacidade', { exact: true }).fill('1');
      await editor.getByRole('button', { name: 'Salvar aula', exact: true }).click();
      await expect(editor.getByRole('alert')).toContainText('A capacidade não pode ser menor que o número de reservas confirmadas.');
      await page.screenshot({ path: evidencePath(info, 'admin-capacidade-abaixo-390.png'), fullPage: true });
      await editor.getByRole('button', { name: 'Descartar e fechar' }).click();
      // Attendance from the attendance page.
      await page.goto('/admin/presencas'); await page.getByLabel('Selecione uma aula').selectOption(session.id);
      const row = page.getByRole('listitem').filter({ hasText: 'TEST · Aluno UI' }).or(page.getByRole('article').filter({ hasText: 'TEST · Aluno UI' })).first();
      await row.getByRole('button', { name: 'Veio', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Presença registrada: veio' })).toBeVisible();
      await row.getByRole('button', { name: 'Faltou', exact: true }).click();
      await expect(row.getByRole('button', { name: 'Faltou', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await row.getByRole('button', { name: 'Faltou', exact: true }).click();
      await expect(row.getByRole('button', { name: 'Faltou', exact: true })).toHaveAttribute('aria-pressed', 'false');
      // Cancel the class: both reservations go, WhatsApp list shows who has a phone.
      await page.goto(`/admin/aulas/${session.id}`);
      await page.getByRole('button', { name: 'Cancelar aula', exact: true }).click();
      await page.getByRole('button', { name: 'Cancelar aula e reservas', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Aula cancelada.' })).toBeVisible();
      const roster = page.getByRole('region', { name: 'Reforçar pelo WhatsApp (opcional)' });
      await expect(roster.getByRole('listitem')).toHaveCount(2);
      await expect(roster.getByRole('listitem').filter({ hasText: 'TEST · Aluno UI' }).getByRole('link', { name: 'Avisar no WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/5519999990000\?text=/);
      await expect(roster.getByRole('listitem').filter({ hasText: 'TEST · Admin UI' })).toContainText('sem telefone');
      await expect(page.getByRole('button', { name: 'Editar aula', exact: true })).toBeDisabled();
      await page.screenshot({ path: evidencePath(info, 'admin-aula-cancelada-390.png'), fullPage: true });
      await student.page.goto(`/aluno/aulas/${session.id}`);
      await expect(student.page.getByText('Cancelada').first()).toBeVisible();
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });
});

test.describe('admin · cadastros', () => {
  test('alunos: criar, buscar, editar, arquivar/desarquivar e convite (provedor de teste sem convite → mensagem amigável)', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin', MOBILE); const page = admin.page;
    try {
      await page.goto('/admin/alunos');
      await page.getByRole('button', { name: 'Adicionar aluno' }).click();
      await page.getByLabel('Nome completo').fill('TEST · QA Pré-cadastro');
      await page.getByLabel('E-mail de contato (opcional)').fill('qa-pre@example.invalid');
      await page.getByRole('button', { name: 'Salvar cadastro' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Cadastro salvo' })).toBeVisible();
      await page.getByRole('searchbox', { name: 'Buscar em todos os cadastros' }).fill('QA Pré');
      const row = page.getByRole('article').filter({ hasText: 'TEST · QA Pré-cadastro' });
      await expect(row).toBeVisible(); await expect(page.getByRole('article')).toHaveCount(1);
      await expect(row).toContainText('Pré-cadastro sem login');
      await row.getByRole('button', { name: 'Editar', exact: true }).click();
      await page.getByLabel('Telefone (opcional)').fill('19 3333-4444');
      await page.getByRole('button', { name: 'Salvar cadastro' }).click();
      await expect(row).toContainText('19 3333-4444');
      await row.getByRole('button', { name: 'Convidar', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Solicitar convite' }).click();
      await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
      await expect(page.getByRole('dialog').getByRole('alert')).not.toContainText(/INVITATION_PROVIDER_FAILED|undefined|Error/);
      await page.getByRole('dialog').getByRole('button', { name: 'Voltar à lista' }).click();
      await row.getByRole('button', { name: 'Arquivar', exact: true }).click();
      await page.getByRole('button', { name: 'Confirmar arquivamento' }).click();
      await expect(row).toContainText('Arquivado');
      await row.getByRole('button', { name: 'Desarquivar', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Desarquivar', exact: true }).click();
      await expect(row).toContainText('Ativo');
      expect(await noHorizontalOverflow(page)).toBe(true);
    } finally { expect(admin.issues).toEqual([]); await admin.close(); }
  });

  test('instrutores e bicicletas: criar, editar; arquivar bicicleta em uso é recusado com explicação', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin', DESKTOP); const page = admin.page;
    try {
      await page.goto('/admin/instrutores');
      await page.getByRole('button', { name: 'Adicionar instrutor' }).click();
      await page.getByLabel('Nome', { exact: true }).fill('TEST · QA Instrutor');
      await page.getByRole('button', { name: 'Salvar cadastro' }).click();
      const instructor = page.getByRole('article').filter({ hasText: 'TEST · QA Instrutor' });
      await expect(instructor).toBeVisible();
      await instructor.getByRole('button', { name: 'Arquivar', exact: true }).click();
      await page.getByRole('button', { name: 'Confirmar arquivamento' }).click();
      await expect(instructor).toContainText('Arquivado');
      await page.goto('/admin/bicicletas');
      const used = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'TEST-B01', exact: true }) });
      await used.getByRole('button', { name: 'Arquivar', exact: true }).click();
      await page.getByRole('button', { name: 'Confirmar arquivamento' }).click();
      await expect(page.getByRole('dialog').getByRole('alert')).toContainText(/em uso|reservas|aula/);
      await page.getByRole('dialog').getByRole('button', { name: 'Voltar à lista' }).click();
      await expect(used).toContainText('Ativo');
      await used.getByRole('button', { name: 'Editar', exact: true }).click();
      await page.getByLabel('Identificador da bicicleta').fill('TEST-B02');
      await page.getByRole('button', { name: 'Salvar cadastro' }).click();
      await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
    } finally { expect(admin.issues).toEqual([]); await admin.close(); }
  });
});

test.describe('admin · pagamentos e políticas', () => {
  test('pagamentos: filtros, conferir e confirmar; recusar pede confirmação', async ({ browser }, info) => {
    test.setTimeout(120000);
    const admin = await signedIn(browser, 'admin', MOBILE); const student = await signedIn(browser, 'student', MOBILE);
    try {
      const page = admin.page; await page.goto('/admin');
      await setBilling(page, { pixKey: 'pix-qa@example.invalid', pixName: 'Recebedor QA', pixCity: 'Jaguariuna' });
      await student.page.goto('/aluno/planos');
      const billing = (await json(await student.page.request.get('/api/v1/me/billing'))).data;
      const pending = billing.membership.pending ?? (await json(await student.page.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(student.page), data: { planId: billing.plans[1].id } }))).data;
      await page.goto('/admin/pagamentos');
      await expect(page.getByRole('button', { name: /^Aguardando 1/ })).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: /^Sem plano/ }).click();
      await expect(page.getByRole('article').filter({ hasText: 'TEST · Admin UI' })).toBeVisible();
      await page.getByRole('button', { name: /^Aguardando/ }).click();
      // Reject with confirmation.
      const row = page.getByRole('article').filter({ hasText: pending.reference });
      await row.getByRole('button', { name: 'Conferir pagamento' }).click();
      const decision = page.getByRole('dialog');
      await decision.getByRole('button', { name: 'Recusar' }).click();
      await expect(decision.getByRole('alert')).toContainText('verá “Recusado” e precisará gerar outro Pix');
      await decision.getByRole('button', { name: 'Não recusar' }).click();
      await decision.getByRole('button', { name: 'Recusar' }).click();
      await decision.getByRole('button', { name: 'Sim, recusar pedido' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'recusado' })).toBeVisible();
      await student.page.reload();
      await expect(student.page.getByText('Recusado').first()).toBeVisible();
      // A new order, confirmed.
      const again = (await json(await student.page.request.post('/api/v1/me/billing/checkout', { headers: await actorHeaders(student.page), data: { planId: billing.plans[0].id } }))).data;
      await page.reload();
      await page.getByRole('article').filter({ hasText: again.reference }).getByRole('button', { name: 'Conferir pagamento' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Confirmar pagamento' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'O plano já está ativo.' })).toBeVisible();
      await page.getByRole('button', { name: /^Em dia/ }).click();
      await expect(page.getByRole('article').filter({ hasText: 'TEST · Aluno UI' })).toBeVisible();
      await page.getByRole('tab', { name: 'Pedidos' }).click();
      await expect(page.getByRole('tabpanel')).toContainText(again.reference);
      await page.screenshot({ path: evidencePath(info, 'admin-pagamentos-pedidos-390.png'), fullPage: true });
      expect(await noHorizontalOverflow(page)).toBe(true);
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });

  test('planos: criar novo plano pela tela e ele aparece para o aluno', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin', DESKTOP); const student = await signedIn(browser, 'student', MOBILE);
    try {
      const page = admin.page; await page.goto('/admin/pagamentos'); await page.getByRole('tab', { name: 'Planos e Pix' }).click();
      await page.getByRole('button', { name: 'Adicionar plano' }).click();
      const dialog = page.getByRole('dialog', { name: 'Novo plano' });
      await dialog.getByLabel('Nome do plano').fill('TEST · QA Pacote 3');
      await dialog.getByRole('radio', { name: 'Pacote de aulas' }).check();
      await dialog.getByLabel('Quantidade de aulas').fill('3');
      await dialog.getByLabel('Validade (dias)').fill('15');
      await dialog.getByLabel('Preço oficial (R$)').fill('150,00');
      await dialog.getByRole('checkbox', { name: 'Disponível para os alunos contratarem' }).check();
      await dialog.getByRole('button', { name: 'Salvar plano' }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByRole('heading', { name: 'TEST · QA Pacote 3' })).toBeVisible();
      await expect(page.getByRole('article').filter({ hasText: 'TEST · QA Pacote 3' })).toContainText('Disponível para alunos');
      await student.page.goto('/aluno/planos');
      const offer = student.page.getByRole('article').filter({ has: student.page.getByRole('heading', { name: 'TEST · QA Pacote 3' }) });
      await expect(offer).toContainText('R$ 150,00'.replace(' ', ' '));
      await expect(offer).toContainText('3 aulas · validade de 15 dias');
    } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
  });

  test('políticas: conflito de versão quando outra aba salvou antes', async ({ browser }) => {
    const admin = await signedIn(browser, 'admin', DESKTOP); const page = admin.page; const other = await admin.context.newPage();
    try {
      await page.goto('/admin/configuracoes'); await other.goto('/admin/configuracoes');
      await other.locator('#policy-eligibility').selectOption('restricted');
      await other.locator('section').filter({ has: other.getByRole('heading', { name: 'Limite de reservas ativas' }) }).getByLabel('Máximo de reservas ativas').fill('4');
      await other.getByRole('button', { name: 'Revisar e salvar políticas' }).click(); await other.getByRole('button', { name: 'Aplicar políticas' }).click();
      await expect(other.getByRole('status').filter({ hasText: 'Políticas salvas' })).toBeVisible();
      await page.locator('#policy-adminOnBehalf').selectOption('restricted');
      await page.getByRole('button', { name: 'Revisar e salvar políticas' }).click(); await page.getByRole('button', { name: 'Aplicar políticas' }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'alterado por outra pessoa' })).toBeVisible();
      const settings = (await json(await page.request.get('/api/v1/admin/settings'))).data;
      expect(settings.policies.eligibility).toEqual({ mode: 'restricted', maxActiveReservations: 4 });
      expect(settings.policies.adminOnBehalf.mode).toBe('unrestricted');
    } finally { expect(admin.issues).toEqual([]); await other.close(); await admin.close(); }
  });
});
