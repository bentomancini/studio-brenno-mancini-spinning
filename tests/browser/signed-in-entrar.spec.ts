// "Entrar" of the public pages, for somebody whose account is already open: no password again.
import { test, expect } from '@playwright/test';
import { DESKTOP, MOBILE, signedIn } from './qa-helpers';

for (const [role, home, viewport] of [['student', '/aluno', MOBILE], ['admin', '/admin', DESKTOP]] as const) {
  test(`${role}: com a conta aberta, "Entrar" leva direto para dentro; depois de sair, pede a senha`, async ({ browser }) => {
    const { page, context, issues, close } = await signedIn(browser, role, viewport);
    try {
      for (const path of ['/regras', '/privacidade', '/']) {
        await page.goto(path); await page.getByRole('link', { name: 'Entrar', exact: true }).first().click();
        await expect(page).toHaveURL(new RegExp(`${home}$`)); await expect(page.locator('main h1').first()).toBeVisible();
      }
      // Goes back to the page asked for, and never to a page of the other role or another site.
      await page.goto(`/entrar?returnTo=${encodeURIComponent(`${home}/agenda`)}`); await expect(page).toHaveURL(new RegExp(`${home}/agenda$`));
      await page.goto('/entrar?returnTo=%2F%2Fevil.example%2Fphish'); await expect(page).toHaveURL(new RegExp(`${home}$`));
      if (role === 'student') { await page.goto('/entrar?returnTo=%2Fadmin%2Falunos'); await expect(page).toHaveURL(/\/aluno$/); }
      // The message of a link that no longer works is still shown.
      await page.goto('/entrar?result=invalid_link'); await expect(page.getByRole('button', { name: 'Entrar', exact: true })).toBeVisible();
      // Without the session, and with a broken one, the form is there.
      const session = await context.cookies(); await context.clearCookies(); await page.goto('/entrar'); await expect(page.getByRole('button', { name: 'Entrar', exact: true })).toBeEnabled();
      await context.addCookies(session.map(cookie => ({ ...cookie, value: 'base64-quebrado' }))); await page.goto('/entrar'); await expect(page.getByRole('button', { name: 'Entrar', exact: true })).toBeEnabled();
      expect(issues).toEqual([]);
    } finally { await close(); }
  });
}
