// UX on the phone: the agenda opens on the next class, the booking panel is
// reachable without scrolling and the admin marks attendance on the class screen.
import { test, expect, type Browser } from '@playwright/test';
import { openDateTools, realError } from './qa-helpers';

async function phone(browser: Browser, role: 'student' | 'admin') {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce' });
  const page = await context.newPage(); const errors: string[] = [];
  page.on('pageerror', error => { if (realError(error.message)) errors.push(error.message); });
  const response = await page.request.post('/api/v1/auth/login', { headers: { Origin: 'http://127.0.0.1:3210' }, data: { email: `${role}-ui@example.invalid`, password: 'test-browser-password-123' } });
  expect(response.status()).toBe(200);
  return { page, errors, close: () => context.close() };
}

test('phone: next class first, booking without scrolling, attendance on the class screen', async ({ browser, request }) => {
  test.setTimeout(120000);
  const state = await (await request.get('http://127.0.0.1:3211/__test/state')).json() as { sessionId: string; startsAt: string };
  const classDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(state.startsAt));
  const student = await phone(browser, 'student');
  const admin = await phone(browser, 'admin');
  try {
    // 1. The agenda jumps to the next day with a class and marks it with a dot.
    await student.page.goto('/aluno/agenda');
    await expect(student.page.getByLabel('Escolha a data')).toHaveValue(classDay);
    await expect(student.page.getByRole('heading', { name: 'TEST · Aula de integração UI' })).toBeVisible();
    await expect(student.page.getByRole('button', { name: /, com aula$/ }).first()).toBeVisible();
    // An empty day offers a shortcut to the next class.
    await openDateTools(student.page); await student.page.getByRole('button', { name: 'Hoje', exact: true }).click();
    const shortcut = student.page.getByRole('button', { name: /^Ver próxima aula: / });
    if (classDay !== new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date())) {
      await expect(shortcut).toBeVisible();
      await shortcut.click();
      await expect(student.page.getByLabel('Escolha a data')).toHaveValue(classDay);
    }
    await expect(student.page.getByText('Vagas não ficam retidas')).toHaveCount(0);

    // Production cancellation policy (200 min) so the API sends a real cancelUntil.
    const adminIdentity = (await (await admin.page.request.get('/api/v1/session')).json()).data;
    const settings = (await (await admin.page.request.get('/api/v1/admin/settings')).json()).data;
    const saved = await admin.page.request.patch('/api/v1/admin/settings', { headers: { Origin: 'http://127.0.0.1:3210', 'X-Expected-Actor': adminIdentity.userId, 'If-Match': `"${settings.version}"` }, data: { policies: { ...settings.policies, cancellation: { mode: 'restricted', minNoticeMinutes: 200 } } } });
    expect(saved.status()).toBe(200);
    const deadline = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).format(new Date(Date.parse(state.startsAt) - 200 * 60000));

    // 2. Class screen: summary line, and the booking panel above the fold.
    await student.page.goto(`/aluno/aulas/${state.sessionId}`);
    await expect(student.page.getByText(new RegExp(`^Se desistir, você pode cancelar até \\S+ \\d{2}/\\d{2}, ${deadline}\\.$`))).toBeVisible();
    await expect(student.page.locator('.page-heading p')).toHaveText(/^\S+ \d{2}\/\d{2} · \d{2}:\d{2}–\d{2}:\d{2} · TEST · Instrutor de contrato · (\d vagas livres|1 vaga livre|Lotada)$/);
    const confirm = student.page.getByRole('button', { name: 'Confirmar reserva', exact: true });
    const nav = await student.page.getByRole('navigation', { name: 'Navegação rápida do aluno' }).boundingBox();
    const bike = student.page.getByLabel('TEST-B02Livre');
    expect((await bike.boundingBox())!.y).toBeLessThan(nav!.y);
    await bike.check();
    const box = await confirm.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(nav!.y);
    expect(await student.page.evaluate(() => scrollY)).toBe(0);
    await expect(student.page.getByText('A confirmação só acontece')).toHaveCount(0);
    await confirm.click();
    await expect(student.page.getByRole('heading', { name: 'Sua reserva está confirmada.' })).toBeVisible();
    await expect(student.page.getByText('Sua vaga está garantida.')).toBeVisible();
    await expect(student.page.getByText('Bike TEST-B02')).toBeVisible();
    await expect(student.page.getByText(new RegExp(`^Você pode cancelar até \\S+ \\d{2}/\\d{2}, ${deadline}\\.$`))).toBeVisible();
    await expect(student.page.getByText(/^Presença/)).toHaveCount(0);
    const google = student.page.getByRole('link', { name: 'Google Agenda' });
    await expect(google).toHaveAttribute('href', /^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE/);
    const download = student.page.waitForEvent('download');
    await student.page.getByRole('button', { name: 'Outro calendário' }).click();
    expect((await download).suggestedFilename()).toBe('aula-sprint-club-holambra.ics');

    // Profile: "Fale com o Studio" with WhatsApp and Instagram.
    await student.page.goto('/aluno/perfil');
    await expect(student.page.getByRole('heading', { name: 'Fale com o Studio' })).toBeVisible();
    await expect(student.page.getByRole('link', { name: 'WhatsApp (19) 99838-1528' })).toHaveAttribute('href', 'https://wa.me/5519998381528');

    // 3. Admin: next class on the home, attendance right on the class screen.
    await admin.page.goto('/admin');
    await expect(admin.page.getByText(/Próxima aula|Aula acontecendo agora/)).toBeVisible();
    await admin.page.getByRole('link', { name: 'Ver alunos e presença' }).click();
    await expect(admin.page).toHaveURL(new RegExp(`/admin/aulas/${state.sessionId}$`));
    // The roster row (the bike map below also shows the name, without buttons).
    const row = admin.page.getByRole('listitem').filter({ hasText: 'TEST · Aluno UI' }).filter({ has: admin.page.getByRole('button', { name: 'Veio', exact: true }) });
    await expect(row).toContainText('Bike TEST-B02');
    await expect(admin.page.getByText(/Versão \d/)).toHaveCount(0);
    // The class is tomorrow: attendance opens at the class start (tests/browser/attendance.spec.ts marks it).
    await expect(row.getByRole('button', { name: 'Veio', exact: true })).toBeDisabled();
    await expect(admin.page.getByText(/A presença .* pode ser marcada a partir do início da aula/)).toBeVisible();
    expect(await admin.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    expect(student.errors).toEqual([]); expect(admin.errors).toEqual([]);
    await student.close(); await admin.close();
  }
});

test('public home on the phone shows both Entrar and Criar conta', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true, locale: 'pt-BR' });
  const page = await context.newPage();
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Navegação principal' });
  await expect(nav.getByRole('link', { name: 'Entrar' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Criar conta' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Contato do Studio' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await context.close();
});
