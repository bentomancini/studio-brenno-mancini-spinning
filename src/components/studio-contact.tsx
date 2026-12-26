import type { ReactNode } from 'react';
import { instagramLink, studioInfo, studioWhatsappLink } from '@/lib/ui/studio-info';
import { Icon } from './ui';

// Discreet official contact (WhatsApp/Instagram). Hidden while unconfigured.
export function StudioContact({ variant = 'links' }: { variant?: 'links' | 'buttons' }) {
  const whatsapp = studioWhatsappLink(); const { instagrams } = studioInfo;
  if (!whatsapp && !instagrams.length) return null;
  const className = variant === 'buttons' ? 'button secondary' : undefined;
  return <ul className={`studio-contact ${variant}`} aria-label="Contato do Studio">
    {whatsapp && <li><a className={className} href={whatsapp} target="_blank" rel="noopener noreferrer"><Icon name="message" />WhatsApp {studioInfo.whatsappDisplay}</a></li>}
    {instagrams.map(handle => <li key={handle}><a className={className} href={instagramLink(handle)} target="_blank" rel="noopener noreferrer"><Icon name="instagram" />Instagram @{handle}</a></li>)}
  </ul>;
}

// Bottom of every student screen: one tap to a person when the app is confusing.
export function StudentHelp() {
  return studioWhatsappLink() ? <p className="student-help">Precisa de ajuda? <TalkToStudio text="Olá! Preciso de ajuda com o app do Studio.">Falar com o Studio no WhatsApp</TalkToStudio></p> : null;
}

// Inline "Fale com o Studio" link to WhatsApp, with an optional ready message.
export function TalkToStudio({ text, children = 'Fale com o Studio' }: { text?: string; children?: ReactNode }) {
  const link = studioWhatsappLink(text);
  return link ? <a className="talk-to-studio" href={link} target="_blank" rel="noopener noreferrer"><Icon name="message" size={18} />{children}</a> : null;
}
