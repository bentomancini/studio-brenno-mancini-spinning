import { z } from 'zod';
import type { SessionDTO } from './index';

// Waitlist, class messages and the extra notices (migration 202612110002).

/** SessionDTO.waitlist: only a published class that has not started has a list. */
export type SessionWaitlistDTO = { joined: boolean; position: number | null; size: number };
/** Every SessionDTO returned by the API (sessions, reservations[].session) now carries `waitlist`. */
export type SessionWithWaitlistDTO = SessionDTO & { waitlist: SessionWaitlistDTO };

/** POST /api/v1/sessions/:id/waitlist (idempotent: joining again returns the current position). */
export type WaitlistJoinDTO = { joined: true; position: number; size: number };
/** POST /api/v1/sessions/:id/waitlist/leave (idempotent). */
export type WaitlistLeaveDTO = { joined: false };
/** GET /api/v1/admin/sessions/:id/waitlist — in queue order (first = longest waiting). */
export type AdminWaitlistItemDTO = { studentId: string; studentName: string; createdAt: string; notifiedAt: string | null };
export type AdminWaitlistDTO = { items: AdminWaitlistItemDTO[] };
/** Business errors of the waitlist routes (HTTP 409 unless noted). */
export const waitlistErrorCodes = ['SESSION_NOT_FULL', 'SESSION_NOT_BOOKABLE', 'ALREADY_RESERVED', 'STUDENT_INACTIVE', 'NOT_FOUND'] as const;
export type WaitlistErrorCode = typeof waitlistErrorCodes[number];

/** POST /api/v1/admin/sessions/:id/message + Idempotency-Key. */
export const CLASS_MESSAGE_MIN = 5;
export const CLASS_MESSAGE_MAX = 500;
/** Messages per class per local day. More: 409 MESSAGE_LIMIT. */
export const CLASS_MESSAGE_DAILY_LIMIT = 5;
export const classMessageInput = z.strictObject({ text: z.string().trim().min(CLASS_MESSAGE_MIN).max(CLASS_MESSAGE_MAX) });
export type ClassMessageInput = z.input<typeof classMessageInput>;
/** queued = students with a confirmed reservation who will get it (e-mail + push). */
export type ClassMessageDTO = { queued: number };
/** Errors: MESSAGE_LIMIT (409), SESSION_NOT_BOOKABLE (409, class not published or already ended), NOT_FOUND (404), IDEMPOTENCY_CONFLICT (409). */
export const classMessageErrorCodes = ['MESSAGE_LIMIT', 'SESSION_NOT_BOOKABLE', 'NOT_FOUND', 'IDEMPOTENCY_CONFLICT'] as const;

/** Notices the Studio sends (e-mail and/or push). emailOptional: turned off by NotificationPrefsDTO.emailReminders=false. */
export const notificationTopics = [
  { kind: 'session_cancelled', label: 'Aula cancelada pelo Studio', emailOptional: false },
  { kind: 'class_reminder', label: 'Lembrete 2 horas antes da aula', emailOptional: true },
  { kind: 'payment_confirmed', label: 'Pagamento confirmado / plano liberado', emailOptional: false },
  { kind: 'plan_expiring', label: 'Plano vencendo (3 dias antes)', emailOptional: true },
  { kind: 'waitlist_spot', label: 'Vaga aberta na lista de espera', emailOptional: false },
  { kind: 'class_message', label: 'Recados do Studio sobre a sua aula', emailOptional: false },
  { kind: 'classes_received', label: 'Aulas recebidas de outra pessoa', emailOptional: false },
  { kind: 'session_moved', label: 'Mudança de horário de uma aula reservada', emailOptional: false },
  { kind: 'absence_notice', label: 'Falta sem cancelar no mensal ilimitado', emailOptional: false },
] as const;
export type NotificationTopicKind = typeof notificationTopics[number]['kind'];
