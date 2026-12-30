import 'server-only';
import * as C from '@/contracts';
import { authRateLimit } from '@/modules/identity/service';
import { extraRpc, NOT_HANDLED, type RouteContext } from './billing-extra';
import { body } from './http';
import { dispatchSoon } from './notifications';

// POST /me/credits/share and POST /me/credits/:giftId/take-back (202612290003).
export async function sharedClassesRoute({ request, path, method, client, boundActor }: RouteContext): Promise<unknown> {
  if (path[0] !== 'me' || path[1] !== 'credits' || method !== 'POST') return NOT_HANDLED;
  const credits = (action: string, input: unknown, key: string | null = null) =>
    extraRpc<C.ClassesMovedDTO>(client, 'studio_credits', { p_action: action, p_body: input, p_key: key, p_expected_actor: boundActor });
  if (path.length === 3 && path[2] === 'share') {
    const key = C.operationKey.parse(request.headers.get('idempotency-key') ?? '');
    const input = await body(request, C.creditsShare);
    // The answer tells whether an e-mail has an account, so nobody can try a list of them.
    await authRateLimit(request, 'share', boundActor!);
    const moved = await credits('share', input, key);
    if (moved.notified) await dispatchSoon(3000); // The e-mail leaves now, not at the next 5-minute run.
    return moved;
  }
  if (path.length === 4 && path[3] === 'take-back') {
    const giftId = C.uuid.parse(path[2]);
    if (request.body) await body(request, C.empty);
    return credits('take_back', { giftId });
  }
  return NOT_HANDLED;
}