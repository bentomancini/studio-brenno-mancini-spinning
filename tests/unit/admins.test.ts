import { expect, test } from 'vitest';
import { isAllowedAdminEmail } from '@/lib/server/admins';

test('only the Studio e-mails are administrators in production', () => {
  expect(isAllowedAdminEmail('bentomancini@gmail.com', 'production')).toBe(true);
  expect(isAllowedAdminEmail('Brenno.Mancini@Gmail.com', 'production')).toBe(true);
  expect(isAllowedAdminEmail('brenno.mancini@gmail.com.evil.example', 'production')).toBe(false);
  expect(isAllowedAdminEmail('admin-ui@example.invalid', 'production')).toBe(false);
  expect(isAllowedAdminEmail('admin-ui@example.invalid', 'test')).toBe(true);
  expect(isAllowedAdminEmail(null, 'production')).toBe(false);
});
