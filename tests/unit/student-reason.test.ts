import { expect, test } from 'vitest';
import { reasonMessage, studentReason } from '@/lib/ui/api';

test('plano que acaba antes da aula: o aluno lê isso, e não "escolha um plano"', () => {
  const none = { credits: 0, validUntil: null };
  for (const membership of [undefined, none]) expect(studentReason('PLAN_REQUIRED', membership)).toBe(reasonMessage('PLAN_REQUIRED'));
  expect(studentReason('PLAN_REQUIRED', { credits: 4, validUntil: null })).toMatch(/ainda tem 4 aulas, mas elas vencem antes/);
  expect(studentReason('PLAN_REQUIRED', { credits: 1, validUntil: null })).toMatch(/ainda tem 1 aula, mas ela vence antes/);
  expect(studentReason('PLAN_REQUIRED', { credits: 0, validUntil: '2027-01-10T02:59:59Z' })).toMatch(/^Seu plano termina antes/);
  expect(studentReason('BOOKING_WINDOW', { credits: 4, validUntil: null })).toBe(reasonMessage('BOOKING_WINDOW'));
  expect(studentReason(null, none)).toBe('');
});
