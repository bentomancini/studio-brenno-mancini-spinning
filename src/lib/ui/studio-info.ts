// Public contact data of the Studio, confirmed by the owner. Fields that are
// still null (e-mail, address) stay hidden: nothing invented is ever shown.
export const studioInfo: {
  name: string;
  whatsapp: string | null; whatsappDisplay: string | null;
  instagrams: string[];
  email: string | null; address: string | null;
} = {
  name: 'Sprint Club Holambra',
  // Digits only with country code, used in wa.me links.
  whatsapp: '5519998381528',
  whatsappDisplay: '(19) 99838-1528',
  // Handles without @: Brenno's profile and the Studio's.
  instagrams: ['brennomancini', 'sprintclubholambra'],
  email: null,
  address: null,
};

// Link to talk to the Studio on WhatsApp, optionally with a ready message.
export function studioWhatsappLink(text?: string): string | null {
  if (!studioInfo.whatsapp) return null;
  return `https://wa.me/${studioInfo.whatsapp}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}
export function instagramLink(handle: string): string {
  return `https://instagram.com/${handle}`;
}

// wa.me link for a Brazilian phone typed in any format. Returns null when the
// number cannot be a valid BR mobile/landline (10 or 11 digits after +55).
export function whatsappLink(phone: string | null | undefined, text: string): string | null {
  if (!phone) return null;
  let digits = phone.replace(/\D/g, '');
  if (digits.startsWith('55') && digits.length >= 12) digits = digits.slice(2);
  digits = digits.replace(/^0+/, '');
  if (digits.length < 10 || digits.length > 11) return null;
  return `https://wa.me/55${digits}?text=${encodeURIComponent(text)}`;
}
