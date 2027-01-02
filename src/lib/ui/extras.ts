// Small pure helpers for the v2 screens (payments, reports, waitlist, terms).
import type { PaymentMethod, SessionV2, TermsFields } from './types-v2';
import { TERMS_VERSION } from './types-v2';

export const methodLabels: Record<PaymentMethod, string> = { pix: 'Pix', cash: 'Dinheiro', card: 'Cartão', boleto: 'Boleto', courtesy: 'Cortesia', other: 'Outro' };
export function methodLabel(method: string | null | undefined) { return method && method in methodLabels ? methodLabels[method as PaymentMethod] : null; }

// Reais typed by a person ("150", "150,00", "1.234,50", "R$ 99,9") → cents.
// null = empty; undefined = invalid.
export function parseReais(value: string): number | null | undefined {
  const clean = value.trim().replace(/^R\$\s*/i, '').replace(/\.(?=\d{3}(\D|$))/g, '');
  if (!clean) return null;
  if (!/^\d{1,6}([.,]\d{1,2})?$/.test(clean)) return undefined;
  return Math.round(Number(clean.replace(',', '.')) * 100);
}
export const toReais = (cents: number | null | undefined) => cents == null ? '' : (cents / 100).toFixed(2).replace('.', ',');

/** "João Conceição" → "joao conceicao": on a phone people search without accents (the server does the same). */
export const plainText = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

// Months as "YYYY-MM" (local calendar of the browser, Studio is in São Paulo).
export function monthOf(date = new Date()) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`; }
export function shiftMonth(month: string, delta: number) {
  const [year, value] = month.split('-').map(Number); const date = new Date(year, value - 1 + delta, 1);
  return monthOf(date);
}
export function monthLabel(month: string) {
  const [year, value] = month.split('-').map(Number);
  const label = new Date(year, value - 1, 15).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}
// First and last calendar day of a month, for the CSV export (from/to inclusive).
export function monthRange(month: string) {
  const [year, value] = month.split('-').map(Number); const last = new Date(year, value, 0).getDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}
export function exportHref(kind: 'payments' | 'reservations', from: string, to: string) {
  return `/api/v1/admin/reports/export?kind=${kind}&from=${from}&to=${to}`;
}
export function daysBetween(from: string, to: string) { return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000); }

// Waitlist applies only to a published, future, full class the student has not booked. With the
// bookings paused nobody is called for a spot, so only who is already on the list still sees it.
export function waitlistApplies(session: SessionV2, now = Date.now()) {
  return !!session.waitlist && session.sessionStatus === 'published' && session.availability <= 0
    && Date.parse(session.startsAt) > now && session.myReservation?.status !== 'confirmed'
    && (session.waitlist.joined || session.allowedActions.reasonCode !== 'ABSENCE_PAUSE');
}
export function waitlistText(waitlist: { joined: boolean; position: number | null; size: number }) {
  if (waitlist.joined) return waitlist.position ? `Você está na lista de espera (${waitlist.position}º de ${waitlist.size}).` : 'Você está na lista de espera.';
  return waitlist.size > 0 ? `${waitlist.size} ${waitlist.size === 1 ? 'pessoa está' : 'pessoas estão'} na lista de espera.` : 'Ninguém na lista de espera ainda.';
}

// Shows the "Atualizamos as regras" strip only when the backend sends the
// field (A1 merged) and the accepted version is not the current one.
export function needsTermsAcceptance(profile: TermsFields | null | undefined) {
  return !!profile && 'termsVersion' in profile && profile.termsVersion !== TERMS_VERSION;
}

export const ACCOUNT_DELETION_TEXT = (email: string | null) => `Olá! Quero pedir a exclusão da minha conta e dos meus dados no app do Studio.${email ? ` Meu e-mail de cadastro é ${email}.` : ''}`;
