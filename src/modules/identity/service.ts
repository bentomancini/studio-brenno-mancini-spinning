import 'server-only';
import { createHmac, randomBytes } from 'node:crypto';
import { decodeJwt } from 'jose';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import type { PendingAccountDTO, SessionIdentity } from '@/contracts';
import { ApiError } from '@/lib/server/errors';
import { env } from '@/lib/server/env';
import { rpc } from '@/lib/server/rpc';
import { entersAsAdmin, isAllowedAdminEmail, seesFinanceEmail } from '@/lib/server/admins';
import { authAdminClient, clearAuthCookies, serverClient } from '@/lib/server/supabase';

export async function authenticated(admin = false) {
  const client = await serverClient();
  const { data, error } = await client.auth.getUser(); // Network validation; never authorize getSession() alone.
  if (error || !data.user) throw new ApiError(401, 'UNAUTHENTICATED');
  const identity = await rpc<SessionIdentity>(client, 'studio_session', { p_action: 'check' });
  if (identity.userId !== data.user.id) throw new ApiError(401, 'UNAUTHENTICATED');
  const email = data.user.email?.toLowerCase();
  const isAllowedAdmin = isAllowedAdminEmail(email, env().APP_ENV);
  if (admin && (identity.role !== 'admin' || !isAllowedAdmin)) throw new ApiError(403, 'FORBIDDEN');
  return { client, identity: { ...identity, finance: identity.role === 'admin' && seesFinanceEmail(email, env().APP_ENV) } satisfies SessionIdentity, user: data.user };
}
export async function establish(client: SupabaseClient) {
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) throw new ApiError(401, 'UNAUTHENTICATED');
  try {
    const identity = await rpc<SessionIdentity>(client, 'studio_session', { p_action: 'register' });
    if (identity.userId !== data.user.id) throw new ApiError(401, 'UNAUTHENTICATED');
    return identity;
  }
  catch (error) { await clearAuthCookies('normal'); throw error; }
}
export async function verifiedSession(client: SupabaseClient, invalidCode = 'RECOVERY_INVALID'): Promise<{ user: User; sessionId: string }> {
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) throw new ApiError(401, invalidCode);
  // getSession supplies the already server-validated JWT, not an authorization decision.
  const { data: session } = await client.auth.getSession();
  if (!session.session) throw new ApiError(401, invalidCode);
  const claims = decodeJwt(session.session.access_token);
  if (claims.sub !== data.user.id || typeof claims.session_id !== 'string' || !claims.exp || claims.exp <= Date.now() / 1000) throw new ApiError(401, invalidCode);
  return { user: data.user, sessionId: claims.session_id };
}
export async function grantRecovery(client: SupabaseClient) {
  const { user, sessionId } = await verifiedSession(client);
  await rpc(authAdminClient(), 'studio_auth_bridge', { p_action: 'recovery_grant', p_body: { userId: user.id, sessionId } });
}
export async function resetWithRecovery(password: string) {
  const client = await serverClient('recovery');
  const { user, sessionId } = await verifiedSession(client); const admin = authAdminClient();
  // Consume before the external call. A failed provider update requires a NEW recovery.
  await rpc(admin, 'studio_auth_bridge', { p_action: 'consume_recovery', p_body: { userId: user.id, sessionId } });
  await rpc(admin, 'studio_auth_bridge', { p_action: 'revoke_user', p_body: { userId: user.id } });
  const { error } = await client.auth.updateUser({ password });
  // Cover sessions registered during the external password-update gap as well.
  await rpc(admin, 'studio_auth_bridge', { p_action: 'revoke_user', p_body: { userId: user.id } });
  await client.auth.signOut({ scope: 'global' });
  await clearAuthCookies('recovery'); await clearAuthCookies('normal');
  if (error) throw new ApiError(error.status && error.status < 500 ? 422 : 503, 'PASSWORD_UPDATE_FAILED_RESTART_RECOVERY');
  return { changed: true, signInRequired: true };
}
export async function logout() {
  const client = await serverClient(); const { data, error } = await client.auth.getUser();
  if (!error && data.user) await rpc(client, 'studio_session', { p_action: 'revoke' });
  else if (error?.name !== 'AuthSessionMissingError') throw new ApiError(503, 'SERVICE_UNAVAILABLE');
  // DB revocation precedes provider signOut. Previously issued JWTs cannot re-register.
  await client.auth.signOut({ scope: 'local' });
  await clearAuthCookies('normal'); await clearAuthCookies('recovery');
  return { revoked: true };
}
// Vercel writes this header itself, so a visitor cannot send another address in it.
function clientIp(request: Request) {
  const header = process.env.TRUSTED_CLIENT_IP_HEADER || (process.env.VERCEL ? 'x-vercel-forwarded-for' : '');
  return (header && request.headers.get(header)?.trim().slice(0, 128)) || null;
}
// Per minute. One address may be a whole class on the Wi-Fi of the Studio. Without the address everybody
// counts as one, and the day the Studio sends the link to the group must fit. What stops somebody from
// guessing a password is the limit per e-mail.
const IP_LIMIT = 60, SHARED_LIMIT = 300, EMAIL_LIMIT = 6;
export async function authRateLimit(request: Request, action: string, email?: string) {
  env(); const secret = process.env.RATE_LIMIT_SECRET;
  if (!secret || secret.length < 32) throw new ApiError(503, 'RATE_LIMIT_NOT_CONFIGURED');
  const ip = clientIp(request);
  const admin = authAdminClient();
  // Per-IP and per-address buckets are separate, preventing address rotation bypass.
  for (const [kind, identifier, limit] of [['ip', ip ?? 'unknown', ip ? IP_LIMIT : SHARED_LIMIT], ...(email ? [['email', email.toLowerCase(), EMAIL_LIMIT]] : [])] as [string, string, number][]) {
    const bucket = createHmac('sha256', secret).update(`${action}:${kind}:${identifier}`).digest('hex');
    const result = await rpc<{ allowed: boolean }>(admin, 'studio_auth_bridge', { p_action: 'rate_limit', p_body: { bucket, limit, seconds: 60 } });
    if (!result.allowed) throw new ApiError(429, 'RATE_LIMITED');
  }
}
// Signed up on the site and never opened the link. An invited student is not here: that account has no password
// yet, so confirming it would not let anybody in (the invitation has its own buttons).
const isPending = (user: User) => !!user.email && !user.email_confirmed_at && !user.invited_at;
const ACCOUNTS_PAGE = 200;
export async function pendingAccounts(): Promise<PendingAccountDTO[]> {
  const admin = authAdminClient(); const pending: PendingAccountDTO[] = [];
  for (let page = 1; page <= 100; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: ACCOUNTS_PAGE });
    if (error) throw new ApiError(503, 'ACCOUNTS_UNAVAILABLE');
    for (const user of data.users) if (isPending(user)) {
      const name: unknown = user.user_metadata?.full_name;
      pending.push({ id: user.id, email: user.email!, fullName: typeof name === 'string' && name.trim() ? name.trim().slice(0, 120) : null, createdAt: user.created_at, admin: entersAsAdmin(user.email!) });
    }
    if (data.users.length < ACCOUNTS_PAGE) break;
  }
  return pending.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
/** An owner says the e-mail belongs to that person. Sends nothing; the password is the one chosen at sign-up. */
export async function confirmPendingAccount(userId: string, actorId: string) {
  const admin = authAdminClient(); const { data, error } = await admin.auth.admin.getUserById(userId);
  if (error && error.status !== 404) throw new ApiError(503, 'ACCOUNTS_UNAVAILABLE');
  if (error || !data.user) throw new ApiError(404, 'NOT_FOUND');
  if (data.user.email_confirmed_at) return { confirmed: true }; // By the link, or by the other owner, meanwhile.
  if (!isPending(data.user)) throw new ApiError(409, 'ACCOUNT_NOT_PENDING');
  const updated = await admin.auth.admin.updateUserById(userId, { email_confirm: true });
  if (updated.error) throw new ApiError(503, 'ACCOUNTS_UNAVAILABLE');
  console.warn(JSON.stringify({ code: 'ACCOUNT_CONFIRMED_BY_OWNER', actorId, userId })); // Who did it; no e-mail nor name.
  return { confirmed: true };
}
// LGPD anonymization, after the database step: the Auth identity loses its
// e-mail and name, gets an unknown password and is banned. No e-mail is sent.
export async function anonymizeAuthIdentity(userId: string) {
  const { error } = await authAdminClient().auth.admin.updateUserById(userId, {
    email: `removido-${userId}@example.invalid`, email_confirm: true,
    password: randomBytes(32).toString('base64url'), ban_duration: '876000h',
    user_metadata: { full_name: null, terms_version: null },
  });
  if (error) throw new ApiError(503, 'ANONYMIZE_AUTH_FAILED');
}
