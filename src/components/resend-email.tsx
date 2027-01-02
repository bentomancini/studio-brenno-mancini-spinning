'use client';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '@/lib/ui/api';
import { isMicrosoftMail } from '@/lib/ui/mail';
import { studioWhatsappLink } from '@/lib/ui/studio-info';
import { Button, Notice } from './ui';

// The provider does not send two e-mails to the same address within a minute, and does not say so.
const WAIT = 60000;

/** Where the e-mail usually is, for who uses Hotmail or Outlook. */
export function JunkFolderHint({ email }: { email: string }) {
  return isMicrosoftMail(email) ? <Notice tone="warning"><strong>Você usa Hotmail ou Outlook?</strong> Olhe primeiro na pasta <strong>Lixo Eletrônico</strong>. O e-mail pode cair lá.</Notice> : null;
}

/** The sign-up e-mail again; without it, the Studio can confirm the account by hand. */
export function ResendEmail({ email, justSent = false }: { email: string; justSent?: boolean }) {
  // By the clock, not by counting: the phone stops the page while the person looks at the e-mails.
  const [now, setNow] = useState(() => Date.now()); const [until, setUntil] = useState(() => justSent ? Date.now() + WAIT : 0);
  const [busy, setBusy] = useState(false); const [asked, setAsked] = useState(false); const [error, setError] = useState<unknown>();
  const left = Math.max(0, Math.ceil((until - now) / 1000)); const waiting = left > 0;
  useEffect(() => { if (!waiting) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [waiting]);
  async function send() {
    if (busy || waiting) return; setBusy(true); setError(undefined); setAsked(false);
    try { await api('auth/resend', { method: 'POST', body: { email } }); setAsked(true); const sent = Date.now(); setNow(sent); setUntil(sent + WAIT); }
    catch (error) { setError(error); } finally { setBusy(false); }
  }
  const whatsapp = studioWhatsappLink(`Oi! Criei minha conta no app e o e-mail de confirmação não chegou. Meu e-mail é ${email}`);
  return <div className="form-stack">
    {asked && <Notice tone="success">Pedido feito. Se o cadastro de <strong>{email}</strong> ainda espera confirmação, outro e-mail chega em alguns minutos.</Notice>}
    {error !== undefined && <Notice tone="danger" alert>{errorMessage(error)}</Notice>}
    <Button type="button" className="secondary full" busy={busy} disabled={waiting} onClick={send}>{waiting ? `Reenviar e-mail (espere ${left} s)` : 'Reenviar e-mail'}</Button>
    {whatsapp && <p className="hint">Mesmo assim não chegou? <a href={whatsapp} target="_blank" rel="noopener noreferrer">Chame o Studio no WhatsApp</a> e liberamos a sua conta.</p>}
  </div>;
}
