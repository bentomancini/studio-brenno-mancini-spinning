import type { ReactNode } from 'react';
import { studioInfo, studioInstagramLink, studioWhatsappLink } from '@/lib/ui/studio-info';
import { Icon } from './ui';

// Discreet official contact (WhatsApp/Instagram). Hidden while unconfigured.
export function StudioContact({ variant = 'links' }: { variant?: 'links' | 'buttons' }) {
  const whatsapp = studioWhatsappLink(); const instagram = studioInstagramLink();
  if (!whatsapp && !instagram) return null;
  const className = variant === 'buttons' ? 'button secondary' : undefined;
  return <ul className={`studio-contact ${variant}`} aria-label="Contato do Studio">
    {whatsapp && <li><a className={className} href={whatsapp} target="_blank" rel="noopener noreferrer"><Icon name="message" />WhatsApp {studioInfo.whatsappDisplay}</a></li>}
    {instagram && <li><a className={className} href={instagram} target="_blank" rel="noopener noreferrer"><Icon name="instagram" />Instagram @{studioInfo.instagram}</a></li>}
  </ul>;
}

// Inline "Fale com o Studio" link to WhatsApp, with an optional ready message.
export function TalkToStudio({ text, children = 'Fale com o Studio' }: { text?: string; children?: ReactNode }) {
  const link = studioWhatsappLink(text);
  return link ? <a className="talk-to-studio" href={link} target="_blank" rel="noopener noreferrer"><Icon name="message" size={18} />{children}</a> : null;
}
