// Shared helpers for the v2 screen specs. The new backend routes (A1/A2) do not
// exist in this branch yet, so the specs answer them with page.route() using
// exactly the contracts of SPEC-versatil.md; every other request hits the real
// harness (Next/BFF + native SQL).
import { expect, type Browser, type Page, type Route } from '@playwright/test';
import { realError } from './qa-helpers';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const PHONE = { width: 390, height: 844 };
export type TestState = { sessionId: string; bikeIds: string[]; startsAt: string; instructorId: string; studentId: string };
export async function testState(page: Page): Promise<TestState> { return (await page.request.get('http://127.0.0.1:3211/__test/state')).json(); }

export async function signedIn(browser: Browser, role: 'student' | 'admin' | null, viewport = PHONE) {
  const context = await browser.newContext({ viewport, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce', acceptDownloads: true });
  const page = await context.newPage(); const errors: string[] = [];
  page.on('pageerror', error => { if (realError(error.message)) errors.push(error.message); });
  if (role) {
    await page.goto('/entrar'); await page.getByLabel('E-mail', { exact: true }).fill(`${role}-ui@example.invalid`); await page.getByLabel('Senha', { exact: true }).fill('test-browser-password-123');
    await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    await expect(page).toHaveURL(role === 'admin' ? /\/admin$/ : /\/aluno$/);
  }
  // Mocked routes may still be answering when the test ends; drop them first.
  return { page, errors, close: async () => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close(); } };
}

export function reply(route: Route, data: unknown, status = 200, headers: Record<string, string> = {}) {
  const body = status < 400 ? { data, requestId: 'test-request' } : { error: { code: data }, requestId: 'test-request' };
  return route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });
}
// Real response from the harness, patched (e.g. a SessionDTO with `waitlist`).
export async function patchJson<T>(route: Route, patch: (data: T) => T) {
  // A navigation can cancel the request while we fetch; then there is nothing left to answer.
  try { const response = await route.fetch(); const envelope = await response.json();
    await route.fulfill({ response, body: JSON.stringify({ ...envelope, data: patch(envelope.data) }) }); } catch (error) { if (!/already handled|closed|aborted|disposed/i.test(String(error))) throw error; }
}
export const apiPath = (pathname: string) => (url: URL) => url.pathname === `/api/v1/${pathname}`;

export async function noOverflow(page: Page) { expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); }

// Evidence prints (390x844) only when PRINTS_DIR is set, e.g. for the delivery report.
export async function snap(page: Page, name: string, fullPage = true) {
  const dir = process.env.PRINTS_DIR; if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage });
}

const inDays = (days: number, hour: number) => { const date = new Date(); date.setDate(date.getDate() + days); date.setUTCHours(hour + 3, 0, 0, 0); return date.toISOString(); };
export const publicInfo = {
  studio: { name: 'Sprint Club Holambra', city: 'Holambra-SP', whatsapp: '5519998381528', instagram: 'brennomancini', studioInstagram: 'sprintclubholambra' },
  policies: { bookingMinNoticeMinutes: 30, bookingMaxAdvanceMinutes: 4320, cancellationMinNoticeMinutes: 120, maxActiveReservations: 2, requirePlan: true },
  plans: [
    { id: 'p5', name: 'Pacote de 5 aulas', description: null, kind: 'credits', classCredits: 5, durationDays: 30, priceCents: 27990, promoPriceCents: 13995 },
    { id: 'pm', name: 'Mensal ilimitado', description: 'Todas as aulas do mês.', kind: 'period', classCredits: null, durationDays: 30, priceCents: 39990, promoPriceCents: null },
  ],
  nextClasses: [
    { startsAt: inDays(1, 18), endsAt: inDays(1, 19), timezone: 'America/Sao_Paulo', title: 'Spinning', instructorName: 'Brenno Mancini', capacity: 5, available: 2 },
    { startsAt: inDays(6, 18), endsAt: inDays(6, 19), timezone: 'America/Sao_Paulo', title: 'Spinning intenso', instructorName: 'Brenno Mancini', capacity: 5, available: 0 },
  ],
};
