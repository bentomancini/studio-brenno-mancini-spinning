// Public contact data of the Studio. Fields stay null until the owner
// confirms them; components that depend on a field hide themselves while it
// is null, so nothing invented is ever shown to students.
export const studioInfo: { name: string; whatsapp: string | null; address: string | null } = {
  name: 'Studio Brenno Mancini',
  // Digits only with country code, e.g. '5519999999999'.
  whatsapp: null,
  address: null,
};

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
