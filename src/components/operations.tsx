'use client';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { OperationObservation, OperationResult, SessionIdentity } from '@/contracts';
import { behalfMessage, errorMessage, RequestError } from '@/lib/ui/api';
import { INTENT_STORAGE, intentRequest, operationMessage, type Intent } from '@/lib/ui/intent';
import { closeIntentScope, invalidateIntentScopes, loadScopedIntents, openIntentScope, ownsIntentScope, updateScopedIntents, type IntentScope } from '@/lib/ui/intent-store';
import type { SessionDTO } from '@/contracts';
import { clearResourceCache, revalidateStudio, scopeResourceCache, useResource } from '@/lib/ui/hooks';
import { shortDateTime } from '@/lib/ui/format';
import { Button, Notice } from './ui';
import { TalkToStudio } from './studio-contact';
import { actorUsable } from '@/lib/ui/private-api';
import { useActorUsable, usePrivateApi } from './private-actor';

// Names the class of a pending operation; shows nothing while unknown.
function IntentSession({ id }: { id: string }) {
  const session = useResource<SessionDTO>(`sessions/${id}`).data;
  return session ? <p className="hint">Aula: {session.title} · {shortDateTime(session.startsAt, session.timezone)}</p> : null;
}

type OperationContext = { intents: Intent[]; busy: string | null; ready: boolean; run: (input: Omit<Intent, 'key'>) => Promise<void> };
const Context = createContext<OperationContext | null>(null);
export function useOperations() { const value = useContext(Context); if (!value) throw new Error('Operations must be inside StudioShell'); return value; }
export function clearIntents() { invalidateIntentScopes(); clearResourceCache(); scopeResourceCache(null); try { sessionStorage.removeItem(INTENT_STORAGE); } catch { /* Retired callbacks cannot recreate storage after logout. */ } }

export function OperationsProvider({ identity, children }: { identity: SessionIdentity; children: ReactNode }) {
  const privateApi = usePrivateApi(); const usable = useActorUsable();
  const [intents, setIntents] = useState<Intent[]>([]); const scope = useRef<IntentScope | null>(null);
  const [ready, setReady] = useState(false); const [busy, setBusy] = useState<string | null>(null); const active = useRef(false);
  const [notice, setNotice] = useState<{ message: string; danger?: boolean; informational?: boolean; contact?: boolean } | null>(null);
  useEffect(() => {
    const lease = openIntentScope(identity.userId); scope.current = lease; active.current = false;
    setBusy(null); setNotice(null); setReady(false); setIntents([]);
    try { setIntents(loadScopedIntents(sessionStorage, lease)); setReady(true); }
    catch { setNotice({ message: 'Este navegador está bloqueando o app. Abra o site em uma aba normal (não anônima) para reservar.', danger: true }); }
    return () => { closeIntentScope(lease); if (scope.current === lease) scope.current = null; };
  }, [identity.userId]);
  const persist = useCallback((lease: IntentScope, update: (items: Intent[]) => Intent[]) => {
    if (scope.current !== lease || !ownsIntentScope(lease)) return null;
    const items = updateScopedIntents(sessionStorage, lease, update);
    if (items && scope.current === lease && ownsIntentScope(lease)) setIntents(items);
    return items;
  }, []);
  const resolve = useCallback((lease: IntentScope, intent: Intent, result: OperationResult, observation?: OperationObservation) => {
    if (persist(lease, items => items.filter(item => item.key !== intent.key)) === null) return;
    // A student's own booking, answered right away, is confirmed by the class panel itself
    // ("Sua reserva está confirmada."): a second banner on top only pushes the page down.
    // After "Verificar situação" (observation) the message stays: the booking may have
    // been cancelled meanwhile, and the student must be told.
    if (result.outcome !== 'rejected' && intent.action === 'reserve' && !observation) { setNotice(null); revalidateStudio(); return; }
    setNotice(result.outcome === 'rejected' ? { message: (intent.action.startsWith('admin.') ? behalfMessage : errorMessage)(new RequestError(result.error?.code ?? 'OPERATION_REJECTED', 409)), danger: true, contact: result.error?.code === 'CANCELLATION_WINDOW' } : { message: operationMessage(result, observation?.state === 'observed' ? observation.currentResource : undefined)! });
    revalidateStudio();
  }, [persist]);
  const send = useCallback(async (intent: Intent, lease = scope.current, first = false) => {
    if (!lease || lease.actor !== privateApi.actor || !actorUsable(privateApi.getStatus()) || !ownsIntentScope(lease) || scope.current !== lease || active.current) return;
    active.current = true; setBusy(intent.key); setNotice(null);
    try { const { path, body } = intentRequest(intent); const result = await privateApi.request<OperationResult>(path, { method: 'POST', body, key: intent.key }); resolve(lease, intent, result); }
    catch (error) {
      if (scope.current !== lease || !ownsIntentScope(lease)) return;
      if (error instanceof RequestError && ['ACTOR_CHANGED', 'ACTOR_UNVERIFIED'].includes(error.code)) {
        // The account could not be confirmed, so this new request never left the page: there is nothing to check later.
        if (first && error.code === 'ACTOR_UNVERIFIED') persist(lease, items => items.filter(item => item.key !== intent.key));
        setNotice({ message: errorMessage(error), danger: true }); return;
      }
      if (error instanceof RequestError && error.operation) resolve(lease, intent, error.operation);
      else if (error instanceof RequestError && !error.ambiguous && error.status !== 401 && error.code !== 'IDEMPOTENCY_CONFLICT') { if (persist(lease, items => items.filter(item => item.key !== intent.key)) === null) return; setNotice({ message: (intent.action.startsWith('admin.') ? behalfMessage : errorMessage)(error), danger: true, contact: error.code === 'CANCELLATION_WINDOW' }); revalidateStudio(); }
      else setNotice({ message: 'A conexão falhou e ainda não sabemos se deu certo. Toque em “Verificar situação” antes de tentar de novo.', danger: true });
    } finally { if (scope.current === lease && ownsIntentScope(lease)) { active.current = false; setBusy(null); } }
  }, [persist, resolve, privateApi]);
  const run = useCallback(async (input: Omit<Intent, 'key'>) => {
    const lease = scope.current;
    if (!lease || lease.actor !== privateApi.actor || !actorUsable(privateApi.getStatus()) || !ownsIntentScope(lease) || active.current || !ready) return;
    if (!navigator.onLine) { setNotice({ message: 'Você está sem internet. Nada foi reservado. Conecte e tente de novo.', danger: true }); return; }
    const intent: Intent = { ...input, key: crypto.randomUUID() };
    try { const items = persist(lease, items => items.some(item => item.sessionId === input.sessionId) ? items : [...items, intent]); if (!items?.some(item => item.key === intent.key)) return; }
    catch { setNotice({ message: 'Este navegador está bloqueando o app. Abra o site em uma aba normal (não anônima) para reservar.', danger: true }); return; }
    await send(intent, lease, true);
  }, [persist, ready, send, privateApi]);
  async function check(intent: Intent) {
    const lease = scope.current;
    if (!lease || lease.actor !== privateApi.actor || !actorUsable(privateApi.getStatus()) || !ownsIntentScope(lease) || active.current) return;
    active.current = true; setBusy(intent.key);
    try { const observation = await privateApi.request<OperationObservation>(`me/operations/${intent.key}`); if (scope.current !== lease || !ownsIntentScope(lease)) return; if (observation.state === 'observed') resolve(lease, intent, observation.operation, observation); else setNotice({ message: 'Ainda não temos a resposta. Aguarde alguns segundos e verifique de novo.', informational: true }); }
    catch (error) { if (scope.current === lease && ownsIntentScope(lease)) setNotice({ message: errorMessage(error), danger: true }); }
    finally { if (scope.current === lease && ownsIntentScope(lease)) { active.current = false; setBusy(null); } }
  }
  return <Context.Provider value={{ intents, busy, ready: ready && usable, run }}>
    <div className="operation-feedback">
      {notice && <Notice tone={notice.danger ? 'warning' : notice.informational ? 'info' : 'success'}>
        {notice.message}{notice.contact && <p><TalkToStudio>Abrir WhatsApp do Studio</TalkToStudio></p>}<button className="text-button" onClick={() => setNotice(null)}>Fechar mensagem</button>
      </Notice>}
      {intents.map(intent => <section key={intent.key} className="unresolved" aria-label="Operação a verificar" data-session-id={intent.sessionId}>
        <h2>{busy === intent.key ? 'Consultando sua solicitação…' : `Verifique sua ${intent.action.endsWith('cancel') ? 'solicitação de cancelamento' : 'reserva'}`}</h2>
        <p>{busy === intent.key ? 'Aguardando a resposta. Não toque de novo.' : `A conexão falhou e não sabemos se ${intent.action.endsWith('cancel') ? 'o cancelamento foi feito' : 'a reserva foi feita'}. Só esta aula fica em espera até você verificar.`}</p>
        <IntentSession id={intent.sessionId} />
        <div className="actions">
          <Button className="secondary" busy={busy === intent.key} disabled={!!busy || !usable} onClick={() => check(intent)}>Verificar situação</Button>
          <Button className="quiet" disabled={!!busy || !usable} onClick={() => send(intent)}>Tentar de novo</Button>
        </div>
      </section>)}
    </div>{children}
  </Context.Provider>;
}
