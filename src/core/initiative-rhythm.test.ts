import { describe, expect, it } from 'vitest';
import { configureInitiativeRhythm, nextInitiativeSlot, readLegacyInitiativeRule } from './initiative-rhythm';

const ROME = 'Europe/Rome';
const BASE = readLegacyInitiativeRule('30 10 * * 1-5');

function slot(after: string, schedule = BASE, zone = ROME): string | undefined {
    return nextInitiativeSlot(
        { rhythm: {}, legacy: schedule, timeZone: zone, ordinaryTimeZone: zone },
        new Date(after)
    )?.at.toISOString();
}

describe('initiative rhythm', () => {
    it('matches the old weekdays at 10:30 in the space timezone and accepts custom weekday expressions', () => {
        expect(slot('2026-12-03T09:29:59Z')).toBe('2026-12-03T09:30:00.000Z');
        expect(slot('2026-12-04T09:30:00Z')).toBe('2026-12-07T09:30:00.000Z');
        expect(slot('2026-12-03T09:29:59Z', BASE, 'America/New_York')).toBe('2026-12-03T15:30:00.000Z');

        const custom = readLegacyInitiativeRule('15 8,17 * * TUE,THU');
        expect(slot('2026-12-03T07:15:00Z', custom)).toBe('2026-12-03T16:15:00.000Z');
        expect(slot('2026-12-03T16:15:00Z', custom)).toBe('2026-12-08T07:15:00.000Z');
        const configured = configureInitiativeRhythm(
            {},
            custom,
            { base_times_local: ['09:00'] },
            ROME,
            new Date('2026-12-04')
        );
        expect(configured.base).toEqual({ times_local: ['09:00'], weekdays: ['tue', 'thu'] });
    });

    it('skips a missing spring minute and uses only the first occurrence of a repeated autumn minute', () => {
        const sunday = readLegacyInitiativeRule('30 2 * * 0');
        expect(slot('2026-03-29T00:00:00Z', sunday)).toBe('2026-04-05T00:30:00.000Z');
        expect(slot('2026-10-25T00:00:00Z', sunday)).toBe('2026-10-25T00:30:00.000Z');
        expect(slot('2026-10-25T00:31:00Z', sunday)).toBe('2026-11-01T01:30:00.000Z');
        expect(slot('2026-10-25T01:20:00Z', sunday)).toBe('2026-11-01T01:30:00.000Z');
    });

    it('validates the local inclusive end date and requires a complete hourly window', () => {
        const now = new Date('2026-12-03T23:15:00Z'); // Friday in Rome.
        expect(() =>
            configureInitiativeRhythm(
                {},
                BASE,
                { override: { until_date: '2026-12-03', times_local: ['20:00'] } },
                ROME,
                now
            )
        ).toThrow('end today or on a future');
        expect(() =>
            configureInitiativeRhythm(
                {},
                BASE,
                { override: { until_date: '2027-02-29', times_local: ['20:00'] } },
                ROME,
                now
            )
        ).toThrow('valid local end date');
        expect(() =>
            configureInitiativeRhythm(
                {},
                BASE,
                { override: { until_date: '2026-12-04', hourly_start_local: '09:00' } },
                ROME,
                now
            )
        ).toThrow('hourly window');
    });

    it('determines override expiry in the space timezone even when the ordinary slot uses a different date', () => {
        const now = new Date('2026-12-04T20:00:00Z');
        const legacy = readLegacyInitiativeRule('30 0 * * *');
        const rhythm = configureInitiativeRhythm(
            {},
            legacy,
            { override: { times_local: ['23:45'], until_date: '2026-12-04' } },
            'UTC',
            now
        );
        const schedule = { rhythm, legacy, timeZone: 'UTC', ordinaryTimeZone: ROME };
        expect(nextInitiativeSlot(schedule, now)).toEqual({
            at: new Date('2026-12-04T23:45:00Z'),
            kind: 'override',
            schedule: {
                rule: 'Temporary rhythm: 23:45 on mon, tue, wed, thu, fri, sat, sun through 2026-12-04 (inclusive).',
                timeZone: 'UTC',
            },
        });
        const ordinary = nextInitiativeSlot(schedule, now, true);
        expect(ordinary?.at.toISOString()).toBe('2026-12-05T23:30:00.000Z');
        expect(ordinary?.schedule.timeZone).toBe(ROME);
        expect(nextInitiativeSlot(schedule, new Date('2026-12-04T23:50:00Z'))).toEqual(ordinary);
    });

    it('extends an active rhythm from its local expiry and rejects ambiguous or expired extensions', () => {
        const now = new Date('2026-03-27T23:30:00Z');
        const rhythm = configureInitiativeRhythm(
            {},
            BASE,
            { override: { times_local: ['15:00'], weekdays: ['sat'], until_date: '2026-03-28' } },
            ROME,
            now
        );
        expect(configureInitiativeRhythm(rhythm, BASE, { extend_override_days: 7 }, ROME, now).override).toEqual({
            times_local: ['15:00'],
            weekdays: ['sat'],
            until_date: '2026-04-04',
        });
        expect(() =>
            configureInitiativeRhythm(rhythm, BASE, { extend_override_days: 7, clear_override: true }, ROME, now)
        ).toThrow('Choose one change');
        expect(() =>
            configureInitiativeRhythm(rhythm, BASE, { extend_override_days: 7 }, ROME, new Date('2026-03-28T23:00:00Z'))
        ).toThrow('no active temporary rhythm');
    });
});
