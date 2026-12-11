import 'server-only';
import { createClient } from '@supabase/supabase-js';
import { env } from './env';

type HealthClient = { rpc: (name: 'studio_health') => PromiseLike<{ data: unknown; error: unknown }> };

function anonymousClient(): HealthClient {
  const config = env();
  // Publishable key only, no cookies and no user session: the RPC is granted to anon.
  return createClient(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store', signal: init?.signal ?? AbortSignal.timeout(10000) }) },
  });
}

const headers = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache' };

// Never exposes the cause of a failure: 200 {ok:true} or 503 {ok:false}.
export async function healthResponse(client: () => HealthClient = anonymousClient): Promise<Response> {
  try {
    const { data, error } = await client().rpc('studio_health');
    if (!error && data && typeof data === 'object' && (data as { ok?: unknown }).ok === true) {
      return Response.json({ ok: true }, { status: 200, headers });
    }
  } catch { /* reported as unavailable below */ }
  return Response.json({ ok: false }, { status: 503, headers });
}
