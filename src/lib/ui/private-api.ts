import type { SessionIdentity } from '@/contracts';
import { api, RequestError, type ApiOptions } from './api';
import { invalidateIntentScopes } from './intent-store';

// 'rechecking': this page already confirmed the account and is confirming it again, because the person
// went to another window and came back. Nothing changes on the screen and the buttons keep working:
// what they send waits for the answer (see request).
export type ActorStatus = 'checking' | 'verified' | 'rechecking' | 'unverified' | 'changed';
export const actorUsable = (status: ActorStatus) => status === 'verified' || status === 'rechecking';
type PrivateOptions = Omit<ApiOptions, 'expectedActor'>;

// One immutable actor per server-rendered context, never a mutable global actor.
// This is a UX gate, not authorization: the BFF/SQL must compare the header in
// the mutation transaction, including the window after a successful GET check.
export function createPrivateApi(identity: SessionIdentity, transport: typeof api = api) {
  const actor = identity.userId; const role = identity.role;
  let status: ActorStatus = 'checking'; let revision = 0; let disposed = false; let pending: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: ActorStatus) => { status = next; for (const listener of listeners) listener(); };
  const changed = () => {
    if (disposed) return;
    revision++; invalidateIntentScopes(actor); publish('changed');
  };
  const assertVerified = () => { if (disposed || status !== 'verified') throw new RequestError(status === 'changed' ? 'ACTOR_CHANGED' : 'ACTOR_UNVERIFIED', 409); };
  const pause = () => { if (!disposed && status !== 'changed') { revision++; pending = null; publish('unverified'); } };
  // The window lost the focus: what was confirmed has to be confirmed again before the next request.
  const suspend = () => { if (!disposed && actorUsable(status)) { revision++; pending = null; publish('rechecking'); } };
  function verify(): Promise<void> {
    if (disposed || status === 'changed') return Promise.resolve();
    const attempt = ++revision; publish(actorUsable(status) ? 'rechecking' : 'checking');
    const current = confirm(attempt).finally(() => { if (pending === current) pending = null; });
    pending = current; return current;
  }
  async function confirm(attempt: number) {
    try {
      const actual = await transport<SessionIdentity>('session');
      if (disposed || attempt !== revision) return;
      if (actual.userId !== actor || actual.role !== role) changed(); else publish('verified');
    } catch { if (!disposed && attempt === revision) publish('unverified'); }
  }
  async function request<T>(path: string, options: PrivateOptions = {}): Promise<T> {
    // Never sent before the answer: if the account changed, or could not be confirmed, nothing leaves the page.
    while (!disposed && status === 'rechecking') await (pending ?? verify());
    assertVerified();
    try { return await transport<T>(path, { ...options, expectedActor: actor }); }
    catch (error) { if (error instanceof RequestError && error.code === 'ACTOR_CHANGED') changed(); throw error; }
  }
  return Object.freeze({ actor, /** Sees payments, plans and revenue (the server checks it again). */ finance: identity.finance === true, request, verify, pause, suspend, changed, assertVerified,
    getStatus: () => status,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    // StrictMode may reconnect effects on the same React instance. No request
    // from an earlier effect generation can complete into the new generation.
    start: () => { disposed = false; revision++; pending = null; publish('checking'); },
    dispose: () => { disposed = true; revision++; },
  });
}
export type PrivateApi = ReturnType<typeof createPrivateApi>;
