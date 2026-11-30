import { expect, test } from 'vitest';
import { resetPassword, signup } from '@/contracts';

// The app minimum must match Supabase Auth, which does not accept less than 6.
test('new passwords accept 6 to 128 characters', () => {
  const base = { email: 'aluno@example.invalid', fullName: 'Aluno' };
  expect(signup.safeParse({ ...base, password: '123456' }).success).toBe(true);
  expect(signup.safeParse({ ...base, password: '12345' }).success).toBe(false);
  expect(resetPassword.safeParse({ password: 'abcdef' }).success).toBe(true);
  expect(resetPassword.safeParse({ password: 'abcde' }).success).toBe(false);
  expect(resetPassword.safeParse({ password: 'x'.repeat(128) }).success).toBe(true);
  expect(resetPassword.safeParse({ password: 'x'.repeat(129) }).success).toBe(false);
});
