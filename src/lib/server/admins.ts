import 'server-only';
import { createHash } from 'node:crypto';

// Studio administrators, by verified Auth e-mail. Keep in sync with
// app_private.is_admin(), app_private.sees_finance() and app_private.on_auth_user_created()
// in the latest migration that redefines them (202612290002_teacher_admin.sql).
export const ADMIN_EMAILS: readonly string[] = ['bentomancini@gmail.com', 'brenno.mancini@gmail.com'];
// Teachers: administrators who never see payments, prices or revenue. Only the sha256 of the
// lower-case e-mail, because this repository is public. Same list as app_private.staff_admins.
const STAFF_EMAIL_HASHES: readonly string[] = ['ca7efe9b19a3dbcc59a6fbbc0d1caac811a65ae867c1d67fb048248820c3db03'];
const isTestEmail = (email: string, appEnv: string) => appEnv === 'test' && email.endsWith('@example.invalid');
const isStaffEmail = (email: string) => STAFF_EMAIL_HASHES.includes(createHash('sha256').update(email).digest('hex'));

/** Whoever confirms this e-mail gets the panel (the test addresses stay out). */
export function entersAsAdmin(email: string) { const normalized = email.toLowerCase(); return ADMIN_EMAILS.includes(normalized) || isStaffEmail(normalized); }

/** Payments, plans, prices and revenue: only the owners. PostgreSQL checks the same (finance_actor). */
export function seesFinanceEmail(email: string | null | undefined, appEnv: string) {
  const normalized = email?.toLowerCase();
  if (!normalized) return false;
  return ADMIN_EMAILS.includes(normalized) || (isTestEmail(normalized, appEnv) && !normalized.startsWith('professor'));
}

export function isAllowedAdminEmail(email: string | null | undefined, appEnv: string) {
  const normalized = email?.toLowerCase();
  if (!normalized) return false;
  return ADMIN_EMAILS.includes(normalized) || isStaffEmail(normalized) || isTestEmail(normalized, appEnv);
}
