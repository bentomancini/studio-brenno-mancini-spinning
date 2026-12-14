'use client';
// Perfil → "Seus dados" (LGPD): ask the Studio to delete the account over
// WhatsApp with a ready message.
import { ACCOUNT_DELETION_TEXT } from '@/lib/ui/extras';
import { studioWhatsappLink } from '@/lib/ui/studio-info';
import { Icon } from './ui';
import { LegalLinks } from './public-site';
import styles from './product.module.css';
import v2 from './v2.module.css';

export function YourData({ email }: { email: string | null }) {
  const deletion = studioWhatsappLink(ACCOUNT_DELETION_TEXT(email));
  return <section className={styles.profileFoot} aria-labelledby="your-data-title">
    <h2 id="your-data-title">Seus dados</h2>
    <p className="muted">Para pedir uma cópia dos seus dados ou apagar sua conta, fale com o Studio.</p>
    {deletion && <div className={`actions ${v2.dataActions}`}>
      <a className="button quiet" href={deletion} target="_blank" rel="noopener noreferrer"><Icon name="message" />Pedir exclusão da conta</a>
    </div>}
    <p className="hint">A exclusão é feita pelo Studio. Os registros de pagamento ficam guardados por até 5 anos, sem o seu nome, porque a lei exige.</p>
    <p className="hint"><LegalLinks /></p>
  </section>;
}
