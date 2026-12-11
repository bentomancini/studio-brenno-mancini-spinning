// Aluno: lista de espera (aula e agenda), faixa "Atualizamos as regras",
// "Seus dados" e o novo texto dos avisos no Perfil. Rotas novas (A1/A2)
// simuladas com page.route(); o resto vem do harness real.
import { test, expect } from '@playwright/test';
import type { SessionDTO } from '@/contracts';
import { apiPath, noOverflow, patchJson, reply, signedIn, snap, testState } from './v2-support';

type Waitlist = { joined: boolean; position: number | null; size: number };
const full = (session: SessionDTO, waitlist: Waitlist) => ({ ...session, availability: 0, allowedActions: { reserve: false, reasonCode: 'SESSION_FULL' }, waitlist });

test('aula lotada: entrar e sair da lista de espera, com selo na agenda', async ({ browser }) => {
  const student = await signedIn(browser, 'student');
  const page = student.page;
  try {
    const state = await testState(page);
    let waitlist: Waitlist = { joined: false, position: null, size: 1 };
    const posts: { url: string; actor: string | undefined }[] = [];
    await page.route(apiPath(`sessions/${state.sessionId}`), route => patchJson<SessionDTO>(route, session => full(session, waitlist)));
    await page.route(apiPath('sessions'), route => patchJson<{ items: SessionDTO[] }>(route, page => ({ ...page, items: page.items.map(item => item.id === state.sessionId ? full(item, waitlist) : item) })));
    await page.route(url => /\/api\/v1\/sessions\/[^/]+\/waitlist(\/leave)?$/.test(url.pathname), route => {
      const request = route.request(); posts.push({ url: new URL(request.url()).pathname, actor: request.headers()['x-expected-actor'] });
      if (request.url().endsWith('/leave')) { waitlist = { joined: false, position: null, size: 1 }; return reply(route, { joined: false }); }
      waitlist = { joined: true, position: 2, size: 2 }; return reply(route, { joined: true, position: 2, size: 2 });
    });

    // Agenda: o card mostra o selo.
    await page.goto('/aluno/agenda');
    const card = page.getByRole('article').filter({ hasText: 'TEST · Aula de integração UI' });
    await expect(card.getByText('Lotada · lista de espera')).toBeVisible();
    await expect(card.getByText('Esta aula está lotada. Veja outros horários na agenda.')).toHaveCount(0);
    await noOverflow(page);
    await snap(page, '05-agenda-selo-lista-espera');

    // Tela da aula: entrar na lista.
    await card.getByRole('link', { name: 'Ver aula' }).click();
    await expect(page).toHaveURL(new RegExp(`/aluno/aulas/${state.sessionId}$`));
    const panel = page.getByRole('region', { name: 'Sua reserva' });
    await expect(panel.getByRole('heading', { name: 'Aula lotada' })).toBeVisible();
    await expect(panel.getByText('1 pessoa está na lista de espera.')).toBeVisible();
    await expect(panel.getByText('Avisamos por e-mail e no celular se abrir vaga. A vaga é de quem reservar primeiro.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Confirmar reserva' })).toHaveCount(0);
    await snap(page, '06-aula-lotada');
    await panel.getByRole('button', { name: 'Entrar na lista de espera' }).click();
    await expect(panel.getByText('Pronto! Você entrou na lista de espera.')).toBeVisible();
    await expect(panel.getByText('Você está na lista de espera (2º de 2).')).toBeVisible();
    await noOverflow(page);
    await snap(page, '07-aula-na-lista-de-espera');

    await page.goto('/aluno/agenda');
    await expect(page.getByRole('article').filter({ hasText: 'TEST · Aula de integração UI' }).getByText('Na lista de espera')).toBeVisible();

    // Sair da lista.
    await page.goto(`/aluno/aulas/${state.sessionId}`);
    await panel.getByRole('button', { name: 'Sair da lista de espera' }).click();
    await expect(panel.getByText('Você saiu da lista de espera.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Entrar na lista de espera' })).toBeVisible();
    expect(posts.map(post => post.url)).toEqual([`/api/v1/sessions/${state.sessionId}/waitlist`, `/api/v1/sessions/${state.sessionId}/waitlist/leave`]);
    expect(posts.every(post => /^[0-9a-f-]{36}$/.test(post.actor ?? ''))).toBe(true);

    // Sem o campo `waitlist` (backend antigo) a aula lotada segue como hoje.
    await page.unrouteAll({ behavior: 'wait' });
    await page.route(apiPath(`sessions/${state.sessionId}`), route => patchJson<SessionDTO>(route, session => ({ ...session, availability: 0, allowedActions: { reserve: false, reasonCode: 'SESSION_FULL' } })));
    await page.reload();
    await expect(panel.getByText('Esta aula está lotada. Veja outros horários na agenda.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Entrar na lista de espera' })).toHaveCount(0);
    expect(student.errors).toEqual([]);
  } finally { await student.close(); }
});

test('faixa de regras atualizadas: aparece só sem o aceite da versão atual e registra o aceite', async ({ browser }) => {
  const student = await signedIn(browser, 'student');
  const page = student.page;
  try {
    let version: string | null = '2025-01-01'; let accepted: unknown = null;
    await page.route(apiPath('me'), route => route.request().method() === 'GET' ? patchJson<object>(route, me => ({ ...me, termsVersion: version, termsAcceptedAt: null })) : route.continue());
    await page.route(apiPath('me/terms'), route => { accepted = route.request().postDataJSON(); version = '2026-12-11'; return reply(route, { termsVersion: version, termsAcceptedAt: new Date().toISOString() }); });
    await page.goto('/aluno');
    const strip = page.getByRole('note', { name: 'Regras e privacidade atualizadas' });
    await expect(strip).toContainText('Atualizamos as regras e a privacidade.');
    await noOverflow(page);
    await snap(page, '08-faixa-regras-atualizadas');
    await strip.getByRole('button', { name: 'Ler e aceitar' }).click();
    const dialog = page.getByRole('dialog', { name: 'Regras e privacidade' });
    await expect(dialog.getByRole('link', { name: 'Regras do Studio' })).toHaveAttribute('href', '/regras');
    await expect(dialog.getByRole('link', { name: 'Política de Privacidade' })).toHaveAttribute('href', '/privacidade');
    await dialog.getByRole('button', { name: 'Li e aceito' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Obrigado! Aceite registrado.' })).toBeVisible();
    expect(accepted).toEqual({ termsVersion: '2026-12-11' });
    await page.goto('/aluno/agenda');
    await expect(page.getByRole('note', { name: 'Regras e privacidade atualizadas' })).toHaveCount(0);

    // Backend sem o campo (antes do A1): nenhuma faixa.
    await page.unrouteAll({ behavior: 'wait' });
    await page.goto('/aluno');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('note', { name: 'Regras e privacidade atualizadas' })).toHaveCount(0);
    expect(student.errors).toEqual([]);
  } finally { await student.close(); }
});

test('perfil: seus dados (baixar e pedir exclusão), links legais e a lista de avisos', async ({ browser }) => {
  const student = await signedIn(browser, 'student');
  const page = student.page;
  try {
    await page.goto('/aluno/perfil');
    const data = page.getByRole('region', { name: 'Seus dados' });
    await expect(data.getByText(/Baixe uma cópia dos seus dados/)).toBeVisible();
    const deletion = data.getByRole('link', { name: 'Pedir exclusão da conta' });
    await expect(deletion).toHaveAttribute('href', /^https:\/\/wa\.me\/5519998381528\?text=Ol%C3%A1!%20Quero%20pedir%20a%20exclus%C3%A3o%20da%20minha%20conta.*student-ui%40example\.invalid/);
    await expect(data.getByRole('link', { name: 'Regras do Studio' })).toHaveAttribute('href', '/regras');
    await expect(data.getByRole('link', { name: 'Privacidade' })).toHaveAttribute('href', '/privacidade');

    // Sem a rota (antes do A1): mensagem clara, nada é baixado.
    await data.getByRole('button', { name: 'Baixar meus dados' }).click();
    await expect(data.getByRole('alert')).toContainText('Não foi possível gerar o arquivo agora.');

    await page.route(apiPath('me/export'), route => route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', headers: { 'Content-Disposition': 'attachment; filename="meus-dados-studio.json"' }, body: JSON.stringify({ profile: { fullName: 'Aluno UI' }, reservations: [], payments: [] }) }));
    const download = page.waitForEvent('download');
    await data.getByRole('button', { name: 'Baixar meus dados' }).click();
    expect((await download).suggestedFilename()).toBe('meus-dados-studio.json');
    await expect(data.getByRole('status')).toContainText('Arquivo “meus-dados-studio.json” baixado.');

    const notifications = page.getByRole('region', { name: 'Notificações' });
    for (const item of ['Aula sua cancelada pelo Studio', 'Lembrete 2 horas antes de cada aula reservada', 'Pagamento confirmado e plano liberado', 'Plano perto de vencer', 'Vaga aberta em aula da sua lista de espera', 'Recados do Studio para a sua turma']) await expect(notifications.getByRole('listitem').filter({ hasText: item })).toBeVisible();
    await expect(notifications.getByRole('switch', { name: 'Lembretes por e-mail (2h antes da aula e plano vencendo)' })).toBeVisible();
    await noOverflow(page);
    await data.scrollIntoViewIfNeeded();
    await snap(page, '09-perfil-seus-dados-avisos');
    expect(student.errors).toEqual([]);
  } finally { await student.close(); }
});
