import 'server-only';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { SessionIdentity, TermsDTO } from '@/contracts';
import { env } from './env';
import { cookieName } from './supabase';
import { rpc } from './rpc';
import { termsOf } from './privacy';
import { ApiError } from './errors';
import { isAllowedAdminEmail } from './admins';
import { loginHref } from '@/lib/ui/navigation';

// Proxy refreshes HttpOnly cookies. RSC is deliberately read-only; no cookie writes
// are swallowed in the existing BFF's cookie adapter.
async function pageClient() {
  const config = env(); const jar = await cookies();
  return createServerClient(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY, {
    cookieOptions: { name: cookieName('normal'), httpOnly: true, secure: config.APP_ENV === 'production', sameSite: 'lax', path: '/' },
    cookies: { getAll: () => jar.getAll(), setAll: () => {} },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store', signal: init?.signal ?? AbortSignal.timeout(15000) }) },
  });
}

// Accepted terms of the signed-in person, so the notice is part of the first paint instead of
// pushing the screen down later. Never blocks the page: null (no notice) when it cannot be read.
export async function pageTerms(): Promise<TermsDTO | null> {
  try { return await termsOf(await pageClient()); } catch { return null; }
}

export async function pageIdentity(admin: boolean, path: string): Promise<SessionIdentity> {
  const config = env(); const client = await pageClient();
  // Both calls carry the same session cookie, so they run in parallel to save a
  // round trip per navigation. The session check is only trusted after getUser
  // has validated the user, and its result must still match that user below.
  const session = rpc<SessionIdentity>(client, 'studio_session', { p_action: 'check' }).then(value => ({ value }), (failure: unknown) => ({ failure }));
  const { data, error } = await client.auth.getUser();
  if (error?.status && error.status >= 500 || error && !data.user && error.name !== 'AuthSessionMissingError' && !error.status) throw new ApiError(503, 'SERVICE_UNAVAILABLE');
  if (!data.user || error) redirect(loginHref(path));
  const checked = await session;
  if ('failure' in checked) { if (checked.failure instanceof ApiError && checked.failure.status === 401) redirect(loginHref(path)); throw checked.failure; }
  const identity = checked.value;
  if (identity.userId !== data.user.id) redirect(loginHref(path));
  const isAllowedAdmin = isAllowedAdminEmail(data.user.email, config.APP_ENV);
  if (admin && (identity.role !== 'admin' || !isAllowedAdmin)) throw new ApiError(403, 'FORBIDDEN');
  return identity;
}
