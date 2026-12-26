// Shared helpers for the qa-*.spec.ts browser specs (QA of the flows in main).
// Runs against the isolated harness (controlled Auth HTTP + original SQL).
// The harness state URL is configurable so the same specs can run on a
// harness with other ports: HARNESS_STATE_URL=http://127.0.0.1:3411/__test/state
import { expect, test, type Browser, type BrowserContext, type Page, type APIResponse, type TestInfo } from '@playwright/test';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const STATE_URL = process.env.HARNESS_STATE_URL ?? 'http://127.0.0.1:3211/__test/state';
export const PASSWORD = 'test-browser-password-123';
/** iPhone/iPad engine: it has no clipboard permission to ask for, so the copied text is kept in the page. */
export const SAFARI = process.env.PLAYWRIGHT_BROWSER === 'webkit';
export const CLIPBOARD = SAFARI ? [] : ['clipboard-read', 'clipboard-write'];
/** Safari reports a request cancelled by leaving the page as an "access control" error, and being offline as an internal one. */
const SAFARI_NOISE = /due to access control checks|WebKit encountered an internal error/;
export const realError = (message: string) => !(SAFARI && SAFARI_NOISE.test(message));
export async function clipboard(context: BrowserContext) {
  if (!SAFARI) { await context.grantPermissions(CLIPBOARD); return; }
  await context.addInitScript(() => { let text = ''; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { text = value; }, readText: async () => text } }); });
}
export type Role = 'student' | 'admin';
export type HarnessState = { sessionId: string; bikeIds: string[]; startsAt: string; instructorId: string; studentId: string };
export const MOBILE = { width: 390, height: 844 };
export const DESKTOP = { width: 1366, height: 900 };
export const VIEWPORTS = [{ name: 'celular', viewport: MOBILE }, { name: 'desktop', viewport: DESKTOP }] as const;

export async function harnessState(): Promise<HarnessState> { return (await fetch(STATE_URL)).json() as Promise<HarnessState>; }

/** Evidence folder outside the repo, when available; falls back to the test output. */
export function evidencePath(info: TestInfo, name: string) {
  const root = process.env.QA_EVIDENCE_DIR;
  if (!root) return info.outputPath(name);
  mkdirSync(root, { recursive: true }); return join(root, name);
}

/** Collects console errors and uncaught page errors. Expected HTTP failures are ignored. */
export function watchConsole(page: Page, allow: RegExp[] = []) {
  const issues: string[] = [];
  const expected = /Failed to load resource: the server responded with a status of (?:401|403|404|409|412|422|428|429|503)|net::ERR_FAILED|net::ERR_INTERNET_DISCONNECTED|net::ERR_ABORTED/;
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (expected.test(text) || allow.some(rule => rule.test(text))) return;
    issues.push(`console: ${text} [${message.location().url}]`);
  });
  if (SAFARI) allow = [...allow, SAFARI_NOISE];
  page.on('pageerror', error => { if (!allow.some(rule => rule.test(error.message))) issues.push(`pageerror: ${error.message}`); });
  return issues;
}

export async function loginUI(page: Page, role: Role) {
  await page.goto('/entrar');
  await page.getByLabel('E-mail', { exact: true }).fill(`${role}-ui@example.invalid`);
  await page.getByLabel('Senha', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(role === 'admin' ? /\/admin$/ : /\/aluno$/);
}

/** Another person signs in on the same browser (after "Sair" in another tab): the cookies change under the open pages. */
export async function switchAccount(page: Page, role: Role) {
  const response = await page.request.post('/api/v1/auth/login', { headers: { Origin: originOf(page) }, data: { email: `${role}-ui@example.invalid`, password: PASSWORD } }); expect(response.status()).toBe(200);
  await page.goto(role === 'admin' ? '/admin' : '/aluno'); await expect(page.locator('main h1').first()).toBeVisible();
}

// One real login per role and harness instance (login is rate limited: 6/min
// per e-mail). Kept in a temp file keyed by the harness' seeded class id, so a
// worker restart after a failed test does not log in again.
async function cacheFile(role: Role) { const { sessionId } = await harnessState(); return join(tmpdir(), `studio-qa-auth-${sessionId}-${role}.json`); }
export async function forgetLogins() { for (const role of ['student', 'admin'] as Role[]) rmSync(await cacheFile(role), { force: true }); }
export async function signedIn(browser: Browser, role: Role, viewport: { width: number; height: number } = DESKTOP, extra: Parameters<Browser['newContext']>[0] = {}) {
  const options = { viewport, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce' as const, ...extra };
  let context: BrowserContext; const file = await cacheFile(role);
  if (existsSync(file)) {
    context = await browser.newContext({ ...options, storageState: file });
  } else {
    context = await browser.newContext(options);
    const page = await context.newPage(); await loginUI(page, role); await context.storageState({ path: file }); await page.close();
  }
  const page = await context.newPage();
  const issues = watchConsole(page);
  return { context, page, issues, close: () => context.close() };
}

export function originOf(page: Page) { const url = page.url(); return url.startsWith('http') ? new URL(url).origin : new URL(String(test.info().project.use.baseURL)).origin; }
export async function actorHeaders(page: Page, extra: Record<string, string> = {}) {
  const session = await page.request.get('/api/v1/session'); expect(session.status()).toBe(200);
  const actor = (await session.json()).data.userId as string;
  return { Origin: originOf(page), 'X-Expected-Actor': actor, ...extra };
}
export async function json(response: APIResponse, status = 200) {
  const body = await response.text();
  expect(response.status(), body.slice(0, 400)).toBe(status);
  return JSON.parse(body);
}

/** Creates a class through the real admin API (admin page must be on the app origin). */
export async function createSession(admin: Page, state: HarnessState, options: { title: string; startsAt: Date; minutes?: number; capacity?: number; bikeMode?: 'none' | 'required'; bikeIds?: string[]; status?: 'published' | 'draft' }) {
  const start = options.startsAt;
  const response = await admin.request.post('/api/v1/admin/sessions', { headers: await actorHeaders(admin), data: { title: options.title, instructorId: state.instructorId, startsAt: start.toISOString(), endsAt: new Date(start.getTime() + (options.minutes ?? 45) * 60000).toISOString(), timezone: 'America/Sao_Paulo', capacity: options.capacity ?? 1, bikeMode: options.bikeMode ?? 'none', bikeIds: options.bikeIds ?? [state.bikeIds[0]], status: options.status ?? 'published' } });
  return (await json(response)).data as { id: string; title: string; startsAt: string; version: number; capacity: number };
}
export async function setPolicies(admin: Page, policies: Record<string, unknown>) {
  const current = (await json(await admin.request.get('/api/v1/admin/settings'))).data;
  const response = await admin.request.patch('/api/v1/admin/settings', { headers: await actorHeaders(admin, { 'If-Match': `"${current.version}"` }), data: { policies: { ...current.policies, ...policies } } });
  return (await json(response)).data;
}
export const OPEN_POLICIES = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
export async function setBilling(admin: Page, patch: Partial<{ pixKey: string | null; pixName: string | null; pixCity: string | null; requirePlan: boolean }>) {
  const current = (await json(await admin.request.get('/api/v1/admin/billing'))).data.billing;
  const base = { pixKey: current.pixKey, pixName: current.pixName, pixCity: current.pixCity, requirePlan: current.requirePlan };
  const response = await admin.request.patch('/api/v1/admin/billing', { headers: await actorHeaders(admin, { 'If-Match': `"${current.version}"` }), data: { ...base, ...patch } });
  return (await json(response)).data;
}
export async function reserveApi(page: Page, sessionId: string, bikeId?: string, key = crypto.randomUUID()) {
  return page.request.post('/api/v1/reservations', { headers: await actorHeaders(page, { 'Idempotency-Key': key }), data: { sessionId, ...(bikeId ? { bikeId } : {}) } });
}
/** A date N days from now at a given local (America/Sao_Paulo, UTC-3) hour. */
export function daysFromNow(days: number, hourLocal = 9, minute = 0) {
  const date = new Date(); date.setUTCDate(date.getUTCDate() + days); date.setUTCHours(hourLocal + 3, minute, 0, 0); return date;
}
export function minutesFromNow(minutes: number) { const date = new Date(Date.now() + minutes * 60000); date.setUTCSeconds(0, 0); return date; }
export function localISODate(date: Date) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date); }

// Phones keep the exact date and "Dia/Semana" behind a button; wider screens show them.
export async function openDateTools(page: Page) {
  await expect(page.getByLabel('Escolha a data')).not.toHaveValue('');
  const toggle = page.getByRole('button', { name: 'Escolher outra data', exact: true });
  if (await toggle.isVisible()) await toggle.click();
}
export async function noHorizontalOverflow(page: Page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
}

/** Basic, automated accessibility probe. NOT a conformance audit. */
export async function a11yProbe(page: Page) {
  return page.evaluate(() => {
    const issues: string[] = [];
    const visible = (element: Element) => { const box = element.getBoundingClientRect(); const style = getComputedStyle(element); return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
    const h1 = [...document.querySelectorAll('h1')].filter(visible);
    if (h1.length !== 1) issues.push(`h1-count:${h1.length}`);
    const nameOf = (element: Element) => (element.getAttribute('aria-label') || (element.getAttribute('aria-labelledby') ?? '').split(' ').map(id => document.getElementById(id)?.textContent ?? '').join(' ') || element.textContent || (element as HTMLInputElement).title || '').trim();
    for (const element of document.querySelectorAll('button, a[href], [role="button"], [role="tab"], [role="switch"]')) if (visible(element) && !nameOf(element) && !(element as HTMLInputElement).labels?.length && !element.querySelector('img[alt]:not([alt=""])')) issues.push(`unnamed:${element.tagName}.${element.className}`);
    for (const control of document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input:not([type=hidden]), select, textarea')) {
      if (!visible(control) && control.type !== 'radio' && control.type !== 'checkbox') continue;
      if (!control.labels?.length && !control.getAttribute('aria-label') && !control.getAttribute('aria-labelledby')) issues.push(`unlabelled:${control.tagName}#${control.id}`);
    }
    const ids = [...document.querySelectorAll('[id]')].map(element => element.id); const dup = ids.filter((id, index) => ids.indexOf(id) !== index); if (dup.length) issues.push(`duplicate-id:${[...new Set(dup)].join(',')}`);
    if (document.documentElement.scrollWidth > innerWidth + 1) issues.push(`horizontal-overflow:${document.documentElement.scrollWidth}>${innerWidth}`);
    // Contrast of the main texts (headings, paragraphs, labels, buttons) against the first opaque ancestor background.
    const parse = (value: string) => { const m = value.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
    const lum = (c: { r: number; g: number; b: number }) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
    const background = (element: Element | null): { r: number; g: number; b: number } => { while (element) { const style = getComputedStyle(element); if (style.backgroundImage && style.backgroundImage !== 'none') return { r: -1, g: -1, b: -1 }; const c = parse(style.backgroundColor); if (c && c.a > 0.9) return c; element = element.parentElement; } return { r: 255, g: 255, b: 255 }; };
    const low: string[] = [];
    for (const element of document.querySelectorAll('main h1, main h2, main h3, main p, main label, main button, main a.button, main dt, main dd, main small, main .hint')) {
      if (!visible(element) || !element.textContent?.trim()) continue;
      const style = getComputedStyle(element); const fg = parse(style.color); const bg = background(element);
      if (!fg || bg.r < 0) continue;
      const l1 = lum(fg), l2 = lum(bg); const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const size = parseFloat(style.fontSize); const bold = Number(style.fontWeight) >= 700; const large = size >= 24 || (bold && size >= 18.66);
      if (ratio < (large ? 3 : 4.5)) low.push(`${element.tagName}:"${element.textContent.trim().slice(0, 30)}":${ratio.toFixed(2)}`);
    }
    if (low.length) issues.push(`low-contrast:${low.slice(0, 6).join(' | ')}`);
    // Primary actions (filled/secondary buttons and button-links in main) at least 44x44 CSS px.
    const small: string[] = [];
    for (const element of document.querySelectorAll('main button:not(.quiet):not([role=tab]), main a.button, main input[type=radio], main input[type=checkbox], main [role=switch]')) {
      if (!visible(element)) continue; const target = element.matches('input') ? (element.closest('label') ?? element) : element; const box = target.getBoundingClientRect();
      if (box.height < 43.5 || box.width < 43.5) small.push(`${element.tagName}:"${(element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 24)}":${Math.round(box.width)}x${Math.round(box.height)}`);
    }
    if (small.length) issues.push(`small-target:${small.slice(0, 6).join(' | ')}`);
    return issues;
  });
}
/** Tabs to the first focusable control in main and checks that focus is visibly indicated. */
export async function focusVisible(page: Page) {
  const hasFocusable = await page.locator('main').evaluate(main => !!main.querySelector('a[href], button:not([disabled]), input:not([disabled]), select'));
  if (!hasFocusable) return 'ok';
  await page.locator('main').evaluate(main => { const first = main.querySelector<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select'); first?.focus({ focusVisible: true } as FocusOptions); return !!first; }).then(found => found);
  await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
  return page.evaluate(() => { const element = document.activeElement as HTMLElement | null; if (!element || element === document.body) return 'no-focus'; const style = getComputedStyle(element); const outline = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0; const ring = style.boxShadow && style.boxShadow !== 'none'; const shell = element.closest('.password, .date-input-shell'); const shellRing = !!shell && getComputedStyle(shell).boxShadow !== 'none'; return outline || ring || shellRing ? 'ok' : `no-indicator:${element.tagName}.${element.className}`; });
}
