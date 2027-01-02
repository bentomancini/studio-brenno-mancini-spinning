'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { NotificationPrefsDTO, VapidPublicKeyDTO } from '@/contracts';
import { RequestError } from '@/lib/ui/api';
import { useResource } from '@/lib/ui/hooks';
import { browserPushEnvironment, currentPushSubscription, pushState, subscribeThisDevice, type PushState } from '@/lib/ui/push';
import { Button, ErrorState, Icon, Loading, Modal, Notice } from './ui';
import { usePrivateApi } from './private-actor';
import styles from './product.module.css';

// null = still checking; false = the server has no VAPID key (push "em breve").
function usePushConfig() {
  const vapid = useResource<VapidPublicKeyDTO>('notifications/vapid-public-key');
  const configured = vapid.data ? true : vapid.error !== undefined ? false : null;
  return { configured, publicKey: vapid.data?.publicKey ?? null, unavailable: vapid.error instanceof RequestError && vapid.error.code !== 'PUSH_UNCONFIGURED' };
}

// A subscription that exists in this browser is re-sent for the signed-in user once
// per page load. The server upserts by endpoint (moving it to the current user), so a
// shared phone stops receiving the previous account's notices, and a subscription
// whose first POST failed reaches the server. Silent: errors are retried next load.
let syncedPush: string | null = null;
function useSyncPushSubscription() {
  const privateApi = usePrivateApi();
  useEffect(() => {
    if (pushState(browserPushEnvironment()) !== 'granted') return;
    let alive = true;
    currentPushSubscription().then(subscription => {
      if (!alive || !subscription) return;
      const key = `${privateApi.actor}:${subscription.endpoint}`;
      if (syncedPush === key) return; syncedPush = key;
      privateApi.request('me/notifications/push', { method: 'POST', body: subscription.toJSON() }).catch(() => { syncedPush = null; });
    }).catch(() => {});
    return () => { alive = false; };
  }, [privateApi]);
}

export function NotificationSettings() {
  const privateApi = usePrivateApi();
  useSyncPushSubscription();
  const prefs = useResource<NotificationPrefsDTO>('me/notifications');
  const push = usePushConfig();
  const [state, setState] = useState<PushState | null>(null);
  const [subscription, setSubscription] = useState<PushSubscription | null | undefined>(undefined);
  const [busy, setBusy] = useState<'push' | 'email' | null>(null); const [error, setError] = useState<unknown>(); const [message, setMessage] = useState('');
  const [email, setEmail] = useState<boolean | null>(null);
  useEffect(() => {
    const current = pushState(browserPushEnvironment()); setState(current);
    if (current === 'default' || current === 'granted') currentPushSubscription().then(setSubscription).catch(() => setSubscription(null)); else setSubscription(null);
    if (location.hash === '#notificacoes') requestAnimationFrame(() => document.getElementById('notificacoes')?.scrollIntoView({ block: 'start' }));
  }, []);
  const emailOn = email ?? prefs.data?.emailReminders ?? null;

  async function activate() {
    if (!push.publicKey || busy) return;
    setBusy('push'); setError(undefined); setMessage('');
    try {
      const result = await subscribeThisDevice(push.publicKey);
      if (result === 'denied') { setState('denied'); return; }
      if (result === 'unavailable') { setState(pushState(browserPushEnvironment())); setMessage('Não foi possível ativar neste aparelho agora. Tente de novo em instantes.'); return; }
      await privateApi.request<NotificationPrefsDTO>('me/notifications/push', { method: 'POST', body: result.toJSON() });
      setPushOptOut(false); setSubscription(result); setState('granted'); setMessage('Notificações ativadas neste aparelho.'); prefs.reload();
    } catch (caught) { setError(caught); } finally { setBusy(null); }
  }
  async function deactivate() {
    if (!subscription || busy) return;
    setBusy('push'); setError(undefined); setMessage('');
    try {
      // Server first: if it fails, the device stays subscribed and can retry.
      await privateApi.request<NotificationPrefsDTO>('me/notifications/push/remove', { method: 'POST', body: { endpoint: subscription.endpoint } });
      await subscription.unsubscribe().catch(() => false);
      setPushOptOut(true); setSubscription(null); setMessage('Notificações desativadas neste aparelho. O app não vai mais pedir para ativar.'); prefs.reload();
    } catch (caught) { setError(caught); } finally { setBusy(null); }
  }
  async function toggleEmail(value: boolean) {
    if (busy) return;
    setBusy('email'); setError(undefined); setMessage(''); setEmail(value);
    try { await privateApi.request<NotificationPrefsDTO>('me/notifications', { method: 'PATCH', body: { emailReminders: value } }); setMessage(value ? 'Lembretes por e-mail ligados.' : 'Lembretes por e-mail desligados.'); prefs.reload(); }
    catch (caught) { setEmail(null); setError(caught); } finally { setBusy(null); }
  }

  const checking = push.configured === null || (push.configured && (state === null || subscription === undefined));
  // Both groups appear together, so the e-mail switch does not move under the finger.
  const waiting = checking || (emailOn === null && prefs.error === undefined);
  let pushBody;
  if (push.configured === false) pushBody = <p className="hint">{push.unavailable ? 'Não foi possível consultar agora. Tente mais tarde.' : 'Em breve.'}</p>;
  else if (checking) pushBody = null;
  else if (state === 'ios-install') pushBody = <p className="hint">No iPhone e no iPad, primeiro adicione o app à Tela de Início: toque em Compartilhar → “Adicionar à Tela de Início”, abra pelo ícone e volte aqui.</p>;
  else if (state === 'unsupported') pushBody = <p className="hint">Este navegador não recebe notificações. No Android e no computador, use o Chrome; no iPhone e no iPad, instale o app na Tela de Início.</p>;
  else if (state === 'denied') pushBody = <p className="hint">Notificações bloqueadas. Libere nas configurações do navegador.</p>;
  else if (subscription) pushBody = <div className={styles.notifyRow}><span className={styles.notifyOn}><Icon name="check" size={18} />Ativadas neste aparelho</span><Button className="secondary" busy={busy === 'push'} disabled={!!busy} onClick={deactivate}>Desativar</Button></div>;
  else pushBody = <Button busy={busy === 'push'} disabled={!!busy} onClick={activate}>Ativar notificações</Button>;

  return <section className={styles.profileFoot} id="notificacoes" aria-labelledby="notifications-title">
    <h2 id="notifications-title">Notificações</h2>
    <p className="muted">O Studio avisa você sobre:</p>
    <ul className={styles.notifyList}>
      <li>Aula sua cancelada pelo Studio</li>
      <li>Mudança de horário de uma aula sua</li>
      <li>Falta sem cancelar, no mensal ilimitado</li>
      <li>Lembrete 2 horas antes de cada aula reservada</li>
      <li>Pagamento confirmado e plano liberado</li>
      <li>Plano perto de vencer</li>
      <li>Vaga aberta em aula da sua lista de espera</li>
      <li>Recados do Studio para a sua turma</li>
    </ul>
    {waiting ? <div className={styles.notifyLoading}><Loading label="Verificando este aparelho…" /></div> : <><div className={styles.notifyGroup}><h3>Avisos no celular</h3>{pushBody}</div>
    <div className={styles.notifyGroup}>
      <h3>E-mail</h3>
      {prefs.error !== undefined && !prefs.data ? <ErrorState error={prefs.error} retry={prefs.reload} /> : emailOn === null ? <Loading /> :
        <label className="switch-label"><input type="checkbox" role="switch" checked={emailOn} disabled={!!busy} onChange={event => void toggleEmail(event.target.checked)} />Lembretes por e-mail (2h antes da aula e plano vencendo)</label>}
      <p className="hint">Aula cancelada, mudança de horário, pagamento confirmado, vaga na lista de espera e recados do Studio sempre chegam por e-mail.</p>
    </div></>}
    {error !== undefined && <ErrorState error={error} />}
    {message && <Notice tone="success">{message}</Notice>}
  </section>;
}

// Push is expected for students: after sign-in the app asks for it on every
// visit (tab session) until this device is subscribed. Turning it off in the
// profile is the explicit opt-out that stops the request on this device.
const OPTED_OUT = 'studio:push-opted-out';
const GATE_LATER = 'studio:push-gate-later';
const readFlag = (storage: () => Storage, key: string) => { try { return storage().getItem(key) === '1'; } catch { return false; } };
const writeFlag = (storage: () => Storage, key: string, on: boolean) => { try { if (on) storage().setItem(key, '1'); else storage().removeItem(key); } catch { /* Private mode: ignore. */ } };
const local = () => localStorage; const session = () => sessionStorage;
const setPushOptOut = (on: boolean) => writeFlag(local, OPTED_OUT, on);

export function PushGate() {
  const privateApi = usePrivateApi(); const push = usePushConfig();
  useSyncPushSubscription();
  const [state, setState] = useState<PushState | null>(null); const [wanted, setWanted] = useState(false); const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [note, setNote] = useState('');
  useEffect(() => {
    if (readFlag(local, OPTED_OUT) || readFlag(session, GATE_LATER)) return;
    const current = pushState(browserPushEnvironment()); setState(current);
    if (current === 'ios-install') { setWanted(true); return; }
    if (current !== 'default' && current !== 'granted') return;
    let alive = true;
    currentPushSubscription().then(subscription => { if (alive && !subscription) setWanted(true); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  // The answer above may take seconds: with another window open (somebody typing in it), wait until it
  // closes and what it said can be read.
  const ready = wanted && !!push.publicKey;
  useEffect(() => {
    if (!ready) return;
    const another = () => !!document.querySelector('dialog[open]');
    if (!another()) { setOpen(true); return; }
    let calm = 0;
    const timer = setInterval(() => { calm = another() ? 0 : calm + 1; if (calm >= 4) { clearInterval(timer); setOpen(true); } }, 1000);
    return () => clearInterval(timer);
  }, [ready]);
  if (!open || !push.configured || !push.publicKey) return null;
  const later = () => { writeFlag(session, GATE_LATER, true); setOpen(false); };
  async function activate() {
    if (!push.publicKey || busy) return;
    setBusy(true); setError(undefined); setNote('');
    try {
      const result = await subscribeThisDevice(push.publicKey);
      if (result === 'denied') { setState('denied'); return; }
      if (result === 'unavailable') { setNote('Não foi possível ativar agora. Tente de novo em instantes.'); return; }
      await privateApi.request<NotificationPrefsDTO>('me/notifications/push', { method: 'POST', body: result.toJSON() });
      setPushOptOut(false); setOpen(false);
    } catch (caught) { setError(caught); } finally { setBusy(false); }
  }
  return <Modal title="Ative as notificações" onClose={later} busy={busy}>
    {state === 'ios-install'
      ? <p>Para receber os avisos do Studio no iPhone ou iPad, adicione o app à Tela de Início: toque em Compartilhar → “Adicionar à Tela de Início”, abra pelo ícone e ative as notificações.</p>
      : state === 'denied'
        ? <p>As notificações estão bloqueadas neste navegador. Para receber os avisos, libere nas configurações do navegador.</p>
        : <><p>O Studio usa as notificações para avisar você de aula cancelada, mudança de horário, lembrete 2h antes da aula, pagamento confirmado, plano vencendo e vaga na lista de espera.</p><p className="hint">Você pode desativar quando quiser em Perfil → Notificações.</p></>}
    {note && <Notice>{note}</Notice>}
    {error !== undefined && <ErrorState error={error} />}
    <div className="actions">
      {state !== 'ios-install' && state !== 'denied' && <Button busy={busy} onClick={activate}>Ativar notificações</Button>}
      <Button className="secondary" disabled={busy} onClick={later}>{state === 'ios-install' || state === 'denied' ? 'Entendi' : 'Agora não'}</Button>
    </div>
  </Modal>;
}

// Light invitation after a booking: never asks for permission by itself.
const DISMISSED = 'studio:push-invite-dismissed';
export function PushInvite() {
  const push = usePushConfig(); const [show, setShow] = useState(false);
  useEffect(() => {
    let dismissed = false; try { dismissed = localStorage.getItem(DISMISSED) === '1'; } catch { /* Private mode: just show it. */ }
    if (dismissed || pushState(browserPushEnvironment()) !== 'default') return;
    let alive = true;
    currentPushSubscription().then(subscription => { if (alive && !subscription) setShow(true); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  if (!show || !push.configured) return null;
  const dismiss = () => { try { localStorage.setItem(DISMISSED, '1'); } catch { /* ignore */ } setShow(false); };
  return <div className={styles.pushInvite} role="note"><Icon name="message" size={18} /><span>Quer receber um lembrete no celular 2h antes?</span><Link href="/aluno/perfil#notificacoes">Ativar</Link><button type="button" className="text-button" onClick={dismiss}>Agora não</button></div>;
}
