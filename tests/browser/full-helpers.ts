// Helpers of the full-*.spec.ts files: the harness runs with HARNESS_PROVIDERS=on, so
// sign-up, invitations, password recovery, Asaas, e-mail and push are answered by local
// stand-ins (harness-providers.mts). Nothing leaves this computer.
import { createHmac } from 'node:crypto';
import { expect, type Browser, type Page } from '@playwright/test';
import { DESKTOP, STATE_URL, watchConsole } from './qa-helpers';

export type Mail = { to: string; type: string; subject: string; text: string; link: string | null };
type Code = { id: string; value: number; reference: string; active: boolean };
export type Providers = { mail: Mail[]; push: number; refreshes: number; asaas: { pix: Code[]; links: (Code & { billingType: string; installments: number })[]; down: boolean }; mercadoPago: { pages: (Code & { excluded: string[]; installments: number })[] } };

const base = STATE_URL.replace(/\/state$/, '');
export const APP = 'http://127.0.0.1:3210';
export async function providers() { return (await fetch(`${base}/providers`)).json() as Promise<Providers>; }
export async function secrets() { return (await (await fetch(STATE_URL)).json()).providers as { webhookToken: string; cronSecret: string; mercadoPagoSecret: string }; }
export async function control(action: string, value?: number, id?: string) {
  const response = await fetch(`${base}/control`, { method: 'POST', body: JSON.stringify({ action, value, id }) }); expect(response.status, await response.text()).toBe(200);
}

export const mailsTo = async (to: string, type?: string) => (await providers()).mail.filter(item => item.to === to && (!type || item.type === type));
/** Waits for the nth e-mail of this type to this person and returns it. */
export async function mailTo(to: string, type: string, nth = 1) {
  await expect.poll(async () => (await mailsTo(to, type)).length, { message: `${type} e-mail to ${to}`, timeout: 15000 }).toBeGreaterThanOrEqual(nth);
  return (await mailsTo(to, type))[nth - 1];
}

/** A clean browser (another phone), nobody signed in. */
export async function freshBrowser(browser: Browser, viewport = DESKTOP) {
  const context = await browser.newContext({ viewport, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce', baseURL: APP });
  const page = await context.newPage(); const issues = watchConsole(page);
  return { context, page, issues, close: () => context.close() };
}
export async function login(page: Page, email: string, password: string) {
  await page.goto('/entrar'); await page.getByLabel('E-mail', { exact: true }).fill(email); await page.getByLabel('Senha', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
}
export async function signUp(page: Page, person: { name: string; email: string; password: string }) {
  await page.goto('/cadastro'); await page.getByLabel('Nome completo').fill(person.name); await page.getByLabel('E-mail', { exact: true }).fill(person.email);
  await page.getByLabel('Senha', { exact: true }).fill(person.password); await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Confira seu e-mail' })).toBeVisible();
}
/** Opens the link of an e-mail and presses its only button, like a person would. */
export async function openMailLink(page: Page, mail: Mail) {
  expect(mail.link).toContain(`${APP}/auth/confirm?token_hash=`); await page.goto(mail.link!);
  await page.getByRole('button', { name: 'Confirmar acesso' }).click();
}
/** A student created through the real sign-up and e-mail confirmation, already signed in. */
export async function newStudent(browser: Browser, name: string, viewport = DESKTOP) {
  const person = { name, email: `${name.toLowerCase().normalize('NFD').replace(/[^a-z]+/g, '-')}@example.invalid`, password: 'senha-de-teste-123' };
  const session = await freshBrowser(browser, viewport); await signUp(session.page, person);
  await openMailLink(session.page, await mailTo(person.email, 'signup')); await expect(session.page).toHaveURL(/\/aluno$/);
  return { ...session, ...person };
}

let events = 0;
/** What Asaas sends to the site when something happens to a payment. */
export async function asaasEvent(payment: { billingType: string; value: number; pixQrCodeId?: string; paymentLink?: string; externalReference?: string; id?: string; installment?: string }, event = 'PAYMENT_RECEIVED', extra: { token?: string; id?: string } = {}) {
  const { webhookToken } = await secrets(); const number = ++events;
  return fetch(`${APP}/api/webhooks/asaas`, { method: 'POST', headers: { 'content-type': 'application/json', 'asaas-access-token': extra.token ?? webhookToken },
    body: JSON.stringify({ id: extra.id ?? `evt_test_${number}`, event, payment: { id: `pay_test_${number}`, ...payment } }) });
}
/** Mercado Pago now has this payment in this situation (its notice is a separate step, and may never arrive). */
export async function mercadoPagoPayment(payment: { id: number; status: string; external_reference: string; transaction_amount: number; payment_type_id: string }) {
  const response = await fetch(`${base}/control`, { method: 'POST', body: JSON.stringify({ action: 'mercadopago-payment', payment: { status_detail: 'accredited', currency_id: 'BRL', ...payment } }) }); expect(response.status, await response.text()).toBe(200);
}
/** The notice Mercado Pago sends: only which payment changed, signed with the secret of the panel. */
export async function mercadoPagoNotice(id: number, secret?: string) {
  const ts = String(Date.now()); const requestId = crypto.randomUUID(); const v1 = createHmac('sha256', secret ?? (await secrets()).mercadoPagoSecret).update(`id:${id};request-id:${requestId};ts:${ts};`).digest('hex');
  return fetch(`${APP}/api/webhooks/mercadopago?source_news=webhooks&data.id=${id}&type=payment`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': requestId, 'x-signature': `ts=${ts},v1=${v1}` }, body: JSON.stringify({ action: 'payment.updated', type: 'payment', data: { id: String(id) } }) });
}
/** The 5-minute job that sends reminders. */
export async function runCron(secret?: string) {
  return fetch(`${APP}/api/cron/notifications`, { method: 'POST', headers: { authorization: `Bearer ${secret ?? (await secrets()).cronSecret}` } });
}
