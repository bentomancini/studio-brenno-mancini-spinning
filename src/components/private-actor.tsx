'use client';
import { useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import type { SessionIdentity } from '@/contracts';
import { actorUsable, createPrivateApi, type ActorStatus } from '@/lib/ui/private-api';
import { PrivateActorContext as Context } from '@/lib/ui/actor-context';
import { loginHref } from '@/lib/ui/navigation';
import { scopeResourceCache } from '@/lib/ui/hooks';
import { Button, Notice } from './ui';

export function usePrivateApi() { const value = useContext(Context); if (!value) throw new Error('Private actions require the server actor context'); return value; }
const serverStatus = (): ActorStatus => 'checking';
/** Whether private actions may be used now. What they send still waits for a check in progress. */
export function useActorUsable() { const actor = usePrivateApi(); return actorUsable(useSyncExternalStore(actor.subscribe, actor.getStatus, serverStatus)); }

export function PrivateActorProvider({ identity, children }: { identity: SessionIdentity; children: ReactNode }) {
  // StudioShell keys this provider by actor/role: a new actor remounts drafts,
  // rather than replacing the expected identity underneath an old form.
  const [actor] = useState(() => { scopeResourceCache(`${identity.userId}:${identity.role}`); return createPrivateApi(identity); }); const path = usePathname();
  const status = useSyncExternalStore(actor.subscribe, actor.getStatus, serverStatus);
  useEffect(() => {
    actor.start();
    // Going to another window (two side by side on a computer, an iPad with a split screen) is not a problem to
    // tell the person about: the account is confirmed again on the way back, without moving the screen.
    const verify = () => { if (!navigator.onLine) actor.pause(); else if (document.visibilityState === 'visible') void actor.verify(); else actor.suspend(); };
    window.addEventListener('focus', verify); window.addEventListener('blur', actor.suspend); window.addEventListener('online', verify); window.addEventListener('offline', actor.pause); document.addEventListener('visibilitychange', verify);
    verify();
    return () => { actor.dispose(); window.removeEventListener('focus', verify); window.removeEventListener('blur', actor.suspend); window.removeEventListener('online', verify); window.removeEventListener('offline', actor.pause); document.removeEventListener('visibilitychange', verify); };
  }, [actor]);
  return <Context.Provider value={actor}>
    {(status === 'unverified' || status === 'changed') && <section aria-label="Verificação da conta" style={{ padding: '12px 16px' }}>
      <Notice tone={status === 'changed' ? 'warning' : 'danger'}>
        {status === 'changed' ? 'A conta mudou em outra aba. Por segurança, nada foi feito aqui. Entre de novo para continuar.' : 'Não conseguimos confirmar sua conta agora. Toque no botão para tentar de novo.'}
        {status === 'unverified' && <Button actorExempt className="secondary" onClick={() => void actor.verify()}>Tentar de novo</Button>}
        {status === 'changed' && <div className="actions"><a className="button secondary" href={loginHref(path)}>Entrar novamente</a><a className="button secondary" href={path}>Atualizar a página</a></div>}
      </Notice>
    </section>}
    {/* Buttons inherit the gate, including native-dialog submit actions. Draft
        fields, dialog close, links and read navigation stay usable. The bound
        request also rejects Enter/programmatic submits before React paints. */}
    {children}
  </Context.Provider>;
}
