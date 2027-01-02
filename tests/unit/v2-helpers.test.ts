import { describe, expect, test } from 'vitest';
import type { SessionDTO } from '@/contracts';
import { isDomainWrite } from '@/lib/ui/api';
import { safeReturnTo } from '@/lib/ui/navigation';
import { filenameFrom } from '@/lib/ui/download';
import { ACCOUNT_DELETION_TEXT, daysBetween, exportHref, methodLabel, monthLabel, monthRange, needsTermsAcceptance, parseReais, shiftMonth, toReais, waitlistApplies, waitlistText } from '@/lib/ui/extras';
import { durationText, PRIVACY_CONTROLLER, privacySections, PRODUCTION_POLICIES, studioRules } from '@/lib/ui/studio-rules';
import { TERMS_VERSION } from '@/lib/ui/types-v2';

const future = new Date(Date.now() + 86400000).toISOString();
const session = (patch: Partial<SessionDTO> & { waitlist?: { joined: boolean; position: number | null; size: number } } = {}) => ({
  id: '00000000-0000-4000-8000-000000000001', title: 'Spinning', instructor: { id: 'i', name: 'Brenno' },
  startsAt: future, endsAt: future, timezone: 'America/Sao_Paulo', durationMinutes: 45,
  sessionStatus: 'published' as const, capacity: 5, availability: 0, bikeMode: 'none' as const, cancelUntil: null, myReservation: null,
  allowedActions: { reserve: false, reasonCode: 'SESSION_FULL' }, asOf: future, version: 1, waitlist: { joined: false, position: null, size: 0 }, ...patch,
});

describe('regras do Studio a partir das políticas públicas', () => {
  test('durações em português simples', () => {
    expect(durationText(10)).toBe('10 minutos');
    expect(durationText(1)).toBe('1 minuto');
    expect(durationText(60)).toBe('1 hora');
    expect(durationText(120)).toBe('2 horas');
    expect(durationText(200)).toBe('3h20');
    expect(durationText(1440)).toBe('24 horas');
    expect(durationText(2880)).toBe('2 dias');
    expect(durationText(10080)).toBe('7 dias');
  });
  test('valores de produção como fallback', () => {
    expect(PRODUCTION_POLICIES).toEqual({ bookingMinNoticeMinutes: 10, bookingMaxAdvanceMinutes: 10080, cancellationMinNoticeMinutes: 1440, maxActiveReservations: 4, requirePlan: true });
    const text = studioRules().map(rule => rule.text).join('\n');
    expect(text).toContain('Você pode reservar de 10 minutos até 7 dias antes do início da aula.');
    expect(text).toContain('Cancele pelo app até 24 horas antes da aula.');
    expect(text).toContain('até 4 reservas ativas');
    expect(text).toContain('você precisa de um plano ativo');
    // Textos fixos.
    expect(text).toContain('a aula é descontada do seu pacote');
    expect(text).toContain('No mensal ilimitado, as duas primeiras faltas sem cancelar no mês geram aviso. Na terceira falta sem cancelar no mês, as reservas ficam pausadas por 7 dias, mesmo com o plano ativo. Depois da pausa, a contagem recomeça: mais três faltas sem cancelar no mês, mais 7 dias de pausa.');
    expect(text).toContain('Se o Studio cancelar uma aula, avisamos você e a aula volta para o seu pacote.');
    expect(text).toContain('Cada plano vale pelo prazo informado');
  });
  test('regras seguem a configuração recebida, sem inventar limites', () => {
    const rules = studioRules({ bookingMinNoticeMinutes: null, bookingMaxAdvanceMinutes: null, cancellationMinNoticeMinutes: 120, maxActiveReservations: null, requirePlan: false });
    const ids = rules.map(rule => rule.id);
    expect(ids).not.toContain('limite');
    expect(rules.find(rule => rule.id === 'reserva')!.text).toBe('Você pode reservar pelo app enquanto houver vaga na aula.');
    expect(rules.find(rule => rule.id === 'cancelamento')!.text).toContain('até 2 horas antes');
    expect(rules.find(rule => rule.id === 'plano')!.text).not.toContain('precisa');
    expect(studioRules({ ...PRODUCTION_POLICIES, maxActiveReservations: 1 }).find(rule => rule.id === 'limite')!.text).toContain('até 1 reserva ativa ao mesmo tempo');
  });
  test('privacidade: controlador, operadores, retenção e nenhum CPF/CNPJ', () => {
    const all = JSON.stringify(privacySections());
    expect(PRIVACY_CONTROLLER).toBe('Brenno Mancini — Sprint Club Holambra, Holambra-SP');
    for (const word of ['Supabase', 'Vercel', 'Brevo', 'fora do Brasil', 'até 5 anos', 'peça ao Studio uma cópia dos seus dados', 'Pedir exclusão da conta', '(19) 99838-1528']) expect(all).toContain(word);
    expect(all).not.toMatch(/CPF|CNPJ|\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
    expect(TERMS_VERSION).toBe('2026-12-11');
  });
});

describe('helpers das telas novas', () => {
  test('valores em reais', () => {
    expect(parseReais('150')).toBe(15000); expect(parseReais('150,5')).toBe(15050); expect(parseReais('R$ 1.234,56')).toBe(123456);
    expect(parseReais('')).toBeNull(); expect(parseReais('abc')).toBeUndefined(); expect(parseReais('1,234')).toBeUndefined();
    expect(toReais(27990)).toBe('279,90'); expect(toReais(0)).toBe('0,00'); expect(toReais(null)).toBe('');
  });
  test('formas de pagamento', () => {
    expect(methodLabel('cash')).toBe('Dinheiro'); expect(methodLabel('courtesy')).toBe('Cortesia'); expect(methodLabel(undefined)).toBeNull(); expect(methodLabel('boleto')).toBe('Boleto'); expect(methodLabel('cheque')).toBeNull();
  });
  test('meses e exportação', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01'); expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(monthLabel('2026-12')).toBe('Dezembro de 2026');
    expect(monthRange('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' }); expect(monthRange('2028-02').to).toBe('2028-02-29');
    expect(daysBetween('2026-01-01', '2026-12-31')).toBe(364); expect(daysBetween('2026-03-01', '2026-03-01')).toBe(0);
    expect(exportHref('payments', '2026-12-01', '2026-12-31')).toBe('/api/v1/admin/reports/export?kind=payments&from=2026-12-01&to=2026-12-31');
    expect(filenameFrom('attachment; filename="studio-payments-2026-12-01-2026-12-31.csv"', 'x.csv')).toBe('studio-payments-2026-12-01-2026-12-31.csv');
    expect(filenameFrom(null, 'x.csv')).toBe('x.csv');
  });
  test('lista de espera só para aula publicada, futura, lotada e sem reserva minha', () => {
    expect(waitlistApplies(session())).toBe(true);
    expect(waitlistApplies(session({ waitlist: undefined }))).toBe(false);
    expect(waitlistApplies(session({ availability: 1 }))).toBe(false);
    expect(waitlistApplies(session({ sessionStatus: 'cancelled' }))).toBe(false);
    expect(waitlistApplies(session({ startsAt: new Date(Date.now() - 60000).toISOString() }))).toBe(false);
    expect(waitlistApplies(session({ myReservation: { id: 'r', sessionId: 's', studentId: 'st', bikeId: null, bikeLabel: null, status: 'confirmed', createdAt: future, cancelledAt: null, version: 1, attendance: 'unmarked' } }))).toBe(false);
    // Bookings paused: no invitation to a list that will not call them; who is on it can still leave.
    const paused = { allowedActions: { reserve: false, reasonCode: 'ABSENCE_PAUSE' } };
    expect(waitlistApplies(session(paused))).toBe(false); expect(waitlistApplies(session({ ...paused, waitlist: { joined: true, position: 1, size: 1 } }))).toBe(true);
    expect(waitlistText({ joined: true, position: 2, size: 3 })).toBe('Você está na lista de espera (2º de 3).');
    expect(waitlistText({ joined: false, position: null, size: 1 })).toBe('1 pessoa está na lista de espera.');
    expect(waitlistText({ joined: false, position: null, size: 0 })).toBe('Ninguém na lista de espera ainda.');
  });
  test('faixa de regras: só quando o backend envia a versão e ela é antiga', () => {
    expect(needsTermsAcceptance({})).toBe(false);
    expect(needsTermsAcceptance(undefined)).toBe(false);
    expect(needsTermsAcceptance({ termsVersion: null })).toBe(true);
    expect(needsTermsAcceptance({ termsVersion: '2026-01-01' })).toBe(true);
    expect(needsTermsAcceptance({ termsVersion: TERMS_VERSION })).toBe(false);
  });
  test('lista de espera manda o ator esperado; rotas novas aceitas no retorno do login', () => {
    expect(isDomainWrite('sessions/abc/waitlist', 'POST')).toBe(true);
    expect(isDomainWrite('sessions/abc/waitlist/leave', 'POST')).toBe(true);
    expect(isDomainWrite('sessions/abc', 'GET')).toBe(false);
    expect(isDomainWrite('public/info', 'GET')).toBe(false);
    expect(safeReturnTo('/admin/relatorios', 'admin')).toBe('/admin/relatorios');
    expect(safeReturnTo('/admin/alunos/00000000-0000-4000-8000-000000000001', 'admin')).toBe('/admin/alunos/00000000-0000-4000-8000-000000000001');
    expect(safeReturnTo('/admin/alunos/00000000-0000-4000-8000-000000000001', 'student')).toBe('/aluno');
    expect(safeReturnTo('/aluno/alunos/00000000-0000-4000-8000-000000000001')).toBe('/aluno');
  });
  test('pedido de exclusão com texto pronto', () => {
    expect(ACCOUNT_DELETION_TEXT('a@b.c')).toBe('Olá! Quero pedir a exclusão da minha conta e dos meus dados no app do Studio. Meu e-mail de cadastro é a@b.c.');
    expect(ACCOUNT_DELETION_TEXT(null)).not.toContain('e-mail de cadastro');
  });
});
