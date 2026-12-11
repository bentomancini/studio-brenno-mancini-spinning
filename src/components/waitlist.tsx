'use client';
// Student side of the waitlist (SPEC A2): a full class offers "Entrar na lista
// de espera"; we notify by e-mail/phone when a spot opens, first to book wins.
import { useState } from 'react';
import { waitlistText } from '@/lib/ui/extras';
import type { SessionV2, WaitlistJoinResult } from '@/lib/ui/types-v2';
import { Button, ErrorState, Icon } from './ui';
import { usePrivateApi } from './private-actor';
import { PushInvite } from './notification-settings';
import styles from './v2.module.css';

export function WaitlistPanel({ session, onChange }: { session: SessionV2; onChange: () => void }) {
  const privateApi = usePrivateApi();
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [message, setMessage] = useState('');
  const waitlist = session.waitlist!;
  async function act(join: boolean) {
    if (busy) return; setBusy(true); setError(undefined); setMessage('');
    try {
      const result = await privateApi.request<WaitlistJoinResult>(`sessions/${session.id}/waitlist${join ? '' : '/leave'}`, { method: 'POST', body: {} });
      setMessage(result.joined ? 'Pronto! Você entrou na lista de espera.' : 'Você saiu da lista de espera.');
      onChange();
    } catch (caught) { setError(caught); onChange(); } finally { setBusy(false); }
  }
  return <div className={styles.waitlist} aria-live="polite">
    <h3><Icon name="alert" size={18} /> Aula lotada</h3>
    <p>{waitlistText(waitlist)}</p>
    <p className="hint">Avisamos por e-mail e no celular se abrir vaga. A vaga é de quem reservar primeiro.</p>
    {waitlist.joined
      ? <Button className="secondary full" busy={busy} onClick={() => act(false)}>Sair da lista de espera</Button>
      : <Button className="full" busy={busy} onClick={() => act(true)}>Entrar na lista de espera</Button>}
    {message && <p role="status" className="hint">{message}</p>}
    {error !== undefined && <ErrorState error={error} />}
    {waitlist.joined && <PushInvite />}
  </div>;
}
