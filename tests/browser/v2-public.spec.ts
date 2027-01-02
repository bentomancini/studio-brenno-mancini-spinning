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
    await expect(page.getByRole('heading', { name: 'Falta no mensal ilimitado' })).toBeVisible();
    await expect(page.getByText(/Na terceira falta sem cancelar no mês, as reservas ficam pausadas por 7 dias, mesmo com o plano ativo\./)).toBeVisible();
    await expect(page.getByText('Se o Studio cancelar uma aula, avisamos você e a aula volta para o seu pacote.')).toBeVisible();
    await expect(page.getByText(/Cada plano vale pelo prazo informado/)).toBeVisible();
    await expect(page.getByRole('main').getByRole('link', { name: /WhatsApp \(19\) 99838-1528/ })).toHaveAttribute('href', 'https://wa.me/5519998381528');
    await noOverflow(page);

    // Info indisponível: valores de produção (10 min a 7 dias, 24 horas, 4 reservas).
    await page.unrouteAll({ behavior: 'wait' });
    await page.route(apiPath('public/info'), route => reply(route, 'SERVICE_UNAVAILABLE', 503));
    await page.reload();
    await expect(page.getByText('Você pode reservar de 10 minutos até 7 dias antes do início da aula.')).toBeVisible();
    await expect(page.getByText(/Cancele pelo app até 24 horas antes da aula\./)).toBeVisible();
    await expect(page.getByText(/até 4 reservas ativas ao mesmo tempo/)).toBeVisible();
    await snap(page, '01-regras');

    // Rodapé com links legais; privacidade com o texto-base LGPD.
    const footer = page.getByRole('contentinfo');
    await expect(footer.getByRole('link', { name: 'Regras do Studio' })).toHaveAttribute('href', '/regras');
    await footer.getByRole('link', { name: 'Privacidade' }).click();
    await expect(page).toHaveURL(/\/privacidade$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Política de Privacidade' })).toBeVisible();
    await expect(page.getByText('Versão de 11/12/2026')).toBeVisible();
    await expect(page.getByText(/O controlador dos dados é Brenno Mancini — Sprint Club Holambra, Holambra-SP\./)).toBeVisible();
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

test('home pública não mostra planos nem próximas aulas', async ({ browser }) => {
  const visitor = await signedIn(browser, null);
  const page = visitor.page;
  try {
    await page.route(apiPath('public/info'), route => reply(route, publicInfo));
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Planos e preços', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Próximas aulas', exact: true })).toHaveCount(0);
    await expect(page.getByText('Pacote de 5 aulas')).toHaveCount(0);
    await expect(page.getByRole('contentinfo').getByRole('link', { name: 'Privacidade' })).toBeVisible();
    await noOverflow(page);
    await snap(page, '03-home');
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

test('o Google recebe o nome do Studio na página inicial', async ({ page }) => {
  await page.goto('/'); await expect(page).toHaveTitle('Sprint Club Holambra'); await expect(page.locator('meta[property="og:site_name"]')).toHaveAttribute('content', 'Sprint Club Holambra');
  const site = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent())!); expect(site).toMatchObject({ '@type': 'WebSite', name: 'Sprint Club Holambra' });
  expect(site.url).toBe(await page.locator('link[rel=canonical]').getAttribute('href'));
});
