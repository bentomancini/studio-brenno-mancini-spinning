import { expect, test } from 'vitest';
import { bookingWindowReason, reasonMessage, studentReason } from '@/lib/ui/api';

test('plano que acaba antes da aula: o aluno lê isso, e não "escolha um plano"', () => {
  const none = { credits: 0, validUntil: null };
  for (const membership of [undefined, none]) expect(studentReason('PLAN_REQUIRED', membership)).toBe(reasonMessage('PLAN_REQUIRED'));
  expect(studentReason('PLAN_REQUIRED', { credits: 4, validUntil: null })).toMatch(/ainda tem 4 aulas, mas elas vencem antes/);
  expect(studentReason('PLAN_REQUIRED', { credits: 1, validUntil: null })).toMatch(/ainda tem 1 aula, mas ela vence antes/);
  expect(studentReason('PLAN_REQUIRED', { credits: 0, validUntil: '2027-01-10T02:59:59Z' })).toMatch(/^Seu plano termina antes/);
  expect(studentReason('BOOKING_WINDOW', { credits: 4, validUntil: null })).toBe(reasonMessage('BOOKING_WINDOW'));
  expect(studentReason(null, none)).toBe('');
});

test('fora da janela de reserva: diz quando abre, ou que já fechou', () => {
  const zone = 'America/Sao_Paulo'; const now = Date.parse('2026-12-31T12:00:00Z'); const week = 7 * 24 * 60;
  expect(bookingWindowReason('2027-01-08T10:15:00Z', zone, week, now)).toBe('As reservas abrem Sex 01/01, 07:15.');
  expect(bookingWindowReason('2026-12-31T12:05:00Z', zone, week, now)).toBe('As reservas para esta aula já fecharam.');
  // Sem a configuração (sem resposta, ou sem limite): nunca inventa uma data.
  for (const none of [undefined, null]) {
    expect(bookingWindowReason('2027-01-08T10:15:00Z', zone, none, now)).toBe('As reservas para esta aula ainda não abriram.');
    expect(bookingWindowReason('2026-12-31T12:05:00Z', zone, none, now)).toBe('As reservas para esta aula já fecharam.');
  }
  // Abriu com a tela já aberta: não diz que fechou.
  expect(bookingWindowReason('2027-01-07T11:59:00Z', zone, week, now)).toBe('As reservas para esta aula ainda não abriram.');
});
