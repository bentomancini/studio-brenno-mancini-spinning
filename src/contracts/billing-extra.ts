// Manual payments, undo, reports, public information, consent and LGPD.
// Re-exported by ./index (last line). Never import runtime values from ./index
// here: index re-exports this module, so only `import type` is safe.
import { z } from 'zod';
import type { MembershipDTO, PaymentDTO, PlanKind } from './index';

// Version of the Studio rules + privacy policy shown at sign-up (/regras, /privacidade).
export const TERMS_VERSION = '2026-12-11';

export const PAYMENT_METHODS = ['pix', 'cash', 'card', 'boleto', 'courtesy', 'other'] as const;
export type PaymentMethod = typeof PAYMENT_METHODS[number];
/** O Studio aceita somente Pix (e cortesia = plano liberado sem cobrança). As demais formas só existem para exibir histórico. */
export const MANUAL_PAYMENT_METHODS = ['pix', 'courtesy'] as const;
export type PaymentStatus = 'pending' | 'paid' | 'rejected' | 'cancelled' | 'voided';
export const paymentMethodLabels: Record<PaymentMethod, string> = { pix: 'Pix', cash: 'Dinheiro', card: 'Cartão', boleto: 'Boleto', courtesy: 'Cortesia', other: 'Outro' };
export const paymentStatusLabels: Record<PaymentStatus, string> = { pending: 'Pendente', paid: 'Pago', rejected: 'Recusado', cancelled: 'Cancelado', voided: 'Desfeito' };

const id = z.uuid();
const email = z.email().max(254).transform(v => v.toLowerCase());

// POST /auth/signup: same fields as `signup` + mandatory consent of the current version.
export const signupWithTerms = z.strictObject({
  email, password: z.string().min(6).max(128), fullName: z.string().trim().min(1).max(120),
  acceptTerms: z.literal(true, { error: 'Aceite as Regras do Studio e a Política de Privacidade para criar a conta.' }),
  termsVersion: z.literal(TERMS_VERSION, { error: 'Atualizamos as regras. Recarregue a página e aceite a versão atual.' }),
});
// POST /me/terms (accounts created before the consent, or after a new version).
export const termsAccept = z.strictObject({ termsVersion: z.literal(TERMS_VERSION, { error: 'Versão das regras desatualizada. Recarregue a página.' }) });

// POST /admin/payments (+ Idempotency-Key). courtesy is always registered as 0.
export const manualPaymentCreate = z.strictObject({
  studentId: id, planId: id, method: z.enum(MANUAL_PAYMENT_METHODS),
  amountCents: z.number().int().min(0).max(10_000_000).optional(),
  note: z.string().trim().max(200).nullable().optional(),
});
// POST /admin/payments/:id/void (+ If-Match).
export const paymentVoid = z.strictObject({ reason: z.string().trim().min(3, { error: 'Escreva o motivo (mínimo 3 letras).' }).max(200) });
// POST /me/credits/share (+ Idempotency-Key): classes of the student's own pack to another account.
export const creditsShare = z.strictObject({ paymentId: id, email, credits: z.number().int().min(1).max(500) });
/** Classes sent from one student to another. studentName is always the other person (first name and initial). */
export type SharedClassesDTO = { id: string; paymentId: string; planName: string; studentName: string; /** Includes the ones already used. */ credits: number; left: number; expiresAt: string };
/** Result of share and of take-back: how many classes moved and the other person. notified (share): a notice is on its way. */
export type ClassesMovedDTO = { studentName: string; credits: number; notified?: boolean };
// POST /admin/students/:id/anonymize (+ If-Match).
export const anonymizeStudent = z.strictObject({ confirm: z.literal('ANONIMIZAR', { error: 'Digite ANONIMIZAR para confirmar.' }) });

// GET /admin/reports/month?month=YYYY-MM
export const reportMonthQuery = z.strictObject({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) });
// GET /admin/reports/export?kind=payments|reservations&from=YYYY-MM-DD&to=YYYY-MM-DD (max 366 days, both included).
export const REPORT_EXPORT_MAX_DAYS = 366;
export const reportExportQuery = z.strictObject({ kind: z.enum(['payments', 'reservations']), from: z.iso.date(), to: z.iso.date() })
  .refine(v => v.to >= v.from, { path: ['to'], message: 'A data final precisa ser igual ou depois da inicial.' })
  .refine(v => (Date.parse(`${v.to}T00:00:00Z`) - Date.parse(`${v.from}T00:00:00Z`)) / 86400000 + 1 <= REPORT_EXPORT_MAX_DAYS,
    { path: ['to'], message: 'O período máximo é de 366 dias.' });
export type ReportExportKind = 'payments' | 'reservations';

// Extra fields of PaymentDTO (already part of PaymentDTO in ./index).
export type PaymentExtraFields = { method: PaymentMethod; note: string | null; voidedAt: string | null; voidReason: string | null };
// Result of POST /admin/payments and POST /admin/payments/:id/void.
export type ManualPaymentResultDTO = PaymentDTO & { studentName: string; membership: MembershipDTO };

// GET /admin/payments/reviews: Asaas and Mercado Pago (id "mp_...") payments that did not simply free a plan and need a decision.
export type PaymentReviewDTO = { id: string; outcome: 'paid_twice' | 'amount_mismatch' | 'not_pending' | 'needs_review' | 'discount_used'; event: string; paidCents: number | null; amountCents: number;
  reference: string; paymentStatus: PaymentStatus; planName: string; studentId: string; studentName: string; receivedAt: string };
export type PaymentReviewsDTO = { items: PaymentReviewDTO[] };

export type MonthReportDTO = ClassReportDTO & {
  revenueCents: number; // paid payments registered/confirmed in the month (voided ones excluded)
  revenueByMethod: Record<PaymentMethod, number>;
  paymentsCount: number; courtesyCount: number;
  expiringNext7Days: { studentId: string; studentName: string; phone: string | null; planName: string; expiresAt: string; creditsLeft: number | null }[];
};
/** What every administrator gets. MonthReportDTO is only for who sees payments. */
export type ClassReportDTO = {
  month: string; // YYYY-MM, America/Sao_Paulo
  activeStudents: number; // booked a class of the month or had a plan valid during the month
  newStudents: number; // students created in the month
  classesHeld: number; // published/completed classes of the month that already ended
  reservationsConfirmed: number; // confirmed reservations in published/completed classes of the month
  attendancePresent: number; attendanceAbsent: number;
  occupancyPct: number; // 0..100 (1 decimal), average over classesHeld
};

export type PublicInfoDTO = {
  studio: { name: string; city: 'Holambra-SP'; whatsapp: string; instagram: string };
  policies: { bookingMinNoticeMinutes: number | null; bookingMaxAdvanceMinutes: number | null; cancellationMinNoticeMinutes: number | null; maxActiveReservations: number | null; requirePlan: boolean };
  plans: { id: string; name: string; description: string | null; kind: PlanKind; classCredits: number | null; durationDays: number; priceCents: number; promoPriceCents: number | null }[];
  nextClasses: { id: string; startsAt: string; endsAt: string; timezone: string; title: string; instructorName: string; capacity: number; available: number }[];
};
// Public contact of the Studio (same values as src/lib/ui/studio-info.ts).
export const PUBLIC_STUDIO: PublicInfoDTO['studio'] = { name: 'Sprint Club Holambra', city: 'Holambra-SP', whatsapp: '5519998381528', instagram: 'sprintclubholambra' };

// GET /me (extra fields) and POST /me/terms.
export type TermsDTO = { termsVersion: string | null; termsAcceptedAt: string | null };

// GET /me/export (file meus-dados-studio.json).
export type MyDataExportDTO = {
  format: 'studio-meus-dados/1'; exportedAt: string;
  account: { userId: string; email: string | null; fullName: string; phone: string | null; role: 'student' | 'admin'; createdAt: string; termsVersion: string | null; termsAcceptedAt: string | null; emailReminders: boolean };
  student: { id: string; fullName: string; contactEmail: string | null; phone: string | null; createdAt: string; archivedAt: string | null } | null;
  reservations: { id: string; classTitle: string; classStartsAt: string; classEndsAt: string; timezone: string; classStatus: string; instructorName: string; bikeLabel: string | null; status: 'confirmed' | 'cancelled'; createdAt: string; cancelledAt: string | null; attendance: 'unmarked' | 'present' | 'absent' }[];
  payments: PaymentDTO[];
  pushDevices: { userAgent: string | null; createdAt: string; lastSuccessAt: string | null }[];
};
export type AnonymizeResultDTO = { anonymized: true };
