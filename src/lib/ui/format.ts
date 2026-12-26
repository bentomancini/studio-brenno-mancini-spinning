import type { SessionDTO } from '@/contracts';

export const statusLabels: Record<string, string> = { draft: 'Rascunho', published: 'Publicada', completed: 'Concluída', cancelled: 'Cancelada', confirmed: 'Confirmada', present: 'Presente', absent: 'Ausente', unmarked: 'Não marcada' };
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
function formatter(locale: string, options: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify([locale, options]);
  let cached = dateFormatters.get(key);
  if (!cached) {
    cached = new Intl.DateTimeFormat(locale, options);
    // Session timezones may vary; keep the cache bounded for long-lived tabs.
    if (dateFormatters.size >= 32) dateFormatters.delete(dateFormatters.keys().next().value!);
    dateFormatters.set(key, cached);
  }
  return cached;
}
export function dateLabel(value: string, timezone: string, options: Intl.DateTimeFormatOptions = {}) {
  return formatter('pt-BR', { timeZone: timezone, day: 'numeric', month: 'long', ...options }).format(new Date(value));
}
export function timeLabel(value: string, timezone: string) { return dateLabel(value, timezone, { day: undefined, month: undefined, hour: '2-digit', minute: '2-digit' }); }
export function sessionDate(session: SessionDTO) { return dateLabel(session.startsAt, session.timezone, { weekday: 'long', year: 'numeric' }); }
export function localDate(date = new Date()) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; }
/** A real day in a year the Studio can have. On a computer, typing 2027 passes through the years 2, 20 and 202. */
export function isStudioDay(value: string) {
  if (!/^2[01]\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
export function shiftDate(value: string, days: number) { const date = new Date(`${value}T12:00:00`); date.setDate(date.getDate() + days); return localDate(date); }
export function weekStart(value: string) { const day = new Date(`${value}T12:00:00`).getDay(); return shiftDate(value, -((day + 6) % 7)); }
export function browserRange(day: string, days = 1) { return { from: new Date(`${day}T00:00:00`).toISOString(), to: new Date(`${shiftDate(day, days)}T00:00:00`).toISOString() }; }
export function dateInZone(value: string, zone: string) { return formatter('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value)); }

// The Studio's calendar: "today", day ranges and grouping follow the Studio's zone,
// not the device's (a phone in Manaus or abroad still sees Friday's class on Friday).
export const STUDIO_TIMEZONE = 'America/Sao_Paulo';
export function studioToday(now: Date = new Date(), zone = STUDIO_TIMEZONE) { return dateInZone(now.toISOString(), zone); }
/** UTC instant (ms) of 00:00 of `day` (YYYY-MM-DD) in `zone`. */
export function zoneMidnight(day: string, zone = STUDIO_TIMEZONE) {
  const guess = Date.parse(`${day}T00:00:00Z`);
  const wall = Date.parse(`${zonedDateTime(new Date(guess).toISOString(), zone)}:00Z`);
  return guess - (wall - guess);
}
/** ISO instant of 12:00 of `day` in `zone`: labels a calendar day without device-zone drift. */
export function studioNoon(day: string, zone = STUDIO_TIMEZONE) { return new Date(zoneMidnight(day, zone) + 12 * 3600000).toISOString(); }
export function studioRange(day: string, days = 1, zone = STUDIO_TIMEZONE) { return { from: new Date(zoneMidnight(day, zone)).toISOString(), to: new Date(zoneMidnight(shiftDate(day, days), zone)).toISOString() }; }
/** Whole calendar days from today to the day of `value`, both in the Studio's zone (0 = today). */
export function calendarDaysUntil(value: string, now: Date = new Date(), zone = STUDIO_TIMEZONE) {
  return Math.round((Date.parse(`${dateInZone(value, zone)}T12:00:00Z`) - Date.parse(`${studioToday(now, zone)}T12:00:00Z`)) / 86400000);
}

// Compact labels for small screens: "Sáb 12/12", "Sáb 12/12, 18:00".
export function weekdayShort(value: string, zone: string) {
  const label = formatter('pt-BR', { timeZone: zone, weekday: 'short' }).format(new Date(value)).replace('.', '');
  return label.charAt(0).toUpperCase() + label.slice(1);
}
export function dayMonth(value: string, zone: string) { return formatter('pt-BR', { timeZone: zone, day: '2-digit', month: '2-digit' }).format(new Date(value)); }
export function shortDay(value: string, zone: string) { return `${weekdayShort(value, zone)} ${dayMonth(value, zone)}`; }
export function shortDateTime(value: string, zone: string) { return `${shortDay(value, zone)}, ${timeLabel(value, zone)}`; }
// "Sáb 12/12 · 18:00–18:45 · Brenno · 3 vagas livres" ("1 vaga livre", "Lotada").
// Never "3 de 5 vagas": read fast, it sounds like a full class.
export function spotsLabel(available: number) { return available <= 0 ? 'Lotada' : available === 1 ? '1 vaga livre' : `${available} vagas livres`; }
export function sessionSummary(session: SessionDTO) {
  const spots = session.sessionStatus === 'published' ? ` · ${spotsLabel(session.availability)}` : '';
  return `${shortDay(session.startsAt, session.timezone)} · ${timeLabel(session.startsAt, session.timezone)}–${timeLabel(session.endsAt, session.timezone)} · ${session.instructor.name}${spots}`;
}
// Wall-clock "YYYY-MM-DDTHH:mm" of an instant in a zone, for datetime-local inputs.
export function zonedDateTime(value: string, zone: string) {
  const parts = Object.fromEntries(formatter('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
// Bike label sent by the API; the class inventory is only a fallback for an
// archived or renamed bike whose label the API could not resolve.
export function bikeLabelOf(reservation: { bikeId: string | null; bikeLabel: string | null }, bikes?: { id: string; label: string }[]): string | null {
  if (reservation.bikeLabel) return reservation.bikeLabel;
  return reservation.bikeId ? bikes?.find(bike => bike.id === reservation.bikeId)?.label ?? null : null;
}
