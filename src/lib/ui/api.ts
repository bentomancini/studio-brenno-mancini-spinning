import type { OperationResult } from '@/contracts';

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
  ACTOR_CHANGED: 'A conta mudou em outra aba. Esta ação não foi aplicada. Entre novamente ou atualize o contexto antes de continuar; não repetiremos a operação automaticamente.',
  ACTOR_UNVERIFIED: 'Precisamos verificar a conta desta página antes de enviar ações. Aguarde a verificação ou tente verificar novamente.',
  EXPECTED_ACTOR_REQUIRED: 'Não foi possível vincular esta ação à sua conta original. Atualize o contexto antes de continuar.',
  INVALID_CREDENTIALS: 'Não foi possível entrar. Confira seu e-mail e sua senha.', UNAUTHENTICATED: 'Sua sessão expirou. Entre novamente para continuar.',
  ACCOUNT_DISABLED: 'O acesso desta conta está desativado. Procure a administração do Studio.', FORBIDDEN: 'Sua conta não tem permissão para esta área.',
  INVITATION_UNCONFIRMED: 'Confirme seu convite por e-mail antes de entrar.',
  RATE_LIMITED: 'Muitas tentativas. Aguarde um minuto antes de tentar novamente.',
  POLICY_UNCONFIGURED: 'As regras de reserva ainda não foram configuradas pelo Studio. Esta ação não está disponível.',
  SESSION_NOT_BOOKABLE: 'Esta aula não está disponível para reserva.', SESSION_FULL: 'Esta aula está lotada. Veja outros horários na agenda.',
  ALREADY_RESERVED: 'Você já tem uma reserva nesta aula. Confira suas reservas.', BOOKING_WINDOW: 'As reservas para esta aula ainda não abriram ou já fecharam.',
  RESERVATION_LIMIT: 'Você já tem o máximo de reservas ativas. Cancele uma ou aguarde a próxima aula passar.', CANCELLATION_WINDOW: 'Não dá mais para cancelar pelo app: o prazo terminou. Fale com o Studio.',
  BIKE_REQUIRED: 'Escolha uma bike para continuar.', BIKE_TAKEN: 'Esta bike acabou de ser reservada por outra pessoa. Escolha outra.',
  BIKE_NOT_IN_SESSION: 'Esta bike não faz parte da aula. Escolha outra.', BIKE_UNAVAILABLE: 'Esta bike está indisponível. Escolha outra.',
  PAYMENT_PROVIDER_UNAVAILABLE: 'Não foi possível abrir o pagamento por boleto ou cartão agora. Tente de novo em instantes ou pague por Pix.', PAYMENT_PROVIDER_UNCONFIGURED: 'Pagamento por boleto ou cartão ainda não está disponível. Pague por Pix.', BIKE_NOT_ALLOWED: 'Esta aula não permite escolher bike.',
  ADMIN_ON_BEHALF_UNCONFIGURED_OR_DENIED: 'A operação em nome do aluno não foi autorizada nas políticas do Studio.',
  VERSION_CONFLICT: 'Este registro foi alterado por outra pessoa. Recarregue os dados antes de editar novamente.',
  RESOURCE_IN_USE: 'Este cadastro está em uso em uma aula. Resolva as dependências antes de arquivar.', RESOURCE_CONFLICT: 'Já existe um registro conflitante. Confira a listagem.',
  SESSION_TERMINAL: 'Esta aula já foi encerrada ou cancelada e seu histórico não pode ser alterado.', INVALID_TRANSITION: 'Esta mudança de estado não é permitida.',
  CAPACITY_BELOW_RESERVATIONS: 'A capacidade não pode ser menor que o número de reservas confirmadas.', INSUFFICIENT_INVENTORY: 'Selecione bicicletas ativas suficientes para a capacidade da aula.',
  BIKE_SCHEDULE_OVERLAP: 'Há bicicletas em uso em outra aula nesse horário.', BIKE_MODE_CONFLICT: 'A escolha de bicicleta conflita com reservas existentes.',
  INSTRUCTOR_INACTIVE: 'Escolha um instrutor ativo.', BIKE_INACTIVE: 'Há bicicletas arquivadas na seleção.', INVENTORY_HISTORY_DEPENDENCY: 'O inventário possui reservas históricas e precisa ser preservado.',
  CANNOT_ARCHIVE_SELF: 'Você não pode arquivar seu próprio cadastro.', INVITATION_NOT_AVAILABLE: 'Este cadastro não pode receber um novo convite.',
  RECOVERY_INVALID: 'O link de recuperação não é válido ou expirou. Solicite um novo link.', CONFIRMATION_INVALID: 'O link não é válido ou expirou. Solicite um novo link.',
  PASSWORD_UPDATE_FAILED_RESTART_RECOVERY: 'Não foi possível concluir a troca de senha. Inicie uma nova recuperação antes de tentar novamente.',
  NOT_FOUND: 'Este registro não foi encontrado ou não está disponível para sua conta.',
  VALIDATION_ERROR: 'Confira os campos indicados e tente novamente.', INVALID_INPUT: 'Confira os dados informados. Eles não foram aceitos.', INVALID_POLICY: 'Confira as políticas e seus limites.',
  SIGNUP_FAILED: 'Não foi possível concluir o cadastro. Confira os dados ou tente entrar se já possui conta.',
  CSRF_REJECTED: 'Não foi possível validar esta solicitação. Recarregue a página e tente novamente.',
  PLAN_REQUIRED: 'Para reservar, escolha um plano na aba Planos. Depois que o Studio confirmar o Pix, é só voltar aqui.',
  PLAN_PREVIOUS_DAY: 'No plano mensal, as reservas vão até a véspera da aula. Escolha uma aula a partir de amanhã.',
  PIX_UNCONFIGURED: 'Os pagamentos por Pix ainda não foram configurados pelo Studio.',
  PLAN_UNAVAILABLE: 'Este plano não está disponível no momento. Atualize a página e escolha outro.',
  PAYMENT_NOT_PENDING: 'Este pagamento já foi resolvido. Atualize a lista para ver a situação atual.',
  PAYMENT_IN_USE: 'Não dá para desfazer: uma aula deste pacote já está reservada para uma aula que ainda não aconteceu. Cancele essa reserva antes (o crédito volta) e tente de novo.',
  PAYMENT_NOT_PAID: 'Só dá para desfazer um pagamento que está como “Pago”. Atualize a lista.',
  CLASS_MESSAGE_LIMIT: 'Limite de 5 recados por aula no mesmo dia. Se precisar, avise pelo WhatsApp.',
  MESSAGE_LIMIT: 'Limite de 5 recados por aula no mesmo dia. Se precisar, avise pelo WhatsApp.',
  WAITLIST_NOT_AVAILABLE: 'A lista de espera não está disponível para esta aula. Atualize a página: pode ter aberto vaga.',
  SESSION_NOT_FULL: 'Esta aula tem vaga agora: reserve direto, sem lista de espera. Atualize a página.',
  STUDENT_INACTIVE: 'Este cadastro de aluno está arquivado. Reative-o antes de continuar.',
  DUPLICATE_BIKE: 'A mesma bicicleta foi escolhida mais de uma vez. Confira a seleção.',
  AMBIGUOUS_LOCAL_TIME: 'Este horário não existe ou é ambíguo no fuso da aula. Escolha outro horário.',
  INVALID_TIMEZONE: 'O fuso horário da aula não é válido.',
  INVITATION_CONFLICT: 'Este e-mail já está ligado a outra conta. Confira o cadastro antes de convidar.',
  RESERVATION_NOT_CONFIRMED: 'Esta reserva não está mais confirmada. Atualize a página.',
  CANNOT_ANONYMIZE_SELF: 'Você não pode apagar os dados da sua própria conta por aqui.',
  CANNOT_ANONYMIZE_ADMIN: 'Não é possível apagar os dados de um administrador.',
  INVALID_QUERY: 'Os filtros desta busca não são válidos. Limpe os filtros e tente de novo.',
  BIKE_CAPACITY_CONFLICT: 'A capacidade da aula passa do número de bikes disponíveis para reserva.',
  SESSION_STARTED: 'Esta aula já começou: não dá mais para reservar ou cancelar pelo app. Fale com o Studio.',
  ATTENDANCE_TOO_EARLY: 'A presença só pode ser marcada a partir do horário de início da aula.',
  TERMS_VERSION_MISMATCH: 'As regras foram atualizadas de novo. Recarregue a página e aceite a versão atual.',
  IDEMPOTENCY_CONFLICT: 'Já existe um pedido em andamento para esta aula. Toque em “Verificar situação” antes de tentar outro.',
};
export function errorMessage(error: unknown) { return error instanceof RequestError ? messages[error.code] ?? (error.status >= 500 || error.status === 0 ? 'O serviço está indisponível no momento. Tente novamente em instantes.' : 'Não foi possível concluir a solicitação. Atualize os dados e tente novamente.') : 'Não foi possível concluir a solicitação. Tente novamente.'; }
export function reasonMessage(code: string | null) { return code ? messages[code] ?? 'A reserva não está disponível para esta aula.' : ''; }
