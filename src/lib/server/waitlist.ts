import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import * as C from '@/contracts';
import { ApiError, databaseError } from './errors';
import { body, expectedActor } from './http';
import { dispatchSoon } from './notifications';

// Waitlist and class-message routes (migration 202612110002). The router calls
// waitlistRoutes() once; anything that is not ours comes back as NOT_HANDLED.
export const NOT_HANDLED: unique symbol = Symbol('not-handled');
export type ExtraContext = { client: SupabaseClient; userId: string; dispatch?: () => Promise<unknown> };

// Codes raised by studio_waitlist/studio_class_message that the client may see.
const safeCodes = new Set(['SESSION_NOT_FULL', 'SESSION_NOT_BOOKABLE', 'ALREADY_RESERVED', 'STUDENT_INACTIVE', 'MESSAGE_LIMIT',
  'IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_KEY_REQUIRED', 'NOT_FOUND', 'FORBIDDEN', 'UNAUTHENTICATED', 'ACCOUNT_DISABLED',
  'EXPECTED_ACTOR_REQUIRED', 'ACTOR_CHANGED', 'INVALID_INPUT']);
async function call<T>(client: SupabaseClient, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await client.rpc(name, args);
  if (!error) return data as T;
  if (/^PT(401|403|404|409|422)$/.test(error.code ?? '') && safeCodes.has(error.message ?? '')) throw new ApiError(Number(error.code.slice(2)), error.message);
  throw databaseError(error);
}
async function emptyBody(request: Request) { return request.body ? body(request, C.empty) : {}; }

export async function waitlistRoutes(request: Request, path: string[], ctx: ExtraContext): Promise<unknown> {
  const method = request.method;
  const send = ctx.dispatch ?? (() => dispatchSoon());
  if (path[0] === 'sessions' && path[2] === 'waitlist' && method === 'POST' && (path.length === 3 || (path.length === 4 && path[3] === 'leave'))) {
    // Intent owner first, before parsing the body.
    const actor = expectedActor(request, ctx.userId);
    const session = C.uuid.parse(path[1]); await emptyBody(request);
    const action = path.length === 3 ? 'join' : 'leave';
    return call<C.WaitlistJoinDTO | C.WaitlistLeaveDTO>(ctx.client, 'studio_waitlist', { p_action: action, p_session: session, p_expected_actor: actor });
  }
  if (path[0] === 'admin' && path[1] === 'sessions' && path.length === 4) {
    if (path[3] === 'waitlist' && method === 'GET') {
      return call<C.AdminWaitlistDTO>(ctx.client, 'studio_waitlist', { p_action: 'admin.list', p_session: C.uuid.parse(path[2]), p_expected_actor: null });
    }
    if (path[3] === 'message' && method === 'POST') {
      const actor = expectedActor(request, ctx.userId);
      const session = C.uuid.parse(path[2]);
      const key = C.operationKey.parse(request.headers.get('idempotency-key') ?? '');
      const input = await body(request, C.classMessageInput);
      const result = await call<C.ClassMessageDTO>(ctx.client, 'studio_class_message', { p_session: session, p_body: input, p_key: key, p_expected_actor: actor });
      // Queued in the same transaction: send now (best effort, like a cancelled class).
      if (result.queued > 0) await send();
      return result;
    }
  }
  return NOT_HANDLED;
}

/**
 * After a reservation is cancelled (student or admin) a spot may have opened
 * for the waitlist: send those notices now instead of at the next 5-minute run.
 * Best effort; never changes the booking result.
 */
export async function afterReservationCancel<T extends { outcome?: string; replayed?: boolean }>(result: T, dispatch: () => Promise<unknown> = () => dispatchSoon()): Promise<T> {
  if (result.outcome === 'applied' && !result.replayed) await dispatch();
  return result;
}
