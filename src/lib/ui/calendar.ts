import { studioInfo } from './studio-info';

// "Add to calendar" for a booked class, generated entirely in the browser.
export type CalendarEvent = { id: string; title: string; startsAt: string; endsAt: string; details?: string };

const stamp = (value: string) => new Date(value).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export function googleCalendarUrl(event: CalendarEvent) {
  const params = new URLSearchParams({
    action: 'TEMPLATE', text: `${event.title} · ${studioInfo.name}`,
    dates: `${stamp(event.startsAt)}/${stamp(event.endsAt)}`,
    details: event.details ?? `Aula de spinning no ${studioInfo.name}.`,
    ...(studioInfo.address ? { location: studioInfo.address } : {}),
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

// RFC 5545 text escaping and 75-octet line folding (approximated by characters).
const escapeText = (value: string) => value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function fold(line: string) {
  if (line.length <= 75) return line;
  const parts = [line.slice(0, 75)];
  for (let index = 75; index < line.length; index += 74) parts.push(` ${line.slice(index, index + 74)}`);
  return parts.join('\r\n');
}

export function icsContent(event: CalendarEvent, now = new Date()) {
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Studio Brenno Mancini//Agenda//PT-BR', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${event.id}@studio-brenno-mancini`,
    `DTSTAMP:${stamp(now.toISOString())}`,
    `DTSTART:${stamp(event.startsAt)}`,
    `DTEND:${stamp(event.endsAt)}`,
    `SUMMARY:${escapeText(`${event.title} · ${studioInfo.name}`)}`,
    `DESCRIPTION:${escapeText(event.details ?? `Aula de spinning no ${studioInfo.name}.`)}`,
    ...(studioInfo.address ? [`LOCATION:${escapeText(studioInfo.address)}`] : []),
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Aula em 1 hora', 'TRIGGER:-PT1H', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

export function downloadIcs(event: CalendarEvent) {
  const url = URL.createObjectURL(new Blob([icsContent(event)], { type: 'text/calendar;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url; link.download = 'aula-studio-brenno-mancini.ics';
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
