import { expect, test } from 'vitest';
import { isAllowedAdminEmail, seesFinanceEmail } from '@/lib/server/admins';

test('only the Studio e-mails are administrators in production', () => {
  expect(isAllowedAdminEmail('bentomancini@gmail.com', 'production')).toBe(true);
  expect(isAllowedAdminEmail('Brenno.Mancini@Gmail.com', 'production')).toBe(true);
  expect(isAllowedAdminEmail('brenno.mancini@gmail.com.evil.example', 'production')).toBe(false);
  expect(isAllowedAdminEmail('admin-ui@example.invalid', 'production')).toBe(false);
  expect(isAllowedAdminEmail('admin-ui@example.invalid', 'test')).toBe(true);
  expect(isAllowedAdminEmail(null, 'production')).toBe(false);
});

// The teacher's e-mail is not in this public repository: tests/integration/teacher-admin.test.ts checks the lists.
test('only the two owners see money; a test address never does in production', () => {
  for (const email of ['bentomancini@gmail.com', 'Brenno.Mancini@Gmail.com']) expect(seesFinanceEmail(email, 'production')).toBe(true);
  for (const email of ['professor@example.invalid', 'admin-ui@example.invalid', 'bentomancini@gmail.com.evil.example', '', null, undefined]) expect(seesFinanceEmail(email, 'production')).toBe(false);
  expect(seesFinanceEmail('admin-ui@example.invalid', 'test')).toBe(true); expect(seesFinanceEmail('professor-teste@example.invalid', 'test')).toBe(false);
});
