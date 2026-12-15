// Contracts of the "app mais versátil" round (SPEC-versatil.md), copied here
// while the backend branches (A1 pagamentos/relatórios/LGPD, A2 lista de
// espera/avisos) are not merged. On integration, swap these for the real
// exports of '@/contracts' (billing-extra / notifications-extra).
import type { AdminPaymentDTO, PaymentDTO, PlanKind, SessionDTO } from '@/contracts';

/* ---------- A1 — pagamentos manuais, desfazer, relatórios, info pública, LGPD ---------- */

// Versão atual das Regras do Studio + Política de Privacidade (A1 exporta TERMS_VERSION).
export const TERMS_VERSION = '2026-12-11';

export type PaymentMethod = 'pix' | 'cash' | 'card' | 'boleto' | 'courtesy' | 'other';
export const paymentMethods: PaymentMethod[] = ['pix', 'cash', 'card', 'boleto', 'courtesy', 'other'];
/** Formas aceitas ao lançar um pagamento: o Studio aceita somente Pix (cortesia = plano grátis). */
export const manualPaymentMethods: PaymentMethod[] = ['pix', 'courtesy'];
export type PaymentStatusV2 = PaymentDTO['status'] | 'voided';
// Fields A1 adds to PaymentDTO/AdminPaymentDTO. Optional here so the screens
// keep working against today's backend, which does not send them yet.
export type PaymentExtra = { method?: PaymentMethod; note?: string | null; voidedAt?: string | null; voidReason?: string | null };
export type PaymentV2 = Omit<PaymentDTO, 'status'> & PaymentExtra & { status: PaymentStatusV2 };
export type AdminPaymentV2 = Omit<AdminPaymentDTO, 'status'> & PaymentExtra & { status: PaymentStatusV2 };

// POST /api/v1/admin/payments (+ Idempotency-Key) → AdminPaymentDTO já pago.
export type ManualPaymentInput = { studentId: string; planId: string; method: PaymentMethod; amountCents?: number; note?: string };
// POST /api/v1/admin/payments/:id/void (+ If-Match) → AdminPaymentDTO com status 'voided'.
export type PaymentVoidInput = { reason: string };

// GET /api/v1/admin/reports/month?month=YYYY-MM
export type MonthReportDTO = {
  month: string; revenueCents: number; revenueByMethod: Partial<Record<PaymentMethod, number>>;
  paymentsCount: number; courtesyCount: number; activeStudents: number; newStudents: number;
  classesHeld: number; reservationsConfirmed: number; attendancePresent: number; attendanceAbsent: number;
  occupancyPct: number;
  expiringNext7Days: { studentId: string; studentName: string; planName: string; expiresAt: string; creditsLeft: number | null }[];
};
export type ReportExportKind = 'payments' | 'reservations';

// GET /api/v1/public/info (sem login, sem dados pessoais).
export type PublicInfoDTO = {
  studio: { name: string; city: string; whatsapp: string | null; instagram: string | null };
  policies: { bookingMinNoticeMinutes: number | null; bookingMaxAdvanceMinutes: number | null; cancellationMinNoticeMinutes: number | null; maxActiveReservations: number | null; requirePlan: boolean };
  plans: { id: string; name: string; description: string | null; kind: PlanKind; classCredits: number | null; durationDays: number; priceCents: number; promoPriceCents: number | null }[];
  nextClasses: { startsAt: string; endsAt: string; timezone: string; title: string; instructorName: string; capacity: number; available: number }[];
};

// GET /api/v1/me ganha estes campos; POST /api/v1/me/terms { termsVersion }.
export type TermsFields = { termsVersion?: string | null; termsAcceptedAt?: string | null };
// Cadastro: { email, password, fullName, acceptTerms: true, termsVersion }.
export type SignupTerms = { acceptTerms: true; termsVersion: string };
// POST /api/v1/admin/students/:id/anonymize (+ If-Match) → { anonymized: true }.
export const ANONYMIZE_CONFIRMATION = 'ANONIMIZAR';
export type AnonymizeInput = { confirm: typeof ANONYMIZE_CONFIRMATION };

/* ---------- A2 — lista de espera, avisos novos, recado para a turma ---------- */

export type WaitlistDTO = { joined: boolean; position: number | null; size: number };
// SessionDTO ganha `waitlist`. Opcional aqui: sem ele a tela segue como hoje.
export type SessionV2 = SessionDTO & { waitlist?: WaitlistDTO };
// POST /api/v1/sessions/:id/waitlist → { joined: true, position, size }; .../leave → { joined: false }.
export type WaitlistJoinResult = { joined: true; position: number; size: number } | { joined: false };
// GET /api/v1/admin/sessions/:id/waitlist
export type AdminWaitlistDTO = { items: { studentId: string; studentName: string; createdAt: string; notifiedAt: string | null }[] };
// POST /api/v1/admin/sessions/:id/message (+ Idempotency-Key) → { queued }.
export const CLASS_MESSAGE_MIN = 5;
export const CLASS_MESSAGE_MAX = 500;
export type ClassMessageResult = { queued: number };
