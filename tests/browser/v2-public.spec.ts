// Públicas: /regras, /privacidade, home com planos e próximas aulas, cadastro
// com aceite obrigatório. GET /api/v1/public/info e o cadastro com aceite são
// simulados (page.route) até o backend A1 entrar neste branch.
import { test, expect } from '@playwright/test';
import { apiPath, noOverflow, publicInfo, reply, signedIn, snap } from './v2-support';

test('regras usam os números de public/info e caem para os valores de produção se a info falhar', async ({ browser }) => {
  const visitor = await signedIn(browser, null);
  const page = visitor.page;
  try {
    await page.route(apiPath('public/info'), route => reply(route, publicInfo));
    await page.goto('/regras');
    await expect(page.getByRole('heading', { level: 1, name: 'Regras do Studio' })).toBeVisible();
    await expect(page.getByText('Versão de 11/12/2026')).toBeVisible();
    await expect(page.getByText('Você pode reservar de 30 minutos até 3 dias antes do início da aula.')).toBeVisible();
    await expect(page.getByText(/Cancele pelo app até 2 horas antes da aula\./)).toBeVisible();
    await expect(page.getByText(/até 2 reservas ativas ao mesmo tempo/)).toBeVisible();
    await expect(page.getByText(/precisa de um plano ativo/)).toBeVisible();
    await expect(page.getByText('Se você reservou e não veio sem cancelar no prazo, a aula é descontada do seu pacote.')).toBeVisible();
    await expect(page.getByText('Se o Studio cancelar uma aula, avisamos você e a aula volta para o seu pacote.')).toBeVisible();
    await expect(page.getByText(/Cada plano vale pelo prazo informado/)).toBeVisible();
    await expect(page.getByRole('main').getByRole('link', { name: /WhatsApp \(19\) 99838-1528/ })).toHaveAttribute('href', 'https://wa.me/5519998381528');
    await noOverflow(page);

    // Info indisponível: valores de produção (10 min a 7 dias, 3h20, 4 reservas).
    await page.unrouteAll({ behavior: 'wait' });
    await page.route(apiPath('public/info'), route => reply(route, 'SERVICE_UNAVAILABLE', 503));
    await page.reload();
    await expect(page.getByText('Você pode reservar de 10 minutos até 7 dias antes do início da aula.')).toBeVisible();
    await expect(page.getByText(/Cancele pelo app até 3h20 antes da aula\./)).toBeVisible();
    await expect(page.getByText(/até 4 reservas ativas ao mesmo tempo/)).toBeVisible();
    await snap(page, '01-regras');

    // Rodapé com links legais; privacidade com o texto-base LGPD.
    const footer = page.getByRole('contentinfo');
    await expect(footer.getByRole('link', { name: 'Regras do Studio' })).toHaveAttribute('href', '/regras');
    await footer.getByRole('link', { name: 'Privacidade' }).click();
    await expect(page).toHaveURL(/\/privacidade$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Política de Privacidade' })).toBeVisible();
    await expect(page.getByText('Versão de 11/12/2026')).toBeVisible();
    await expect(page.getByText(/O controlador dos dados é Brenno Mancini — Studio Brenno Mancini, Jaguariúna-SP\./)).toBeVisible();
    for (const text of ['Supabase — banco de dados e login.', 'Vercel — hospedagem do site e do app.', 'Brevo — envio de e-mails.']) await expect(page.getByText(text)).toBeVisible();
    await expect(page.getByText(/podem armazenar dados fora do Brasil/)).toBeVisible();
    await expect(page.getByText(/por até 5 anos/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Seus direitos' })).toBeVisible();
    expect(await page.getByRole('main').innerText()).not.toMatch(/CPF|CNPJ/);
    await noOverflow(page);
    await snap(page, '02-privacidade');
    expect(visitor.errors).toEqual([]);
  } finally { await visitor.close(); }
});

test('home pública mostra planos e próximas aulas da info pública, e esconde as seções se ela falhar', async ({ browser }) => {
  const visitor = await signedIn(browser, null);
  const page = visitor.page;
  try {
    await page.route(apiPath('public/info'), route => reply(route, publicInfo));
    await page.goto('/');
    const classes = page.getByRole('region', { name: 'Próximas aulas', exact: true });
    await expect(classes.getByRole('heading', { name: 'Spinning', exact: true })).toBeVisible();
    await expect(classes.getByText('2 de 5 vagas')).toBeVisible();
    await expect(classes.getByText('Lotada')).toBeVisible();
    await expect(classes.getByRole('link', { name: 'Reservar minha bike' })).toHaveAttribute('href', '/entrar?returnTo=%2Faluno%2Fagenda');
    const plans = page.getByRole('region', { name: 'Planos e preços', exact: true });
    const pack = plans.getByRole('listitem').filter({ hasText: 'Pacote 5 aulas' });
    await expect(pack.locator('s')).toHaveText(/R\$\s279,90/);
    await expect(pack.getByText(/R\$\s139,95/).first()).toBeVisible();
    await expect(pack.getByText(/5 aulas · validade de 30 dias · R\$\s27,99 por aula/)).toBeVisible();
    await expect(plans.getByText('Aulas ilimitadas por 1 mês')).toBeVisible();
    await expect(page.getByRole('contentinfo').getByRole('link', { name: 'Privacidade' })).toBeVisible();
    await noOverflow(page);
    await snap(page, '03-home-planos-aulas');

    await page.unrouteAll({ behavior: 'wait' });
    await page.route(apiPath('public/info'), route => reply(route, 'NOT_FOUND', 404));
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Planos e preços', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Próximas aulas', exact: true })).toHaveCount(0);
    expect(visitor.errors).toEqual([]);
  } finally { await visitor.close(); }
});

test('cadastro exige o aceite das regras e envia acceptTerms + termsVersion', async ({ browser }) => {
  const visitor = await signedIn(browser, null);
  const page = visitor.page;
  try {
    let sent: Record<string, unknown> | null = null;
    await page.route(apiPath('auth/signup'), route => { sent = route.request().postDataJSON(); return reply(route, { accepted: true }); });
    await page.goto('/cadastro');
    await page.getByLabel('Nome completo').fill('Aluna Teste');
    await page.getByLabel('E-mail', { exact: true }).fill('aluna-nova@example.invalid');
    await page.getByLabel('Senha', { exact: true }).fill('senha-teste-123');
    const accept = page.getByRole('checkbox', { name: /Li e aceito as Regras do Studio e a Política de Privacidade/ });
    await expect(accept).not.toBeChecked();
    await expect(page.getByRole('link', { name: 'Regras do Studio' })).toHaveAttribute('target', '_blank');
    await expect(page.getByRole('link', { name: 'Política de Privacidade' })).toHaveAttribute('href', '/privacidade');
    await page.getByRole('button', { name: 'Criar conta' }).click();
    await expect(page.getByText('Para criar a conta, marque que você leu e aceita as regras e a privacidade.')).toBeVisible();
    await expect(accept).toBeFocused();
    expect(sent).toBeNull();
    await noOverflow(page);
    await snap(page, '04-cadastro-aceite');
    await accept.check();
    await expect(page.getByText('Para criar a conta, marque que você leu')).toHaveCount(0);
    await page.getByRole('button', { name: 'Criar conta' }).click();
    await expect(page.getByRole('heading', { name: 'Confira seu e-mail' })).toBeVisible();
    expect(sent).toEqual({ email: 'aluna-nova@example.invalid', password: 'senha-teste-123', fullName: 'Aluna Teste', acceptTerms: true, termsVersion: '2026-12-11' });
    expect(visitor.errors).toEqual([]);
  } finally { await visitor.close(); }
});
