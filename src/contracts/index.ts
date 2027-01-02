import { z } from 'zod';
import type { PaymentMethod, PaymentStatus, SharedClassesDTO } from './billing-extra';

export const uuid = z.uuid();
const name = z.string().trim().min(1).max(120);
const email = z.email().max(254).transform(v => v.toLowerCase());
// 6 is the lowest minimum Supabase Auth accepts; keep both in sync.
const password = z.string().min(6).max(128);
const phone = z.string().trim().max(32).nullable();
export const credentials = z.strictObject({ email, password: z.string().min(1).max(128) });
export const signup = z.strictObject({ email, password, fullName: name });
export const recovery = z.strictObject({ email });
export const resetPassword = z.strictObject({ password });
/** Account created on the site whose e-mail link was never opened. admin: with this e-mail it enters as owner or teacher. */
export type PendingAccountDTO = { id: string; email: string; fullName: string | null; createdAt: string; admin: boolean };
export const confirmation = z.strictObject({ tokenHash: z.string().min(16).max(512).regex(/^[A-Za-z0-9_-]+$/), type: z.enum(['signup', 'invite', 'recovery']) });
export const profileUpdate = z.strictObject({ fullName: name.optional(), phone: phone.optional() }).refine(v => Object.keys(v).length > 0);
export const reservationCreate = z.strictObject({ sessionId: uuid, bikeId: uuid.optional() });
export const adminReservationCreate = reservationCreate.extend({ studentId: uuid });
export const empty = z.strictObject({});
const studentFields = { fullName: name, contactEmail: email.nullable().optional(), phone: phone.optional() };
export const studentCreate = z.strictObject(studentFields);
export const studentUpdate = studentCreate.partial().extend({ restore: z.literal(true).optional() }).refine(v => Object.keys(v).length > 0);
export const instructorCreate = z.strictObject({ name, bio: z.string().max(2000).nullable().optional() });
export const instructorUpdate = instructorCreate.partial().extend({ restore: z.literal(true).optional() }).refine(v => Object.keys(v).length > 0);
export const bikeCreate = z.strictObject({ label: z.string().trim().min(1).max(40) });
export const bikeUpdate = bikeCreate.partial().extend({ restore: z.literal(true).optional() }).refine(v => Object.keys(v).length > 0);
/** Admin → Bicicletas: a bike stays in the class map but cannot be booked. */
export const bikeAvailability = z.strictObject({ unavailable: z.boolean() });
const sessionFields = {
  title: z.string().trim().min(1).max(160), instructorId: uuid,
  startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }),
  timezone: z.string().min(1).max(80).refine(v => { try { new Intl.DateTimeFormat('pt-BR', { timeZone: v }); return true; } catch { return false; } }),
  capacity: z.number().int().min(1).max(10000), bikeMode: z.enum(['none', 'required']),
  bikeIds: z.array(uuid).max(10000).refine(v => new Set(v).size === v.length),
  status: z.enum(['draft', 'published', 'cancelled', 'completed']).optional(),
};
export const sessionCreate = z.strictObject(sessionFields).refine(v => Date.parse(v.endsAt) > Date.parse(v.startsAt), { path: ['endsAt'], message: 'Deve ser posterior ao início.' });
export const sessionUpdate = z.strictObject(sessionFields).partial().refine(v => Object.keys(v).length > 0);
const calendarDate = z.iso.date();
const clockTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
export const sessionSeriesCreate = z.strictObject({
  title: sessionFields.title, instructorId: uuid,
  startDate: calendarDate, startTime: clockTime,
  endDate: calendarDate, endTime: clockTime, untilDate: calendarDate,
  timezone: sessionFields.timezone, capacity: sessionFields.capacity,
  bikeMode: sessionFields.bikeMode, bikeIds: sessionFields.bikeIds,
  status: z.enum(['draft', 'published']),
}).refine(v => v.endDate >= v.startDate, { path: ['endDate'], message: 'O fim deve ser na data inicial ou posterior.' })
  .refine(v => v.untilDate >= v.startDate, { path: ['untilDate'], message: 'A data final deve incluir a primeira aula.' })
  .refine(v => Math.floor((Date.parse(`${v.untilDate}T00:00:00Z`) - Date.parse(`${v.startDate}T00:00:00Z`)) / 604800000) < 52,
    { path: ['untilDate'], message: 'O limite técnico é de 52 ocorrências.' });
const unconfigured = z.strictObject({ mode: z.literal('unconfigured') });
const unrestricted = z.strictObject({ mode: z.literal('unrestricted') });
const minutes = z.number().int().min(0).max(5256000);
export const policies = z.strictObject({
  bookingWindow: z.union([unconfigured, unrestricted, z.strictObject({ mode: z.literal('restricted'), minNoticeMinutes: minutes, maxAdvanceMinutes: minutes }).refine(v => v.maxAdvanceMinutes >= v.minNoticeMinutes)]),
  cancellation: z.union([unconfigured, unrestricted, z.strictObject({ mode: z.literal('restricted'), minNoticeMinutes: minutes })]),
  eligibility: z.union([unconfigured, unrestricted, z.strictObject({ mode: z.literal('restricted'), maxActiveReservations: z.number().int().min(1).max(10000) })]),
  adminOnBehalf: z.union([unconfigured, unrestricted, z.strictObject({ mode: z.literal('restricted'), allowed: z.literal(false) })]),
});
export const settingsUpdate = z.strictObject({ policies });
export const attendanceMark = z.strictObject({ status: z.enum(['present', 'absent']) });
export const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).optional(), offset: z.coerce.number().int().min(0).max(100000).optional(),
  from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional(),
  history: z.enum(['true', 'false']).transform(v => v === 'true').optional(), cancelledOnly: z.literal('true').transform(() => true).optional(), sessionId: uuid.optional(), studentId: uuid.optional(),
  q: z.string().trim().max(120).optional(),
}).refine(v => !v.cancelledOnly || v.history === true, { path: ['history'] });
export const operationKey = z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/);

// Plans and manual Pix payments.
export const checkout = z.strictObject({ planId: uuid });
/** Boleto (sempre à vista) ou cartão (até o parcelamento do admin), pagos na página do Asaas ou do Mercado Pago. */
export const asaasCheckout = z.strictObject({ planId: uuid, method: z.enum(['boleto', 'card']) });
export const asaasInstallments = z.strictObject({ cardMaxInstallments: z.number().int().min(1).max(12) });
export type AsaasCheckoutDTO = { url: string };
export type CardProvider = 'asaas' | 'mercadopago';
/** enabled: boleto and card are offered (provider: on whose page). pixAuto: each order gets its own Asaas Pix code and the plan is freed by the webhook. */
export type AsaasConfigDTO = { enabled: boolean; provider?: CardProvider; pixAuto: boolean; cardMaxInstallments: number };
/** Admin diagnosis of boleto and card on Mercado Pago. hidden: ready, but nobody sees it. testing: only the owners see it. */
export type MercadoPagoStatusDTO = { status: 'off' | 'bad_key' | 'no_webhook' | 'wrong_account' | 'unavailable' | 'hidden' | 'testing' | 'ready' };
/** payload null: this order is paid with the manual Pix. */
export type AsaasPixDTO = { payload: string | null };
/** Admin diagnosis of the automatic Pix. */
export type AsaasPixStatusDTO = { status: 'off' | 'sandbox' | 'no_webhook' | 'no_key' | 'unavailable' | 'no_database' | 'ready' };
const priceCents = z.number().int().min(100).max(10_000_000);
const planFields = {
  name: z.string().trim().min(1).max(60), description: z.string().trim().max(280).nullable().optional(),
  kind: z.enum(['period', 'credits']).optional(), classCredits: z.number().int().min(1).max(500).nullable().optional(),
  priceCents: priceCents.nullable().optional(), promoPriceCents: priceCents.nullable().optional(), promoEndsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  durationDays: z.number().int().min(1).max(730), bookUntilPreviousDay: z.boolean().optional(),
  active: z.boolean().optional(), sortOrder: z.number().int().min(0).max(1000).optional(),
  firstPurchasePercent: z.number().int().min(1).max(90).nullable().optional(),
};
type PlanInput = { kind?: 'period' | 'credits'; classCredits?: number | null; priceCents?: number | null; promoPriceCents?: number | null; promoEndsAt?: string | null; active?: boolean };
const planRules = <T extends z.ZodType<PlanInput>>(schema: T) => schema
  .refine(v => !(v.active && v.priceCents == null), { path: ['priceCents'], message: 'Defina o preço antes de ativar o plano.' })
  .refine(v => v.kind === undefined || (v.kind === 'credits') === (v.classCredits != null), { path: ['classCredits'], message: 'Pacotes precisam da quantidade de aulas; planos ilimitados não.' })
  .refine(v => v.promoPriceCents == null || (v.priceCents != null && v.promoPriceCents < v.priceCents), { path: ['promoPriceCents'], message: 'O preço promocional precisa ser menor que o preço oficial.' })
  .refine(v => v.promoEndsAt == null || v.promoPriceCents != null, { path: ['promoEndsAt'], message: 'Defina o preço promocional.' });
export const planCreate = planRules(z.strictObject(planFields));
export const planUpdate = planRules(z.strictObject(planFields).partial().refine(v => Object.keys(v).length > 0));
// Pix keys: e-mail, CPF/CNPJ digits, +55 phone or a random (EVP) key.
export const pixKey = z.string().trim().max(77).refine(v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || /^\d{11}$|^\d{14}$/.test(v) || /^\+55\d{10,11}$/.test(v) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v), { message: 'Use e-mail, CPF/CNPJ só com números, telefone no formato +55DDDNÚMERO ou chave aleatória.' });
export const billingUpdate = z.strictObject({
  pixKey: pixKey.nullable(), pixName: z.string().trim().min(1).max(25).nullable(), pixCity: z.string().trim().min(1).max(15).nullable(), requirePlan: z.boolean(),
}).refine(v => [v.pixKey, v.pixName, v.pixCity].every(x => x === null) || [v.pixKey, v.pixName, v.pixCity].every(x => x !== null), { path: ['pixKey'], message: 'Preencha chave, nome e cidade do recebedor.' });
export const paymentsQuery = z.strictObject({
  status: z.enum(['pending', 'paid', 'rejected', 'cancelled', 'voided']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(), offset: z.coerce.number().int().min(0).max(100000).optional(),
});
export type PlanKind = 'period' | 'credits';
export type PlanDTO = { id: string; name: string; description: string | null; kind: PlanKind; classCredits: number | null; priceCents: number | null; promoPriceCents: number | null; promoEndsAt: string | null; effectivePriceCents: number | null; onPromo: boolean; /** Discount for a student who never paid; absent before 202612290001. */ firstPurchasePercent?: number | null; firstPurchasePriceCents?: number | null; /** GET /me/billing: this student pays the first-purchase price (already in effectivePriceCents). */ firstPurchase?: boolean; durationDays: number; bookUntilPreviousDay: boolean; active: boolean; sortOrder: number; version: number };
export type PaymentDTO = { id: string; studentId: string; planId: string; planName: string; kind: PlanKind; classCredits: number | null; creditsLeft: number | null; bookUntilPreviousDay: boolean; amountCents: number; listPriceCents: number; durationDays: number; reference: string; status: PaymentStatus; startsAt: string | null; expiresAt: string | null; decidedAt: string | null; createdAt: string; version: number; method: PaymentMethod; note: string | null; voidedAt: string | null; voidReason: string | null; checkoutLinks?: { boleto?: string; card?: string; pix?: string } | null; /** The student was already shown the manual Pix of this order. */ manualPix?: boolean; /** Pack whose classes can be sent to other students (absent before 202612290003). */ shareable?: boolean; /** Classes of this pack that are with other students. */ creditsShared?: number };
export type MembershipDTO = { status: 'active' | 'expired' | 'none'; validUntil: string | null; planName: string | null; bookUntilPreviousDay: boolean; credits: number; creditsExpireAt: string | null; lastExpiredAt: string | null; /** A pack still in date, but with no classes left. */ creditsUsedUp?: boolean; /** Third absence of the month on the unlimited plan: no new bookings until then (absent before 202701010001). */ pausedUntil?: string | null; /** Classes sent to and received from other students (absent before 202612290003). */ shared?: { given: SharedClassesDTO[]; received: SharedClassesDTO[] }; pending: PaymentDTO | null };
export type PixDTO = { available: boolean; key: string | null; name: string | null; city: string | null };
export type StudentBillingDTO = { requirePlan: boolean; pix: PixDTO; membership: MembershipDTO; plans: PlanDTO[]; payments: PaymentDTO[] };
export type AdminBillingDTO = { billing: { pixKey: string | null; pixName: string | null; pixCity: string | null; requirePlan: boolean; version: number }; plans: PlanDTO[] };
export type AdminPaymentDTO = PaymentDTO & { studentName: string };
export type StudentMembershipDTO = { studentId: string; fullName: string; archivedAt: string | null; /** Never paid: still has the first-purchase discount. */ firstPurchase?: boolean; membership: MembershipDTO };

export type SessionIdentity = { userId: string; role: 'student' | 'admin'; studentId: string | null; /** Admin who sees payments and revenue. Missing = does not. */ finance?: boolean };
export type ReservationDTO = { id: string; sessionId: string; studentId: string; bikeId: string | null; bikeLabel: string | null; status: 'confirmed' | 'cancelled'; createdAt: string; cancelledAt: string | null; version: number; attendance: 'unmarked' | 'present' | 'absent' };
export type SessionDTO = { id: string; title: string; instructor: { id: string; name: string }; startsAt: string; endsAt: string; timezone: string; durationMinutes: number; sessionStatus: 'draft' | 'published' | 'cancelled' | 'completed'; capacity: number; availability: number; bikeMode: 'none' | 'required'; cancelUntil: string | null; myReservation: ReservationDTO | null; allowedActions: { reserve: boolean; reasonCode: string | null }; asOf: string; version: number };
export type SessionSeriesCreateDTO = { id: string; occurrenceCount: number; firstStartsAt: string; lastStartsAt: string };
export type OperationResult = { outcome: 'applied' | 'rejected'; reference: { reservationId: string; sessionId: string } | null; resource?: ReservationDTO; error?: { code: string }; replayed?: boolean; currentResource?: ReservationDTO | null };
export type OperationObservation = { state: 'not_observed' } | { state: 'observed'; operation: OperationResult; currentResource: ReservationDTO | null };

// Notifications (e-mail + Web Push). Only browser push services are accepted as
// endpoints (the server POSTs to them); keep in sync with app_private.push_endpoint_allowed.
export const pushEndpointPattern = /^https:\/\/([a-z0-9-]+\.)*(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)\/\S*$/;
const pushEndpoint = z.string().min(20).max(1000).regex(pushEndpointPattern);
// Accepts PushSubscription.toJSON() as is (expirationTime is ignored).
export const pushSubscriptionInput = z.strictObject({
  endpoint: pushEndpoint,
  expirationTime: z.number().nullable().optional(),
  keys: z.strictObject({ p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}={0,2}$/), auth: z.string().regex(/^[A-Za-z0-9_-]{16,32}={0,2}$/) }),
});
export type PushSubscriptionInput = z.input<typeof pushSubscriptionInput>;
export const pushSubscriptionRemove = z.strictObject({ endpoint: z.string().min(1).max(1000) });
export const notificationPrefsUpdate = z.strictObject({ emailReminders: z.boolean() });
export type NotificationPrefsDTO = { emailReminders: boolean; pushSubscriptions: number };
export type VapidPublicKeyDTO = { publicKey: string };
export * from './notifications-extra';
export * from './billing-extra';
