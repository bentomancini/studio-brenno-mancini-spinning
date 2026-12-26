// QA (main 8bb2f83): basic automated accessibility probe on every screen, on a
// phone (390x844), a desktop (1366x900) and the narrowest phone (320px):
// one h1, named controls, unique ids, visible focus, no horizontal scroll,
// text contrast (computed) and 44px targets on the main actions.
// This is a smoke probe, NOT a WCAG conformance audit.
import { test, expect, type Page } from '@playwright/test';
import { a11yProbe, focusVisible, harnessState, SAFARI, signedIn, watchConsole, type Role } from './qa-helpers';

type Screen = { role: Role | 'public'; path: string | ((sessionId: string) => string); label: string; open?: (page: Page) => Promise<void> };
const SCREENS: Screen[] = [
  { role: 'public', path: '/', label: 'home' }, { role: 'public', path: '/entrar', label: 'entrar' }, { role: 'public', path: '/cadastro', label: 'cadastro' },
  { role: 'public', path: '/recuperar-senha', label: 'recuperar' }, { role: 'public', path: '/redefinir-senha', label: 'redefinir' },
  { role: 'student', path: '/aluno', label: 'aluno-inicio' }, { role: 'student', path: '/aluno/agenda', label: 'aluno-agenda' }, { role: 'student', path: id => `/aluno/aulas/${id}`, label: 'aluno-aula' },
  { role: 'student', path: '/aluno/reservas', label: 'aluno-reservas' }, { role: 'student', path: '/aluno/historico', label: 'aluno-historico' }, { role: 'student', path: '/aluno/planos', label: 'aluno-planos' }, { role: 'student', path: '/aluno/perfil', label: 'aluno-perfil' },
  { role: 'admin', path: '/admin', label: 'admin-inicio' }, { role: 'admin', path: '/admin/agenda', label: 'admin-agenda' }, { role: 'admin', path: id => `/admin/aulas/${id}`, label: 'admin-aula' },
  { role: 'admin', path: '/admin/alunos', label: 'admin-alunos' }, { role: 'admin', path: '/admin/instrutores', label: 'admin-instrutores' }, { role: 'admin', path: '/admin/bicicletas', label: 'admin-bicicletas' },
  { role: 'admin', path: '/admin/reservas', label: 'admin-reservas' }, { role: 'admin', path: '/admin/presencas', label: 'admin-presencas' }, { role: 'admin', path: '/admin/pagamentos', label: 'admin-pagamentos' },
  { role: 'admin', path: '/admin/configuracoes', label: 'admin-politicas' },
  { role: 'admin', path: '/admin/aulas/nova', label: 'admin-nova-aula' },
];
// Known failures, each tied to a reported bug. Key: `${label}@${width}:${category}`.
const KNOWN: Record<string, string> = {};

async function open(browser: import('@playwright/test').Browser, screen: Screen, viewport: { width: number; height: number }) {
  const state = await harnessState();
  const path = typeof screen.path === 'function' ? screen.path(state.sessionId) : screen.path;
  if (screen.role === 'public') { const context = await browser.newContext({ viewport, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce' }); const page = await context.newPage(); return { page, issues: watchConsole(page), close: () => context.close(), path }; }
  const session = await signedIn(browser, screen.role, viewport); return { page: session.page, issues: session.issues, close: session.close, path };
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1366, height: 900 }]) {
  for (const screen of SCREENS) {
    test(`a11y ${screen.label} @${viewport.width}`, async ({ browser }, info) => {
      const { page, issues, close, path } = await open(browser, screen, viewport);
      try {
        await page.goto(path); await page.waitForLoadState('networkidle'); await expect(page.locator('.loading')).toHaveCount(0);
        await page.evaluate(() => document.fonts.ready);
        const found = await a11yProbe(page);
        // Safari only tabs through links and buttons when the person turns that on.
        const focus = SAFARI ? 'ok' : await focusVisible(page); if (focus !== 'ok') found.push(`focus:${focus}`);
        await info.attach('a11y.json', { body: JSON.stringify({ path, viewport, found }, null, 2), contentType: 'application/json' });
        const unexpected = found.filter(issue => !KNOWN[`${screen.label}@${viewport.width}:${issue.split(':')[0]}`]);
        const known = found.filter(issue => KNOWN[`${screen.label}@${viewport.width}:${issue.split(':')[0]}`]);
        if (known.length) info.annotations.push({ type: 'known-bug', description: known.join(' / ') });
        expect(unexpected, `${path} @${viewport.width}`).toEqual([]);
        expect(issues).toEqual([]);
      } finally { await close(); }
    });
  }
}

test('320px: nenhuma tela tem rolagem horizontal', async ({ browser }) => {
  test.setTimeout(120000);
  const overflow: string[] = [];
  for (const screen of SCREENS) {
    const { page, close, path } = await open(browser, screen, { width: 320, height: 700 });
    try {
      await page.goto(path); await page.waitForLoadState('networkidle'); await page.evaluate(() => document.fonts.ready);
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      if (width > 321) overflow.push(`${path}:${width}`);
    } finally { await close(); }
  }
  expect(overflow).toEqual([]);
});
