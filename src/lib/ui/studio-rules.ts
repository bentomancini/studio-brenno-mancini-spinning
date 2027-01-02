// Texto das Regras do Studio e da Política de Privacidade, em português simples.
// Os números das regras vêm de GET /api/v1/public/info (policies); se a consulta
// falhar, valem os valores de produção abaixo (os mesmos configurados no Studio).
import type { PublicInfoDTO } from './types-v2';
import { TERMS_VERSION } from './types-v2';
import { studioInfo } from './studio-info';

export { TERMS_VERSION };
export type PublicPolicies = PublicInfoDTO['policies'];

// Valores em produção em 31/12/2026: reserva de 10 min a 7 dias antes,
// cancelamento até 1440 min (24 horas) antes, até 4 reservas ativas, plano obrigatório.
export const PRODUCTION_POLICIES: PublicPolicies = {
  bookingMinNoticeMinutes: 10, bookingMaxAdvanceMinutes: 7 * 24 * 60,
  cancellationMinNoticeMinutes: 24 * 60, maxActiveReservations: 4, requirePlan: true,
};

// 10 → "10 minutos"; 60 → "1 hora"; 200 → "3h20"; 1440 → "24 horas"; 10080 → "7 dias".
// 24 horas, e não "1 dia": "1 dia antes" parece valer até o fim da véspera.
export function durationText(minutes: number): string {
  if (minutes <= 0) return '0 minuto';
  if (minutes % 1440 === 0 && minutes > 1440) return `${minutes / 1440} dias`;
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}`;
  const hours = Math.floor(minutes / 60); const rest = minutes % 60;
  if (rest === 0) return `${hours} ${hours === 1 ? 'hora' : 'horas'}`;
  return `${hours}h${String(rest).padStart(2, '0')}`;
}

export type Rule = { id: string; title: string; text: string };

// Regras geradas das políticas + textos fixos combinados com o Studio.
export function studioRules(policies: PublicPolicies = PRODUCTION_POLICIES): Rule[] {
  const { bookingMinNoticeMinutes: min, bookingMaxAdvanceMinutes: max, cancellationMinNoticeMinutes: cancel, maxActiveReservations: limit } = policies;
  const booking = min != null && max != null ? `Você pode reservar de ${durationText(min)} até ${durationText(max)} antes do início da aula.`
    : max != null ? `As reservas abrem ${durationText(max)} antes do início da aula.`
    : min != null ? `Você pode reservar até ${durationText(min)} antes do início da aula.`
    : 'Você pode reservar pelo app enquanto houver vaga na aula.';
  const rules: Rule[] = [
    { id: 'reserva', title: 'Quando reservar', text: booking },
    { id: 'cancelamento', title: 'Cancelamento', text: cancel != null && cancel > 0
      ? `Cancele pelo app até ${durationText(cancel)} antes da aula. Cancelando no prazo, a aula volta para o seu pacote e a vaga fica livre para outra pessoa.`
      : 'Cancele pelo app antes de a aula começar. Cancelando, a aula volta para o seu pacote e a vaga fica livre para outra pessoa.' },
  ];
  if (limit != null) rules.push({ id: 'limite', title: 'Reservas ao mesmo tempo', text: `Você pode ter até ${limit} ${limit === 1 ? 'reserva ativa' : 'reservas ativas'} ao mesmo tempo. Depois que uma aula passa, você pode reservar outra.` });
  rules.push({ id: 'plano', title: 'Plano', text: policies.requirePlan
    ? 'Para reservar, você precisa de um plano ativo: uma aula avulsa, um pacote de aulas ou o mensal. O plano é liberado depois que o pagamento é confirmado.'
    : 'Você escolhe uma aula avulsa, um pacote de aulas ou o mensal na aba Planos. O plano é liberado depois que o pagamento é confirmado.' });
  rules.push(
    { id: 'falta', title: 'Falta sem cancelar', text: 'Se você reservou e não veio sem cancelar no prazo, a aula é descontada do seu pacote.' },
    { id: 'falta-mensal', title: 'Falta no mensal ilimitado', text: 'No mensal ilimitado, as duas primeiras faltas sem cancelar no mês geram aviso. Na terceira falta sem cancelar no mês, as reservas ficam pausadas por 7 dias, mesmo com o plano ativo. Depois da pausa, a contagem recomeça: mais três faltas sem cancelar no mês, mais 7 dias de pausa.' },
    { id: 'studio-cancelou', title: 'Aula cancelada pelo Studio', text: 'Se o Studio cancelar uma aula, avisamos você e a aula volta para o seu pacote.' },
    { id: 'validade', title: 'Validade', text: 'Cada plano vale pelo prazo informado na hora da compra (por exemplo, o pacote tem validade em dias e o mensal vale por 1 mês). Aulas não usadas dentro da validade não ficam para depois.' },
    { id: 'dividir', title: 'Dividir com a família', text: 'Quem tem o pacote de 20 aulas pode enviar aulas para outras pessoas, na aba Planos. Cada pessoa precisa ter a própria conta e usa as aulas até o vencimento do pacote.' },
    { id: 'lista-de-espera', title: 'Aula lotada', text: 'Se a aula estiver lotada, entre na lista de espera. Avisamos por e-mail e no celular se abrir vaga; a vaga é de quem reservar primeiro.' },
  );
  return rules;
}

// Política de Privacidade (texto-base LGPD). Não inclui CPF/CNPJ.
export const PRIVACY_CONTROLLER = 'Brenno Mancini — Sprint Club Holambra, Holambra-SP';
export type PrivacySection = { id: string; title: string; paragraphs: string[]; items?: string[] };
export function privacySections(): PrivacySection[] {
  const contact = [studioInfo.whatsappDisplay && `WhatsApp ${studioInfo.whatsappDisplay}`, studioInfo.instagrams.length > 0 && `Instagram ${studioInfo.instagrams.map(handle => `@${handle}`).join(' ou ')}`].filter(Boolean).join(' ou ');
  return [
    { id: 'quem', title: 'Quem cuida dos seus dados', paragraphs: [`O controlador dos dados é ${PRIVACY_CONTROLLER}. É quem decide como os dados do app de reservas são usados.`, `Para falar sobre seus dados, use o ${contact || 'contato do Studio'}.`] },
    { id: 'dados', title: 'Quais dados coletamos', paragraphs: ['Coletamos só o necessário para você usar o Studio:'], items: [
      'Nome, e-mail e senha de acesso (a senha fica guardada de forma protegida; o Studio não a vê).',
      'Telefone, se você informar no perfil.',
      'Reservas, cancelamentos, presenças e faltas nas aulas.',
      'Planos contratados e pagamentos (valor, forma, data e código do Pix). No boleto e no cartão, os dados de pagamento são informados por você direto na página da empresa de pagamento (Asaas ou Mercado Pago); o Studio recebe só a confirmação.',
      'Preferências de aviso: lembrete por e-mail e, se você ativar, a inscrição para avisos no celular.',
      'Registros técnicos de acesso (data, hora e aparelho) para segurança.',
    ] },
    { id: 'finalidades', title: 'Para que usamos', paragraphs: ['Usamos seus dados para:'], items: [
      'Criar sua conta e deixar você entrar no app.',
      'Reservar aulas, controlar vagas, bikes, presenças e o saldo do seu plano.',
      'Registrar e confirmar pagamentos.',
      'Enviar avisos sobre suas aulas: cancelamentos, lembretes, pagamento confirmado, plano vencendo, vaga na lista de espera, aulas recebidas de outra pessoa e recados do Studio.',
      'Manter o app seguro e cumprir obrigações legais.',
    ] },
    { id: 'bases', title: 'Bases legais (LGPD)', paragraphs: ['Tratamos seus dados com base na Lei Geral de Proteção de Dados (Lei 13.709/2018):'], items: [
      'Execução de contrato: para prestar as aulas e o app que você contratou.',
      'Cumprimento de obrigação legal: para guardar registros financeiros.',
      'Legítimo interesse: para a segurança do app e avisos sobre suas aulas.',
      'Consentimento: para os avisos no celular (você pode desligar quando quiser no Perfil).',
    ] },
    { id: 'operadores', title: 'Com quem compartilhamos', paragraphs: ['Não vendemos seus dados. Usamos empresas que prestam serviço para o app funcionar (operadores):'], items: [
      'Supabase — banco de dados e login.',
      'Vercel — hospedagem do site e do app.',
      'Brevo — envio de e-mails.',
      'Asaas — pagamentos por Pix, boleto e cartão (instituição de pagamento autorizada pelo Banco Central).',
      'Mercado Pago — boleto e cartão, quando essas formas estiverem disponíveis no app (instituição de pagamento autorizada pelo Banco Central).',
    ].concat(['Outro aluno, só se vocês dividirem um pacote de aulas: um vê do outro o primeiro nome, a inicial do sobrenome e quantas das aulas enviadas já foram usadas.', 'Esses serviços podem armazenar dados fora do Brasil, com proteção contratual.']) },
    { id: 'retencao', title: 'Por quanto tempo guardamos', paragraphs: ['Guardamos seus dados enquanto você for aluno do Studio. Registros financeiros (pagamentos) podem ser guardados por até 5 anos, por obrigação legal. Depois disso, os dados são apagados ou anonimizados.'] },
    { id: 'direitos', title: 'Seus direitos', paragraphs: ['Você pode pedir a qualquer momento:'], items: [
      'Confirmação e acesso aos seus dados — peça ao Studio uma cópia dos seus dados.',
      'Correção de dados — no Perfil, toque em “Editar perfil”.',
      'Exclusão ou anonimização da conta — no Perfil, toque em “Pedir exclusão da conta”.',
      'Informações sobre com quem compartilhamos e revogação do consentimento.',
    ] },
    { id: 'como-pedir', title: 'Como pedir', paragraphs: [`Fale com o Studio pelo ${contact || 'contato do Studio'}. Respondemos o mais rápido possível. Registros financeiros que a lei manda guardar continuam guardados mesmo após a exclusão da conta, sem o seu nome.`] },
  ];
}
