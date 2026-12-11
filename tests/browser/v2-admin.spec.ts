// Admin: lançar/desfazer pagamento, relatórios + CSV, ficha do aluno com
// anonimização, recado para a turma e lista de espera da aula. As rotas novas
// (A1/A2) são simuladas com page.route(); o resto vem do harness real.
import { test, expect, type Page } from '@playwright/test';
import { apiPath, noOverflow, patchJson, reply, signedIn, snap, testState } from './v2-support';

const STUDENT = 'TEST · Aluno UI';
const isoDaysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
const payment = (patch: Record<string, unknown>) => ({
  id: '00000000-0000-4000-8000-0000000000a1', studentId: '00000000-0000-4000-8000-0000000000b1', planId: '00000000-0000-4000-8000-0000000000c1', planName: 'Pacote 5 aulas', kind: 'credits', classCredits: 5, creditsLeft: 5,
  bookUntilPreviousDay: false, amountCents: 27990, listPriceCents: 27990, durationDays: 30, reference: 'SBMTESTE00000001', status: 'paid', startsAt: isoDaysAgo(1), expiresAt: isoDaysAgo(-29), decidedAt: isoDaysAgo(1),
  createdAt: isoDaysAgo(1), version: 1, studentName: STUDENT, method: 'cash', note: 'Pagou na recepção', voidedAt: null, voidReason: null, ...patch,
});
const saoPauloMonth = (date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(date).slice(0, 7);
async function optionValue(page: Page, select: string, text: string) { return page.locator(`${select} option`).filter({ hasText: text }).first().getAttribute('value'); }

test('lançar pagamento (dinheiro, cortesia trava valor) e desfazer com motivo, incluindo PAYMENT_IN_USE', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin');
  const page = admin.page;
  try {
    const state = await testState(page);
    let created: { body: unknown; key?: string; actor?: string } | null = null;
    let voidAnswer: 'in-use' | 'ok' = 'in-use'; let voided: { body: unknown; ifMatch?: string } | null = null;
    await page.route(apiPath('admin/payments'), route => {
      const request = route.request();
      if (request.method() === 'POST') { created = { body: request.postDataJSON(), key: request.headers()['idempotency-key'], actor: request.headers()['x-expected-actor'] }; return reply(route, payment({ studentId: state.studentId })); }
      const status = new URL(request.url()).searchParams.get('status');
      return reply(route, { items: status === 'pending' ? [] : [payment({}), payment({ id: '00000000-0000-4000-8000-0000000000a2', status: 'voided', method: 'pix', note: null, reference: 'SBMTESTE00000002', voidedAt: '2026-12-10T15:00:00.000Z', voidReason: 'Lançado no aluno errado' })], limit: 20, offset: 0 });
    });
    await page.route(url => /\/api\/v1\/admin\/payments\/[^/]+\/void$/.test(url.pathname), route => {
      voided = { body: route.request().postDataJSON(), ifMatch: route.request().headers()['if-match'] };
      return voidAnswer === 'in-use' ? reply(route, 'PAYMENT_IN_USE', 409) : reply(route, payment({ status: 'voided', voidedAt: new Date().toISOString(), voidReason: 'Pagamento devolvido' }));
    });

    await page.goto('/admin/pagamentos');
    await page.getByRole('main').getByRole('button', { name: 'Lançar pagamento' }).click();
    const dialog = page.getByRole('dialog', { name: 'Lançar pagamento' });
    await dialog.getByLabel('Aluno', { exact: true }).fill('aluno ui');
    await dialog.getByRole('button', { name: STUDENT }).click();
    await expect(dialog.getByText(STUDENT, { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Lançar pagamento' }).click();
    await expect(dialog.getByText('Escolha o plano.')).toBeVisible();
    const planId = await optionValue(page, '#manual-plan', 'Pacote 5 aulas');
    await dialog.getByLabel('Plano').selectOption(planId!);
    const amount = dialog.getByLabel('Valor (R$)');
    await expect(amount).toHaveValue('279,90');
    await dialog.getByRole('radio', { name: 'Cortesia' }).check();
    await expect(amount).toHaveValue('0,00'); await expect(amount).toHaveAttribute('readonly', '');
    await dialog.getByRole('radio', { name: 'Dinheiro' }).check();
    await expect(amount).toHaveValue('279,90'); await expect(amount).not.toHaveAttribute('readonly', '');
    await dialog.getByLabel('Observação (opcional)').fill('Pagou na recepção');
    await noOverflow(page);
    await snap(page, '10-admin-lancar-pagamento', false);
    await dialog.getByRole('button', { name: 'Lançar pagamento' }).click();
    await expect(page.getByRole('status').filter({ hasText: `Pagamento de ${STUDENT} lançado (Dinheiro, R$` })).toContainText('O plano Pacote 5 aulas já está ativo.');
    expect(created!.body).toEqual({ studentId: state.studentId, planId, method: 'cash', amountCents: 27990, note: 'Pagou na recepção' });
    expect(created!.key).toMatch(/^[0-9a-f-]{36}$/); expect(created!.actor).toMatch(/^[0-9a-f-]{36}$/);

    // Lista: forma, observação e “desfeito”.
    await page.getByRole('tab', { name: 'Pedidos' }).click();
    const paid = page.getByRole('article').filter({ hasText: 'SBMTESTE00000001' });
    await expect(paid.getByText('Dinheiro')).toBeVisible();
    await expect(paid.getByText('Obs.: Pagou na recepção')).toBeVisible();
    const undone = page.getByRole('article').filter({ hasText: 'SBMTESTE00000002' });
    await expect(undone.getByText('Desfeito', { exact: true })).toBeVisible();
    await expect(undone.getByText('Desfeito em 10/12/2026: Lançado no aluno errado')).toBeVisible();
    await expect(undone.getByRole('button', { name: /Desfazer/ })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Situação' }).locator('option', { hasText: 'Desfeito' })).toHaveCount(1);
    await snap(page, '11-admin-pedidos-forma-desfeito');

    // Desfazer: motivo obrigatório; PAYMENT_IN_USE explica o que fazer.
    await paid.getByRole('button', { name: `Desfazer pagamento de ${STUDENT}` }).click();
    const confirm = page.getByRole('dialog', { name: `Desfazer pagamento de ${STUDENT}?` });
    await confirm.getByRole('button', { name: 'Sim, desfazer pagamento' }).click();
    await expect(confirm.getByText('Escreva o motivo (de 3 a 200 caracteres).')).toBeVisible();
    await expect(confirm.getByLabel('Motivo (obrigatório)')).toBeFocused();
    await confirm.getByLabel('Motivo (obrigatório)').fill('Pagamento devolvido');
    await confirm.getByRole('button', { name: 'Sim, desfazer pagamento' }).click();
    await expect(confirm.getByRole('alert')).toContainText('Não dá para desfazer: uma aula deste pacote já está reservada');
    await expect(confirm.getByRole('button', { name: 'Sim, desfazer pagamento' })).toBeDisabled();
    await snap(page, '12-admin-desfazer-em-uso', false);
    await confirm.getByRole('button', { name: 'Não desfazer' }).click();
    voidAnswer = 'ok';
    await paid.getByRole('button', { name: `Desfazer pagamento de ${STUDENT}` }).click();
    await confirm.getByLabel('Motivo (obrigatório)').fill('Pagamento devolvido');
    await confirm.getByRole('button', { name: 'Sim, desfazer pagamento' }).click();
    await expect(page.getByRole('status').filter({ hasText: `Pagamento de ${STUDENT} desfeito. As aulas do pacote deixaram de contar.` })).toBeVisible();
    expect(voided).toEqual({ body: { reason: 'Pagamento devolvido' }, ifMatch: '"1"' });
    expect(admin.errors).toEqual([]);
  } finally { await admin.close(); }
});

test('relatórios do mês no menu Mais, vencendo em 7 dias com WhatsApp e exportação CSV', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin');
  const page = admin.page;
  try {
    const state = await testState(page);
    const month = saoPauloMonth();
    // Sem a rota (antes do A1): aviso simples.
    await page.getByRole('button', { name: /Mais opções administrativas/ }).click();
    await page.getByRole('dialog', { name: 'Navegação' }).getByRole('link', { name: 'Relatórios' }).click();
    await expect(page).toHaveURL(/\/admin\/relatorios$/);
    await expect(page.getByText('Os relatórios ainda não estão disponíveis.')).toBeVisible();

    const asked: string[] = [];
    await page.route(apiPath('admin/reports/month'), route => {
      const requested = new URL(route.request().url()).searchParams.get('month')!; asked.push(requested);
      return reply(route, { month: requested, revenueCents: 123450, revenueByMethod: { pix: 83460, cash: 39990 }, paymentsCount: 5, courtesyCount: 1, activeStudents: 11, newStudents: 2, classesHeld: 4, reservationsConfirmed: 19, attendancePresent: 17, attendanceAbsent: 2, occupancyPct: 76.4,
        expiringNext7Days: [{ studentId: state.studentId, studentName: STUDENT, planName: 'Pacote 5 aulas', expiresAt: isoDaysAgo(-3), creditsLeft: 2 }, { studentId: '00000000-0000-4000-8000-0000000000d1', studentName: 'Maria Sem Telefone', planName: 'Mensal ilimitado', expiresAt: isoDaysAgo(-5), creditsLeft: null }] });
    });
    await page.route(apiPath('admin/students'), route => patchJson<{ items: { id: string; phone: string | null }[] }>(route, data => ({ ...data, items: data.items.map(item => item.id === state.studentId ? { ...item, phone: '(19) 99999-0000' } : item) })));
    let exported = '';
    await page.route(apiPath('admin/reports/export'), route => { exported = new URL(route.request().url()).search; return route.fulfill({ status: 200, contentType: 'text/csv; charset=utf-8', headers: { 'Content-Disposition': `attachment; filename="studio-payments-${month}-01-${month}-31.csv"` }, body: '﻿data;aluno;plano;forma;valor;status;referencia;observacao\n' }); });
    await page.reload();
    const cards = page.getByRole('main').locator('dl').first();
    await expect(cards.getByText(/R\$\s1\.234,50/)).toBeVisible();
    await expect(cards.getByText('5 pagamentos · 1 cortesia')).toBeVisible();
    await expect(cards.getByRole('listitem').filter({ hasText: 'Dinheiro' })).toContainText(/R\$\s399,90/);
    await expect(cards.getByText('2 novos no mês')).toBeVisible();
    await expect(cards.getByText('76%')).toBeVisible();
    await expect(cards.getByText('2 faltas')).toBeVisible();
    expect(asked).toContain(month);
    const table = page.getByRole('table');
    const row = table.getByRole('row').filter({ hasText: STUDENT });
    await expect(row.getByRole('link', { name: STUDENT })).toHaveAttribute('href', `/admin/alunos/${state.studentId}`);
    await expect(row.getByRole('link', { name: 'WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/5519999990000\?text=Ol%C3%A1%20TEST!%20Seu%20plano%20Pacote%205%20aulas%20vence%20em/);
    await expect(table.getByRole('row').filter({ hasText: 'Maria Sem Telefone' }).getByText('sem telefone')).toBeVisible();
    await expect(table.getByRole('row').filter({ hasText: 'Maria Sem Telefone' }).getByText('Ilimitado')).toBeVisible();
    await noOverflow(page);
    await snap(page, '13-admin-relatorios');

    // CSV do período (padrão: o mês escolhido).
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Exportar pagamentos' }).click();
    expect((await download).suggestedFilename()).toBe(`studio-payments-${month}-01-${month}-31.csv`);
    expect(exported).toMatch(new RegExp(`^\\?kind=payments&from=${month}-01&to=${month}-\\d{2}$`));
    await expect(page.getByRole('status').filter({ hasText: 'baixado' })).toBeVisible();
    await page.getByLabel('Até').fill(`${shiftMonthIso(month, -1)}-15`);
    await expect(page.getByText('A data final precisa ser igual ou depois da inicial.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Exportar reservas' })).toBeDisabled();

    await page.getByRole('button', { name: 'Mês anterior' }).click();
    await expect.poll(() => asked).toContain(shiftMonthIso(month, -1));
    expect(admin.errors).toEqual([]);
  } finally { await admin.close(); }
});
function shiftMonthIso(month: string, delta: number) { const [year, value] = month.split('-').map(Number); const date = new Date(Date.UTC(year, value - 1 + delta, 1)); return date.toISOString().slice(0, 7); }

test('ficha do aluno a partir da lista, com atalhos e anonimização com confirmação digitada', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin');
  const page = admin.page;
  try {
    const state = await testState(page);
    await page.goto('/admin/alunos');
    await page.getByRole('link', { name: STUDENT }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/alunos/${state.studentId}$`));
    await expect(page.getByRole('heading', { level: 1, name: STUDENT })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Plano e créditos' })).toBeVisible();
    await expect(page.getByText('Nenhum pagamento ainda.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Reservas recentes' })).toBeVisible();
    await noOverflow(page);
    await snap(page, '14-admin-ficha-aluno');

    await page.getByRole('button', { name: 'Lançar pagamento' }).click();
    const pay = page.getByRole('dialog', { name: 'Lançar pagamento' });
    await expect(pay.getByText(STUDENT, { exact: true })).toBeVisible();
    await expect(pay.getByLabel('Aluno', { exact: true })).toHaveCount(0);
    await pay.getByRole('button', { name: 'Cancelar' }).click();
    await page.getByRole('button', { name: 'Reservar para aluno' }).click();
    const reserve = page.getByRole('dialog', { name: 'Reservar para um aluno' });
    await expect(reserve.getByLabel('Aluno ativo')).toHaveValue(state.studentId);
    await reserve.getByRole('button', { name: 'Fechar' }).click();

    // Anonimizar: só com ANONIMIZAR digitado; sem a rota, aviso; com a rota, If-Match + corpo.
    await page.getByRole('button', { name: 'Anonimizar (LGPD)' }).click();
    const dialog = page.getByRole('dialog', { name: `Anonimizar ${STUDENT}?` });
    const field = dialog.getByLabel('Digite ANONIMIZAR para confirmar');
    const go = dialog.getByRole('button', { name: 'Anonimizar dados' });
    await field.fill('anonimizar'); await expect(go).toBeDisabled();
    await field.fill('ANONIMIZAR'); await expect(go).toBeEnabled();
    await snap(page, '15-admin-anonimizar', false);
    await go.click();
    await expect(dialog.getByText('A anonimização ainda não está disponível.')).toBeVisible();
    let anonymized: { body: unknown; ifMatch?: string; actor?: string } | null = null;
    await page.route(apiPath(`admin/students/${state.studentId}/anonymize`), route => { anonymized = { body: route.request().postDataJSON(), ifMatch: route.request().headers()['if-match'], actor: route.request().headers()['x-expected-actor'] }; return reply(route, { anonymized: true }); });
    await go.click();
    await expect(page.getByRole('status').filter({ hasText: 'Dados do aluno anonimizados. O acesso foi bloqueado.' })).toBeVisible();
    expect(anonymized!.body).toEqual({ confirm: 'ANONIMIZAR' });
    expect(anonymized!.ifMatch).toMatch(/^"\d+"$/); expect(anonymized!.actor).toMatch(/^[0-9a-f-]{36}$/);
    expect(admin.errors).toEqual([]);
  } finally { await admin.close(); }
});

test('aula no admin: recado com contador e confirmação, e lista de espera com quem foi avisado', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin');
  const page = admin.page;
  try {
    const state = await testState(page);
    await page.goto(`/admin/aulas/${state.sessionId}`);
    const message = page.getByRole('region', { name: 'Enviar recado aos alunos' });
    await expect(message.getByText('Ninguém reservou esta aula ainda: não há quem receber o recado.')).toBeVisible();
    await expect(message.getByRole('button', { name: 'Enviar recado' })).toBeDisabled();
    // Aula com vaga e backend sem `waitlist`: sem seção de lista de espera.
    await expect(page.getByRole('region', { name: /Lista de espera/ })).toHaveCount(0);

    await page.getByRole('button', { name: 'Reservar para aluno' }).click();
    const reserve = page.getByRole('dialog', { name: 'Reservar para um aluno' });
    await reserve.getByLabel('Aluno ativo').selectOption(state.studentId);
    await reserve.getByLabel('Bicicleta disponível').selectOption({ label: 'TEST-B01' });
    await reserve.getByRole('button', { name: 'Confirmar reserva para aluno' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Reserva confirmada' })).toBeVisible();

    let sent: { body: unknown; key?: string } | null = null;
    await page.route(apiPath(`admin/sessions/${state.sessionId}`), route => route.request().method() === 'GET' ? patchJson<object>(route, session => ({ ...session, waitlist: { joined: false, position: null, size: 2 } })) : route.continue());
    await page.route(apiPath(`admin/sessions/${state.sessionId}/waitlist`), route => reply(route, { items: [
      { studentId: '00000000-0000-4000-8000-0000000000e1', studentName: 'Ana Primeira', createdAt: isoDaysAgo(1), notifiedAt: isoDaysAgo(0.5) },
      { studentId: '00000000-0000-4000-8000-0000000000e2', studentName: 'Bia Segunda', createdAt: isoDaysAgo(0.8), notifiedAt: null },
    ] }));
    await page.route(apiPath(`admin/sessions/${state.sessionId}/message`), route => { sent = { body: route.request().postDataJSON(), key: route.request().headers()['idempotency-key'] }; return reply(route, { queued: 1 }); });
    await page.reload();

    const waitlist = page.getByRole('region', { name: 'Lista de espera (2)' });
    const rows = waitlist.getByRole('listitem');
    await expect(rows.nth(0)).toContainText('Ana Primeira'); await expect(rows.nth(0)).toContainText('Avisado');
    await expect(rows.nth(1)).toContainText('Bia Segunda'); await expect(rows.nth(1)).toContainText('Aguardando vaga');

    const box = message.getByLabel('Recado');
    await box.fill('Oi');
    await message.getByRole('button', { name: 'Enviar recado' }).click();
    await expect(message.getByText('Escreva de 5 a 500 caracteres.')).toBeVisible();
    const text = 'Pessoal, hoje a aula começa 10 minutos mais tarde. Tragam garrafinha!';
    await box.fill(text);
    await expect(message.getByText(`${text.length}/500`)).toBeVisible();
    await noOverflow(page);
    await message.scrollIntoViewIfNeeded();
    await snap(page, '16-admin-aula-recado-lista-espera');
    await message.getByRole('button', { name: 'Enviar recado' }).click();
    const confirm = page.getByRole('dialog', { name: 'Enviar este recado?' });
    await expect(confirm.getByText('1 aluno receberá')).toBeVisible();
    await expect(confirm.getByText(text)).toBeVisible();
    await snap(page, '17-admin-recado-confirmacao', false);
    await confirm.getByRole('button', { name: 'Enviar', exact: true }).click();
    await expect(message.getByRole('status')).toContainText('Recado enviado para 1 aluno por e-mail e no celular (quem ativou).');
    await expect(box).toHaveValue('');
    expect(sent!.body).toEqual({ text }); expect(sent!.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(admin.errors).toEqual([]);
  } finally { await admin.close(); }
});
