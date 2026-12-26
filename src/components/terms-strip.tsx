'use client';
// "Atualizamos as regras e a privacidade" for a signed-in student whose
// accepted version is not the current one. Hidden while the backend does not
// send `termsVersion` (field absent) or the profile cannot be read.
import Link from 'next/link';
import { useState } from 'react';
import { revalidateStudio, useResource } from '@/lib/ui/hooks';
import { needsTermsAcceptance } from '@/lib/ui/extras';
import { TERMS_VERSION, type TermsFields } from '@/lib/ui/types-v2';
import type { Profile } from '@/lib/ui/types';
import { Button, ErrorState, Icon, Modal, Notice } from './ui';
import { usePrivateApi } from './private-actor';
import styles from './v2.module.css';

export function TermsStrip({ terms }: { terms?: TermsFields | null }) {
  const privateApi = usePrivateApi();
  const profile = useResource<Profile & TermsFields>('me');
  const [open, setOpen] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [done, setDone] = useState(false);
  if (done) return <div className={styles.termsStrip} role="status"><Icon name="check" size={18} /><span>Obrigado! Aceite registrado.</span></div>;
  // The server's answer paints first; the profile corrects a page prefetched before the acceptance.
  if (!needsTermsAcceptance(profile.data ?? terms)) return null;
  async function accept() {
    setBusy(true); setError(undefined);
    try { await privateApi.request('me/terms', { method: 'POST', body: { termsVersion: TERMS_VERSION } }); setOpen(false); setDone(true); revalidateStudio(); }
    catch (caught) { setError(caught); } finally { setBusy(false); }
  }
  return <>
    <div className={styles.termsStrip} role="note" aria-label="Regras e privacidade atualizadas"><Icon name="alert" size={18} /><span>Atualizamos as regras e a privacidade.</span><button type="button" className="text-button" onClick={() => { setError(undefined); setOpen(true); }}>Ler e aceitar</button></div>
    {open && <Modal title="Regras e privacidade" onClose={() => setOpen(false)} busy={busy}>
      <p>Atualizamos as Regras do Studio e a Política de Privacidade. Leia com calma (abre em outra aba):</p>
      <div className="actions"><Link className="button secondary" href="/regras" target="_blank">Regras do Studio</Link><Link className="button secondary" href="/privacidade" target="_blank">Política de Privacidade</Link></div>
      {error !== undefined && <ErrorState error={error} />}
      <Notice>Ao tocar em “Li e aceito”, registramos que você concorda com a versão de {TERMS_VERSION.split('-').reverse().join('/')}.</Notice>
      <div className="actions"><Button busy={busy} onClick={accept}>Li e aceito</Button><Button className="secondary" disabled={busy} onClick={() => setOpen(false)}>Agora não</Button></div>
    </Modal>}
  </>;
}
