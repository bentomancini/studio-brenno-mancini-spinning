import { expect, test } from 'vitest';
import { behalfMessage, errorMessage, RequestError } from '@/lib/ui/api';

test('who books in the name of a student reads about the student, never "você"', () => {
  for (const code of ['PLAN_REQUIRED', 'ABSENCE_PAUSE', 'ALREADY_RESERVED', 'RESERVATION_LIMIT']) { const error = new RequestError(code, 409); expect(behalfMessage(error), code).toMatch(/este aluno/i); expect(behalfMessage(error), code).not.toBe(errorMessage(error)); expect(errorMessage(error), code).not.toMatch(/este aluno/i); }
  const full = new RequestError('SESSION_FULL', 409); expect(behalfMessage(full)).toBe(errorMessage(full)); expect(behalfMessage(new Error('x'))).toBe(errorMessage(new Error('x')));
});
