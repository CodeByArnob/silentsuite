// Events in the UTC time zone are stored in the UTC form: `TZID=UTC` came out of the Bridge as the
// invalid `TZID=UTC:...Z`.
import { describe, it, expect } from 'vitest';
import { deserializeCalendarEvent, expandEventRecurrence, serializeCalendarEvent } from './calendar-event.js';
import type { CalendarEvent } from './calendar-event.js';
import { overriddenOccurrence } from './event-occurrences.js';
import { invitationTimeForm, withOccurrenceOverride } from './event-invitation.js';

const at = (iso: string) => new Date(iso);

function event(patch: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'e', uid: 'e', title: 'Standup', description: '', location: '',
    startDate: at('2026-12-23T14:30:00Z'), endDate: at('2026-12-23T15:00:00Z'), allDay: false,
    recurrenceRule: null, exceptions: [], alarms: [], timezone: 'UTC',
    created: at('2026-12-01T00:00:00Z'), updated: at('2026-12-01T00:00:00Z'), ...patch,
  };
}

const range = { start: at('2026-12-01T00:00:00Z'), end: at('2027-01-31T00:00:00Z') };
const daily = { recurrenceRule: 'FREQ=DAILY;UNTIL=20261226T143000Z', exceptions: [at('2026-12-24T14:30:00Z')] };

/** A series as earlier versions stored it, with one changed date. */
const STORED = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SilentSuite//EN',
  'BEGIN:VEVENT', 'UID:e', 'DTSTART;TZID=UTC:20261223T143000', 'DTEND;TZID=UTC:20261223T150000',
  'SUMMARY:Standup', 'RRULE:FREQ=DAILY;UNTIL=20261226T143000Z', 'EXDATE;TZID=UTC:20261224T143000', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:e', 'RECURRENCE-ID;TZID=UTC:20261225T143000', 'DTSTART;TZID=UTC:20261225T160000',
  'DTEND;TZID=UTC:20261225T163000', 'SUMMARY:Later', 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n');

describe('events in the UTC time zone', () => {
  it.each(['UTC', 'Etc/UTC'])('writes start, end and exclusions of a %s event as UTC values', (timezone) => {
    const text = serializeCalendarEvent(event({ timezone, ...daily }));
    expect(text).not.toContain('TZID');
    expect(text.split('\r\n')).toEqual(expect.arrayContaining([
      'DTSTART:20261223T143000Z', 'DTEND:20261223T150000Z',
      'RRULE:FREQ=DAILY;UNTIL=20261226T143000Z', 'EXDATE:20261224T143000Z',
    ]));
    const read = deserializeCalendarEvent(text);
    expect(read.endDate).toEqual(at('2026-12-23T15:00:00Z'));
    expect(expandEventRecurrence(read, range)).toEqual(['23', '25', '26'].map((d) => at(`2026-12-${d}T14:30:00Z`)));
  });

  it('never writes a floating start for a leftover wall clock from another zone', () => {
    const text = serializeCalendarEvent(event({ startWallClock: '20261223T143000', floating: true }));
    expect(text).toContain('DTSTART:20261223T143000Z');
  });

  it('leaves all-day events and other zones as they are', () => {
    expect(serializeCalendarEvent(event({ timezone: 'Europe/London' }))).toContain('DTSTART;TZID=Europe/London:20261223T143000');
    expect(serializeCalendarEvent(event({ allDay: true, startDate: new Date(2026, 11, 23), endDate: new Date(2026, 11, 24) })))
      .toContain('DTSTART;VALUE=DATE:20261223');
  });

  it('reads an event stored with TZID=UTC and keeps its times and changed date when it is saved', () => {
    const stored = deserializeCalendarEvent(STORED);
    expect(stored.startDate).toEqual(at('2026-12-23T14:30:00Z'));
    const text = serializeCalendarEvent({ ...stored, title: 'Renamed' });
    expect(text).toContain('RECURRENCE-ID:20261225T143000Z');
    const saved = deserializeCalendarEvent(text);
    for (const version of [stored, saved]) {
      expect(version.endDate).toEqual(at('2026-12-23T15:00:00Z'));
      expect(expandEventRecurrence(version, range)).toHaveLength(3);
      expect(overriddenOccurrence(version, at('2026-12-25T14:30:00Z'))).toMatchObject({ title: 'Later', startDate: at('2026-12-25T16:00:00Z') });
    }
  });

  it('writes a changed date of a UTC series in the UTC form, also when that date moved to another zone', () => {
    expect(invitationTimeForm(event())).toEqual({ kind: 'utc' });
    const series = event(daily);
    const slot = at('2026-12-25T14:30:00Z');
    for (const [timezone, start] of [['UTC', 'DTSTART:20261225T160000Z'], ['Europe/Berlin', 'DTSTART;TZID=Europe/Berlin:20261225T170000']] as const) {
      const moved = event({ timezone, title: 'Later', startDate: at('2026-12-25T16:00:00Z'), endDate: at('2026-12-25T16:30:00Z') });
      const text = serializeCalendarEvent({ ...series, ...withOccurrenceOverride(series, slot, moved) });
      expect(text).toContain('RECURRENCE-ID:20261225T143000Z');
      expect(text).toContain(start);
      expect(overriddenOccurrence(deserializeCalendarEvent(text), slot)).toMatchObject({ title: 'Later', startDate: moved.startDate });
    }
  });
});
