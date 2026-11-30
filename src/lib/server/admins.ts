import 'server-only';

// Studio administrators, by verified Auth e-mail. Keep in sync with
// app_private.is_admin() and app_private.on_auth_user_created() in the
// latest migration that redefines them (202611300002_add_admin_brenno.sql).
export const ADMIN_EMAILS: readonly string[] = ['bentomancini@gmail.com', 'brenno.mancini@gmail.com'];

export function isAllowedAdminEmail(email: string | null | undefined, appEnv: string) {
  const normalized = email?.toLowerCase();
  if (!normalized) return false;
  return ADMIN_EMAILS.includes(normalized) || (appEnv === 'test' && normalized.endsWith('@example.invalid'));
}
