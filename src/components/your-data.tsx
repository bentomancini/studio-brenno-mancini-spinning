'use client';
// Perfil → "Seus dados" (LGPD): download the JSON export and ask the Studio to
// delete the account over WhatsApp with a ready message.
import { useState } from 'react';
import { ACCOUNT_DELETION_TEXT } from '@/lib/ui/extras';
import { studioWhatsappLink } from '@/lib/ui/studio-info';
import { Button, Icon, Notice } from './ui';
import { LegalLinks } from './public-site';
import styles from './product.module.css';
import v2 from './v2.module.css';

export function YourData({ email }: { email: string | null }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [done, setDone] = useState(false);
  const deletion = studioWhatsappLink(ACCOUNT_DELETION_TEXT(email));
  async function download() {
    if (busy) return; setBusy(true); setError(''); setDone(false);
    try {
      const response = await fetch('/api/v1/me/export', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
      if (response.status === 401) { window.dispatchEvent(new Event('studio:expired')); return; }
      if (!response.ok) throw new Error(String(response.status));
      const blob = await response.blob(); const url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = 'meus-dados-studio.json'; document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000); setDone(true);
    } catch { setError('Não foi possível gerar o arquivo agora. Tente de novo em instantes ou fale com o Studio.'); }
    finally { setBusy(false); }
  }
  return <section className={styles.profileFoot} aria-labelledby="your-data-title">
    <h2 id="your-data-title">Seus dados</h2>
    <p className="muted">Baixe uma cópia dos seus dados (perfil, reservas, presenças e pagamentos) ou peça para apagar sua conta.</p>
    <div className={`actions ${v2.dataActions}`}>
      <Button actorExempt className="secondary" busy={busy} onClick={download}><Icon name="arrow" />Baixar meus dados</Button>
      {deletion && <a className="button quiet" href={deletion} target="_blank" rel="noopener noreferrer"><Icon name="message" />Pedir exclusão da conta</a>}
    </div>
    {done && <Notice tone="success">Arquivo “meus-dados-studio.json” baixado.</Notice>}
    {error && <Notice tone="danger" alert>{error}</Notice>}
    <p className="hint">A exclusão é feita pelo Studio. Os registros de pagamento ficam guardados por até 5 anos, sem o seu nome, porque a lei exige.</p>
    <p className="hint"><LegalLinks /></p>
  </section>;
}
