import { describe, expect, test } from 'vitest';
import type { SessionDTO } from '@/contracts';
import { googleCalendarUrl, icsContent } from '@/lib/ui/calendar';
import { instagramLink, studioInfo, studioWhatsappLink, whatsappLink } from '@/lib/ui/studio-info';
import { isStudioDay, bikeLabelOf, sessionSummary, shortDateTime, spotsLabel, zonedDateTime } from '@/lib/ui/format';

const session = {
  id: '00000000-0000-4000-8000-000000000001', title: 'Spinning, ritmo; forte', instructor: { id: 'i', name: 'Brenno' },
  startsAt: '2026-12-12T21:00:00.000Z', endsAt: '2026-12-12T21:45:00.000Z', timezone: 'America/Sao_Paulo', durationMinutes: 45,
  sessionStatus: 'published', capacity: 5, availability: 3, bikeMode: 'required', cancelUntil: '2026-12-12T17:40:00.000Z', myReservation: null,
  allowedActions: { reserve: true, reasonCode: null }, asOf: '2026-12-10T12:00:00.000Z', version: 1,
} satisfies SessionDTO;

describe('compact date labels in the Studio timezone', () => {
  test('summary line reads like the class card', () => {
    expect(sessionSummary(session)).toBe('Sáb 12/12 · 18:00–18:45 · Brenno · 3 vagas livres');
    // Never "3 de 5 vagas" (reads like a full class): free spots, the last one, or full.
    expect(spotsLabel(1)).toBe('1 vaga livre'); expect(spotsLabel(0)).toBe('Lotada');
    expect(shortDateTime(session.startsAt, session.timezone)).toBe('Sáb 12/12, 18:00');
  });
  test('datetime-local value is the wall clock of the class zone, not of the device', () => {
    expect(zonedDateTime(session.startsAt, 'America/Sao_Paulo')).toBe('2026-12-12T18:00');
    expect(zonedDateTime(session.startsAt, 'Europe/Lisbon')).toBe('2026-12-12T21:00');
  });
  test('bike label comes from the API, with the class inventory as fallback', () => {
    expect(bikeLabelOf({ bikeId: 'b1', bikeLabel: 'B03' })).toBe('B03');
    expect(bikeLabelOf({ bikeId: 'b1', bikeLabel: null }, [{ id: 'b1', label: 'B01' }])).toBe('B01');
    expect(bikeLabelOf({ bikeId: 'b1', bikeLabel: null })).toBeNull();
    expect(bikeLabelOf({ bikeId: null, bikeLabel: null }, [{ id: 'b1', label: 'B01' }])).toBeNull();
    expect(shortDateTime(session.cancelUntil!, session.timezone)).toBe('Sáb 12/12, 14:40');
  });
});

describe('add to calendar', () => {
  test('Google link carries title and UTC dates', () => {
    const url = new URL(googleCalendarUrl({ id: session.id, title: 'Spinning', startsAt: session.startsAt, endsAt: session.endsAt }));
    expect(url.hostname).toBe('calendar.google.com');
    expect(url.searchParams.get('dates')).toBe('20261212T210000Z/20261212T214500Z');
    expect(url.searchParams.get('text')).toContain('Sprint Club Holambra');
    expect(url.searchParams.has('location')).toBe(false);
  });
  test('ics is a valid single event with escaped text and CRLF lines', () => {
    const ics = icsContent({ id: session.id, title: session.title, startsAt: session.startsAt, endsAt: session.endsAt }, new Date('2026-12-10T00:00:00Z'));
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('DTSTART:20261212T210000Z\r\n');
    expect(ics).toContain('DTEND:20261212T214500Z\r\n');
    expect(ics).toContain('SUMMARY:Spinning\\, ritmo\\; forte · Sprint Club Holambra');
    expect(ics.split('\r\n').every(line => line.length <= 75)).toBe(true);
    expect(ics).not.toContain('LOCATION');
  });
});

describe('official Studio contact', () => {
  test('WhatsApp and Instagram use the confirmed handles; e-mail and address stay hidden', () => {
    expect(studioWhatsappLink()).toBe('https://wa.me/5519998381528');
    expect(studioWhatsappLink('Olá! Paguei o Pix SBM123 do plano Pacote de 5 aulas.')).toBe('https://wa.me/5519998381528?text=Ol%C3%A1!%20Paguei%20o%20Pix%20SBM123%20do%20plano%20Pacote%20de%205%20aulas.');
    expect(studioInfo.instagrams.map(instagramLink)).toEqual(['https://instagram.com/brennomancini', 'https://instagram.com/sprintclubholambra']);
    expect(studioInfo.whatsappDisplay).toBe('(19) 99838-1528');
    expect(studioInfo.email).toBeNull(); expect(studioInfo.address).toBeNull();
  });
});

describe('WhatsApp links', () => {
  test('accepts Brazilian numbers in common formats and rejects the rest', () => {
    expect(whatsappLink('(19) 99999-1234', 'Olá')).toBe('https://wa.me/5519999991234?text=Ol%C3%A1');
    expect(whatsappLink('+55 19 99999-1234', 'x')).toBe('https://wa.me/5519999991234?text=x');
    expect(whatsappLink('019 3333-1234', 'x')).toBe('https://wa.me/551933331234?text=x');
    expect(whatsappLink('1234', 'x')).toBeNull();
    expect(whatsappLink(null, 'x')).toBeNull();
  });
});

describe('a date being typed', () => {
  test('waits for a real day of a possible year', () => {
    for (const value of ['', 'x', '0002-12-12', '0020-12-12', '0202-12-12', '2026-02-31', '9999-12-31', '202612-01-01']) expect(isStudioDay(value), value).toBe(false);
    for (const value of ['2026-12-26', '2028-02-29']) expect(isStudioDay(value), value).toBe(true);
  });
});
