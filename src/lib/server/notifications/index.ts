import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import { authAdminClient } from '../supabase';
import { closeStaleLinks } from '../asaas';
import { syncMercadoPago } from '../mercadopago-webhook';
import { runDispatch, type DispatchCounts, type DispatchRpc } from './dispatcher';

export { runDispatch } from './dispatcher';

function serviceRpc(): DispatchRpc {
  const client = authAdminClient();
  return (name, args) => client.rpc(name, args);
}

/** Bearer check for the scheduler: NOTIFY_CRON_SECRET (pg_cron/pg_net) or CRON_SECRET (Vercel Cron). */
export function cronAuthorized(request: Request): 'ok' | 'unauthorized' | 'unconfigured' {
  const secrets = [process.env.NOTIFY_CRON_SECRET, process.env.CRON_SECRET].filter((s): s is string => typeof s === 'string' && s.length >= 32);
  if (!secrets.length) return 'unconfigured';
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const given = digest(token);
  // Compare fixed-length digests in constant time; evaluate every secret.
  let match = false;
  for (const secret of secrets) match = timingSafeEqual(given, digest(secret)) || match;
  return match && token.length > 0 ? 'ok' : 'unauthorized';
}

const noStore = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache' };
export async function cronResponse(request: Request, rpc: () => DispatchRpc = serviceRpc): Promise<Response> {
  const auth = cronAuthorized(request);
  if (auth !== 'ok') return Response.json({ ok: false }, { status: auth === 'unconfigured' ? 503 : 401, headers: noStore });
  try {
    const counts = await runDispatch({ rpc: rpc(), budgetMs: 20000, maxItems: 50 });
    // Same 5-minute tick: close the payment links of orders that are no longer pending, and free the plan of
    // whoever paid on Mercado Pago without its notice arriving (both no-op without the provider).
    await closeStaleLinks();
    await syncMercadoPago({ afterPaid: () => dispatchSoon(3000) });
    return Response.json({ ok: true, ...counts }, { status: 200, headers: noStore });
  } catch {
    console.error(JSON.stringify({ code: 'NOTIFICATIONS_DISPATCH_FAILED' }));
    return Response.json({ ok: false }, { status: 503, headers: noStore });
  }
}

/**
 * Best effort right after an admin cancels a class, so the notice leaves now
 * instead of at the next 5-minute run. Never throws and never delays the
 * response by more than timeoutMs; unfinished items stay leased for 2 minutes
 * and are retried by the scheduler.
 */
export async function dispatchSoon(timeoutMs = 5000, rpc: () => DispatchRpc = serviceRpc): Promise<DispatchCounts | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A single batch of up to 50 (a whole class) fits the short budget.
    const run = runDispatch({ rpc: rpc(), budgetMs: timeoutMs, maxItems: 50, batch: 50 }).catch(() => null);
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
    return await Promise.race([run, timeout]);
  } catch {
    return null;
  } finally { if (timer) clearTimeout(timer); }
}
