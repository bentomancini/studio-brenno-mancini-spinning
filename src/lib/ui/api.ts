import type { MembershipDTO, OperationResult } from '@/contracts';
import { shortDateTime, STUDIO_TIMEZONE } from './format';

export class RequestError extends Error {
  constructor(public code: string, public status = 0, public fieldErrors?: Record<string, string[]>, public operation?: OperationResult) { super(code); }
  get ambiguous() { return this.status === 0 || this.status >= 500; }
}
export type ApiOptions = { method?: string; body?: unknown; version?: number; key?: string; signal?: AbortSignal; expectedActor?: string };
// Waitlist join/leave live under sessions/ but are bound to the student like any private write.
export function isDomainWrite(path: string, method = 'GET') { return (/^(?:me|reservations|admin)(?:\/|$)/.test(path) || /^sessions\/[^/]+\/waitlist(?:\/leave)?$/.test(path)) && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method.toUpperCase()); }
export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const domainWrite = isDomainWrite(path, options.method);
  if (domainWrite && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.expectedActor ?? '')) throw new RequestError('EXPECTED_ACTOR_REQUIRED', 422);
  let response: Response;
  try {
    response = await fetch(`/api/v1/${path}`, {
      method: options.method ?? 'GET', credentials: 'same-origin', cache: 'no-store',
      headers: { Accept: 'application/json', ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(options.version ? { 'If-Match': `"${options.version}"` } : {}), ...(options.key ? { 'Idempotency-Key': options.key } : {}), ...(domainWrite ? { 'X-Expected-Actor': options.expectedActor! } : {}) },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}), signal: options.signal ?? AbortSignal.timeout(20000),
    });
  } catch { throw new RequestError('NETWORK_UNCERTAIN'); }
  const envelope = await response.json().catch(() => null);
  if (!response.ok || !envelope || !('data' in envelope)) {
    const error = new RequestError(envelope?.error?.code ?? 'SERVICE_UNAVAILABLE', response.status >= 400 ? response.status : 503, envelope?.error?.fieldErrors, envelope?.error?.operation);
    if (response.status === 401 && !path.startsWith('auth/') && typeof window !== 'undefined') window.dispatchEvent(new Event('studio:expired'));
    throw error;
  }
  return envelope.data as T;
}
const messages: Record<string, string> = {
  ACTOR_CHANGED: 'A conta mudou em outra aba. Por segurança, nada foi feito. Entre de novo para continuar.',
  ACTOR_UNVERIFIED: 'Precisamos verificar a conta desta página. Aguarde um instante e tente de novo.',
  EXPECTED_ACTOR_REQUIRED: 'Não conseguimos confirmar sua conta. Atualize a página e tente de novo.',
  INVALID_CREDENTIALS: 'E-mail ou senha errados. Confira e tente de novo. Se esqueceu a senha, toque em “Esqueci minha senha”.', UNAUTHENTICATED: 'Você precisa entrar de novo para continuar.',
  ACCOUNT_DISABLED: 'Esta conta está desativada. Fale com o Studio.', FORBIDDEN: 'Sua conta não tem permissão para esta área.',
  EMAIL_NOT_CONFIRMED: 'Falta confirmar seu e-mail. Abra o e-mail que enviamos (veja também Spam e Promoções) e toque em “Confirmar”. Não achou? Toque em “Reenviar e-mail”.',
  RESEND_UNAVAILABLE: 'Não deu para enviar o e-mail agora. Espere alguns minutos e tente de novo, ou fale com o Studio.',
  ACCOUNTS_UNAVAILABLE: 'Não deu certo agora. Espere um pouco e tente de novo.', ACCOUNT_NOT_PENDING: 'Esta conta não pode ser confirmada por aqui. Atualize a página.',
  INVITATION_UNCONFIRMED: 'Confirme seu convite por e-mail antes de entrar.',
  RATE_LIMITED: 'Muitas tentativas agora. Espere um minuto e tente de novo.',
  SIGNUP_BUSY: 'Não deu para criar a conta agora. Se você acabou de se cadastrar, veja seu e-mail (e também o Spam). Se não, espere alguns minutos e tente de novo.',
  POLICY_UNCONFIGURED: 'O Studio ainda não terminou de configurar as reservas. Fale com o Studio.',
  SESSION_NOT_BOOKABLE: 'Esta aula não está disponível para reserva.', SESSION_FULL: 'Esta aula está lotada. Veja outros horários na agenda.',
  ALREADY_RESERVED: 'Você já tem uma reserva nesta aula. Confira suas reservas.', BOOKING_WINDOW: 'As reservas para esta aula ainda não abriram ou já fecharam.',
  RESERVATION_LIMIT: 'Você já tem o máximo de reservas ativas. Cancele uma ou aguarde a próxima aula passar.', CANCELLATION_WINDOW: 'Não dá mais para cancelar pelo app: o prazo terminou. Fale com o Studio.',
  BIKE_REQUIRED: 'Escolha uma bike para continuar.', BIKE_TAKEN: 'Esta bike acabou de ser reservada por outra pessoa. Escolha outra.',
  BIKE_NOT_IN_SESSION: 'Esta bike não faz parte da aula. Escolha outra.', BIKE_UNAVAILABLE: 'Esta bike está indisponível. Escolha outra.',
  PAYMENT_PROVIDER_UNAVAILABLE: 'Não foi possível abrir o pagamento por boleto ou cartão agora. Tente de novo em instantes ou pague por Pix.', PAYMENT_PROVIDER_UNCONFIGURED: 'Pagamento por boleto ou cartão não está disponível no momento. Pague por Pix.', BIKE_NOT_ALLOWED: 'Esta aula não permite escolher bike.',
  ADMIN_ON_BEHALF_UNCONFIGURED_OR_DENIED: 'As políticas do Studio não deixam reservar ou cancelar pelo aluno. Para mudar, abra o menu e toque em Políticas.',
  VERSION_CONFLICT: 'Este registro foi alterado por outra pessoa. Atualize e faça a mudança de novo.',
  RESOURCE_IN_USE: 'Este cadastro está em uso em uma aula. Troque ou cancele essa aula antes de arquivar.', RESOURCE_CONFLICT: 'Já existe um cadastro igual. Confira a lista.',
  SESSION_TERMINAL: 'Esta aula já terminou ou foi cancelada. Não dá mais para mudar.', INVALID_TRANSITION: 'Não dá para fazer essa mudança nesta aula.',
  CAPACITY_BELOW_RESERVATIONS: 'Já há mais alunos reservados do que esse número de vagas.', INSUFFICIENT_INVENTORY: 'Faltam bikes: marque pelo menos uma para cada vaga.',
  BIKE_SCHEDULE_OVERLAP: 'Estas bikes já estão em outra aula nesse horário.', BIKE_MODE_CONFLICT: 'Não dá para mudar a escolha de bike: já há alunos reservados.',
  INSTRUCTOR_INACTIVE: 'Este professor está arquivado. Escolha outro.', BIKE_INACTIVE: 'Uma das bikes marcadas está arquivada. Desmarque essa bike.', INVENTORY_HISTORY_DEPENDENCY: 'Uma das bikes que você tirou já foi reservada nesta aula. Marque de novo.',
  CANNOT_ARCHIVE_ADMIN: 'Este cadastro é de um administrador do Studio e não pode ser arquivado.',
  ANONYMIZE_AUTH_FAILED: 'Os dados já foram apagados, mas faltou apagar o e-mail de login. Tente de novo para concluir.',
  CANNOT_ARCHIVE_SELF: 'Você não pode arquivar seu próprio cadastro.', INVITATION_NOT_AVAILABLE: 'Este cadastro não pode receber um novo convite.',
  RECOVERY_INVALID: 'O link não vale mais. Peça um link novo.', CONFIRMATION_INVALID: 'O link não vale mais. Peça um link novo.',
  PASSWORD_UPDATE_FAILED_RESTART_RECOVERY: 'Não conseguimos trocar a senha. Peça um link novo e tente de novo.',
  NOT_FOUND: 'Não encontramos isto. Pode ter sido apagado.',
  VALIDATION_ERROR: 'Confira os campos indicados e tente novamente.', INVALID_INPUT: 'Confira os dados informados. Eles não foram aceitos.', INVALID_POLICY: 'Confira os números das políticas.',
  SIGNUP_FAILED: 'Não foi possível concluir o cadastro. Confira os dados ou tente entrar se já possui conta.',
  CSRF_REJECTED: 'Não deu certo. Atualize a página e tente de novo.',
  PLAN_REQUIRED: 'Para reservar, escolha um plano na aba Planos. Depois que o Studio confirmar o Pix, é só voltar aqui.',
  PLAN_PREVIOUS_DAY: 'No plano mensal, você reserva até o dia anterior da aula. Escolha uma aula a partir de amanhã.',
  ABSENCE_PAUSE: 'Suas reservas estão pausadas por 7 dias, porque você teve 3 faltas sem cancelar no mesmo mês. As aulas que você já reservou continuam valendo.',
  PIX_UNCONFIGURED: 'Os pagamentos por Pix ainda não foram configurados pelo Studio.',
  PLAN_UNAVAILABLE: 'Este plano não está disponível no momento. Atualize a página e escolha outro.',
  PAYMENT_NOT_PENDING: 'Este pagamento já foi resolvido. Atualize a lista para ver a situação atual.',
  PAYMENT_IN_USE: 'Não dá para desfazer: uma aula deste pacote já está reservada para uma aula que ainda não aconteceu, pelo aluno ou por quem recebeu aulas dele. Cancele essa reserva antes (o crédito volta) e tente de novo.',
  PACK_NOT_SHAREABLE: 'As aulas deste pacote não podem mais ser enviadas. Atualize a página.',
  RECIPIENT_NOT_FOUND: 'Não achamos uma conta com este e-mail. Confira se está certo. Se a pessoa ainda não tem conta, ela precisa criar uma e confirmar o e-mail antes.',
  RECIPIENT_IS_SELF: 'Este é o seu próprio e-mail. Use o e-mail da pessoa que vai receber as aulas.',
  NOT_ENOUGH_CLASSES: 'Você não tem mais tantas aulas para enviar. Escolha uma quantidade menor.',
  PAYMENT_NOT_PAID: 'Só dá para desfazer um pagamento que está como “Pago”. Atualize a lista.',
  CLASS_MESSAGE_LIMIT: 'Limite de 5 recados por aula no mesmo dia. Se precisar, avise pelo WhatsApp.',
  MESSAGE_LIMIT: 'Limite de 5 recados por aula no mesmo dia. Se precisar, avise pelo WhatsApp.',
  WAITLIST_NOT_AVAILABLE: 'A lista de espera não está disponível para esta aula. Atualize a página: pode ter aberto vaga.',
  SESSION_NOT_FULL: 'Esta aula tem vaga agora: reserve direto, sem lista de espera. Atualize a página.',
  STUDENT_INACTIVE: 'Este cadastro de aluno está arquivado. Reative-o antes de continuar.',
  DUPLICATE_BIKE: 'A mesma bike foi marcada duas vezes. Confira.',
  AMBIGUOUS_LOCAL_TIME: 'Este horário não existe ou é ambíguo no fuso da aula. Escolha outro horário.',
  INVALID_TIMEZONE: 'O fuso horário da aula não é válido.',
  INVITATION_CONFLICT: 'Este e-mail já está ligado a outra conta. Confira o cadastro antes de convidar.',
  RESERVATION_NOT_CONFIRMED: 'Esta reserva não está mais confirmada. Atualize a página.',
  CANNOT_ANONYMIZE_SELF: 'Você não pode apagar os dados da sua própria conta por aqui.',
  CANNOT_ANONYMIZE_ADMIN: 'Não é possível apagar os dados de um administrador.',
  INVALID_QUERY: 'Os filtros desta busca não são válidos. Limpe os filtros e tente de novo.',
  BIKE_CAPACITY_CONFLICT: 'Há mais vagas do que bikes livres nesta aula.',
  SESSION_STARTED: 'Esta aula já começou: não dá mais para reservar ou cancelar pelo app. Fale com o Studio.',
  ATTENDANCE_TOO_EARLY: 'A presença só pode ser marcada a partir do horário de início da aula.',
  TERMS_VERSION_MISMATCH: 'As regras foram atualizadas de novo. Recarregue a página e aceite a versão atual.',
  IDEMPOTENCY_CONFLICT: 'Já existe um pedido em andamento para esta aula. Toque em “Verificar situação” antes de tentar outro.',
};
export function errorMessage(error: unknown) { return error instanceof RequestError ? messages[error.code] ?? (error.status >= 500 || error.status === 0 ? 'O app não respondeu. Confira sua internet e tente de novo em alguns minutos.' : 'Não deu certo. Atualize a página e tente de novo.') : 'Não deu certo. Tente de novo.'; }
// The same refusals, said to who books in the name of a student (PLAN_REQUIRED and ABSENCE_PAUSE: only a teacher, the owners book for anybody).
const behalf: Record<string, string> = {
  PLAN_REQUIRED: 'Nada foi reservado: este aluno não tem plano válido nem aulas restantes para esta aula. Fale com os responsáveis pelo Studio.',
  ABSENCE_PAUSE: 'Nada foi reservado: as reservas deste aluno estão pausadas por 7 dias, porque este aluno teve 3 faltas sem cancelar no mesmo mês. Fale com os responsáveis pelo Studio.',
  ALREADY_RESERVED: 'Este aluno já tem reserva nesta aula.',
  RESERVATION_LIMIT: 'Nada foi reservado: este aluno já tem o máximo de reservas ao mesmo tempo. Cancele uma ou espere a próxima aula dele passar.',
};
export function behalfMessage(error: unknown) { return (error instanceof RequestError && behalf[error.code]) || errorMessage(error); }
export function reasonMessage(code: string | null) { return code ? messages[code] ?? 'A reserva não está disponível para esta aula.' : ''; }
// BOOKING_WINDOW is said for two opposite cases: too early (then, when it opens) and too late.
export function bookingWindowReason(startsAt: string, zone: string, maxAdvanceMinutes?: number | null, now = Date.now()) {
  const start = Date.parse(startsAt); const opens = maxAdvanceMinutes == null ? 0 : start - maxAdvanceMinutes * 60000;
  if (opens > now) return `As reservas abrem ${shortDateTime(new Date(opens).toISOString(), zone)}.`;
  return start - now > 86400000 ? 'As reservas para esta aula ainda não abriram.' : 'As reservas para esta aula já fecharam.';
}
// PLAN_REQUIRED with a plan still in date: it ends before this class. "Escolha um plano" would read as if the classes were gone.
// ABSENCE_PAUSE: until when, if the plan says it.
export const pausedText = (until: string) => `Suas reservas estão pausadas até ${shortDateTime(until, STUDIO_TIMEZONE)}, porque você teve 3 faltas sem cancelar no mesmo mês.`;
export function studentReason(code: string | null, membership?: Pick<MembershipDTO, 'credits' | 'validUntil' | 'pausedUntil'>) {
  if (code === 'ABSENCE_PAUSE' && membership?.pausedUntil) return pausedText(membership.pausedUntil);
  if (code !== 'PLAN_REQUIRED' || !membership || !(membership.credits > 0 || membership.validUntil)) return reasonMessage(code);
  const what = membership.credits > 0 ? `Você ainda tem ${membership.credits} ${membership.credits === 1 ? 'aula, mas ela vence' : 'aulas, mas elas vencem'}` : 'Seu plano termina';
  return `${what} antes desta data. Escolha um dia mais próximo ou compre outro plano na aba Planos.`;
}
