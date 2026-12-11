// QA (main 8bb2f83): public pages, sign-in/sign-up/recovery validations and
// the private-page guard, on a phone (390x844) and a desktop (1366x900).
// Isolated harness: controlled Auth HTTP + original SQL (NOT GoTrue/SMTP).
import { test, expect } from '@playwright/test';
import { PASSWORD, VIEWPORTS, noHorizontalOverflow, watchConsole } from './qa-helpers';

for (const { name, viewport } of VIEWPORTS) {
  test.describe(`público · ${name}`, () => {
    test.use({ viewport });
    let issues: string[] = [];
    test.beforeEach(({ page }) => { issues = watchConsole(page); });
    test.afterEach(() => expect(issues, 'erros de console/página').toEqual([]));

    test('home pública: título, chamadas, contato e sem rolagem lateral', async ({ page }) => {
      await page.goto('/');
      await expect(page.getByRole('heading', { level: 1 })).toHaveAccessibleName('Encontre seu ritmo.');
      await expect(page.getByRole('main').getByRole('link', { name: 'Ver agenda' })).toHaveAttribute('href', '/entrar?returnTo=%2Faluno%2Fagenda');
      await expect(page.getByRole('main').getByRole('link', { name: 'Criar conta' })).toHaveAttribute('href', '/cadastro');
      await expect(page.getByRole('contentinfo').getByRole('link', { name: /WhatsApp \(19\) 99838-1528/ })).toHaveAttribute('href', 'https://wa.me/5519998381528');
      await expect(page.getByRole('contentinfo').getByRole('link', { name: /Instagram @brennomancini/ })).toHaveAttribute('href', 'https://instagram.com/brennomancini');
      expect(await noHorizontalOverflow(page)).toBe(true);
      await page.getByRole('main').getByRole('link', { name: 'Ver agenda' }).click();
      await expect(page).toHaveURL(/\/entrar\?returnTo=%2Faluno%2Fagenda$/);
    });

    test('entrar: campos vazios, e-mail inválido e senha errada mostram mensagens claras', async ({ page }) => {
      await page.goto('/entrar');
      const posts: string[] = []; page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/api/v1/auth/')) posts.push(request.url()); });
      // Native constraint validation (required/type=email) stops the submit before the app.
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
      await expect(page.getByLabel('E-mail', { exact: true })).toBeFocused();
      expect(await page.getByLabel('E-mail', { exact: true }).evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
      await page.getByLabel('E-mail', { exact: true }).fill('sem-arroba');
      await page.getByLabel('Senha', { exact: true }).fill('x');
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
      expect(await page.getByLabel('E-mail', { exact: true }).evaluate((input: HTMLInputElement) => input.validity.typeMismatch)).toBe(true);
      expect(posts).toEqual([]);
      await page.getByLabel('E-mail', { exact: true }).fill(`ninguem-${name}@example.invalid`);
      await page.getByLabel('Senha', { exact: true }).fill('senha-errada-123');
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'Não foi possível entrar. Confira seu e-mail e sua senha.' })).toBeVisible();
      await expect(page).toHaveURL(/\/entrar$/);
      // Show/hide password keeps the value and toggles the type.
      await page.getByRole('button', { name: 'Mostrar senha' }).click();
      await expect(page.getByLabel('Senha', { exact: true })).toHaveAttribute('type', 'text');
      await expect(page.getByLabel('Senha', { exact: true })).toHaveValue('senha-errada-123');
      expect(await noHorizontalOverflow(page)).toBe(true);
    });

    test('cadastro: validações (vazio, e-mail, senha curta) e envio pede confirmação por e-mail', async ({ page }) => {
      await page.goto('/cadastro');
      const posts: string[] = []; page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/api/v1/auth/')) posts.push(request.url()); });
      await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
      await expect(page.getByLabel('Nome completo')).toBeFocused();
      expect(await page.getByLabel('Nome completo').evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
      await page.getByLabel('Nome completo').fill('TEST · Cadastro QA');
      await page.getByLabel('E-mail', { exact: true }).fill('sem-arroba');
      await page.getByLabel('Senha', { exact: true }).fill('123456');
      await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
      await expect(page.getByLabel('E-mail', { exact: true })).toBeFocused();
      await page.getByLabel('E-mail', { exact: true }).fill(`cadastro-${name}@example.invalid`);
      await page.getByLabel('Senha', { exact: true }).fill('12345');
    await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
      await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
      await expect(page.getByLabel('Senha', { exact: true })).toBeFocused();
      expect(await page.getByLabel('Senha', { exact: true }).evaluate((input: HTMLInputElement) => input.validity.tooShort)).toBe(true);
      // Whitespace-only name passes the native "required" check; the app must stop it.
      await page.getByLabel('Nome completo').fill('   ');
      await page.getByLabel('Senha', { exact: true }).fill('123456');
      await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
      await expect(page.getByText('Informe seu nome (até 120 caracteres).')).toBeVisible();
      expect(posts).toEqual([]);
      await page.getByLabel('Nome completo').fill('TEST · Cadastro QA');
      await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Confira seu e-mail');
      await expect(page.getByText(`cadastro-${name}@example.invalid`)).toBeVisible();
      await expect(page.getByRole('link', { name: 'Ir para entrar' })).toBeVisible();
      await page.getByRole('button', { name: 'Usar outro e-mail' }).click();
      await expect(page.getByLabel('E-mail', { exact: true })).toHaveValue('');
      expect(await noHorizontalOverflow(page)).toBe(true);
    });

    test('recuperar senha: valida e-mail e confirma sem revelar se a conta existe', async ({ page }) => {
      await page.goto('/recuperar-senha');
      await page.getByRole('button', { name: 'Solicitar recuperação' }).click();
      await expect(page.getByLabel('E-mail', { exact: true })).toBeFocused();
      expect(await page.getByLabel('E-mail', { exact: true }).evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
      await page.getByLabel('E-mail', { exact: true }).fill(`nao-existe-${name}@example.invalid`);
      await page.getByRole('button', { name: 'Solicitar recuperação' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Se existir uma conta com este e-mail' })).toBeVisible();
      await page.getByRole('button', { name: 'Voltar ao formulário' }).click();
      await expect(page.getByLabel('E-mail', { exact: true })).toBeVisible();
    });

    test('redefinir senha sem link de recuperação: senhas diferentes e prova ausente', async ({ page }) => {
      await page.goto('/redefinir-senha');
      await page.getByLabel('Nova senha', { exact: true }).fill('nova-senha-123');
      await page.getByRole('textbox', { name: 'Confirme a nova senha' }).fill('outra-senha-123');
      await page.getByRole('button', { name: 'Salvar nova senha' }).click();
      await expect(page.getByText('As senhas precisam ser iguais.')).toBeVisible();
      await page.getByRole('textbox', { name: 'Confirme a nova senha' }).fill('nova-senha-123');
      await page.getByRole('button', { name: 'Salvar nova senha' }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'O link de recuperação não é válido ou expirou.' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Solicitar um novo link' })).toHaveAttribute('href', '/recuperar-senha');
    });

    test('páginas privadas sem login levam a /entrar?returnTo e voltam ao destino após entrar', async ({ page }) => {
      for (const path of ['/aluno', '/aluno/agenda', '/aluno/reservas', '/aluno/historico', '/aluno/perfil', '/aluno/planos', '/admin', '/admin/alunos', '/admin/pagamentos', '/admin/configuracoes']) {
        await page.goto(path);
        await expect(page, path).toHaveURL(new RegExp(`/entrar\\?returnTo=${encodeURIComponent(path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
      }
      await page.goto('/aluno/historico');
      await page.getByLabel('E-mail', { exact: true }).fill('student-ui@example.invalid');
      await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
      await expect(page).toHaveURL(/\/aluno\/historico$/);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Seu histórico');
    });

    test('returnTo externo é ignorado (sem redirecionamento aberto)', async ({ page }) => {
      await page.goto('/entrar?returnTo=%2F%2Fevil.example%2Fphish');
      await page.getByLabel('E-mail', { exact: true }).fill('student-ui@example.invalid');
      await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
      await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/aluno$/);
    });
  });
}
