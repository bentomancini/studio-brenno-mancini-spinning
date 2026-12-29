// Static Pix "copia e cola" (BR Code, EMV QRCPS-MPM) as defined by the Banco
// Central do Brasil manual. Pure and dependency-free so it runs anywhere.

function field(id: string, value: string) {
  return `${id}${String(value.length).padStart(2, '0')}${value}`;
}

// Merchant name and city must be plain ASCII; accents are stripped, case kept.
export function pixText(value: string, max: number) {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 .,\-/]/g, '').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

// CRC16/CCITT-FALSE (poly 0x1021, init 0xFFFF), uppercase hex.
export function crc16(payload: string) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export type PixInput = { key: string; name: string; city: string; amountCents?: number | null; txid?: string | null };

export function pixPayload({ key, name, city, amountCents, txid }: PixInput) {
  const reference = (txid ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || '***';
  const amount = amountCents ? (amountCents / 100).toFixed(2) : null;
  const body = field('00', '01')
    + field('26', field('00', 'br.gov.bcb.pix') + field('01', key.trim()))
    + field('52', '0000')
    + field('53', '986')
    + (amount ? field('54', amount) : '')
    + field('58', 'BR')
    + field('59', pixText(name, 25))
    + field('60', pixText(city, 15))
    + field('62', field('05', reference))
    + '6304';
  return body + crc16(body);
}

export function formatCents(cents: number | null | undefined) {
  return cents == null ? 'A definir' : (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

// Card (Asaas): each installment must be at least R$ 5,00, so a cheap class has fewer of them.
export function cardInstallments(amountCents: number, max: number) {
  return Math.min(Math.max(Math.trunc(max), 1), 12, Math.max(Math.floor(amountCents / 500), 1));
}
