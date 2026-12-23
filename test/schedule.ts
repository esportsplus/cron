import { describe, expect, it } from 'vitest';

import { next, parse, zone } from '../src/schedule';


function times(expression: string, after: string, count: number, timeZone = 'UTC') {
    let results: string[] = [],
        schedule = parse(expression),
        time = Date.parse(after);

    for (let i = 0; i < count; i++) {
        time = next(schedule, zone(timeZone), time);
        results.push(new Date(time).toISOString().slice(0, 19) + 'Z');
    }

    return results;
}


describe('parse', () => {
    it.each([
        ['', 'expected 5 or 6 fields'],
        ['* * * *', 'expected 5 or 6 fields'],
        ['* * * * * * *', 'expected 5 or 6 fields'],
        ['nope', `'nope' is unknown`],
        ['0 0 * * monday', `'monday' is unknown`],
        ['60 * * * *', `'60' is out of range for minute, use 0-59`],
        ['* 24 * * *', `'24' is out of range for hour, use 0-23`],
        ['* * 0 * *', `'0' is out of range for day of month, use 1-31`],
        ['* * * 13 *', `'13' is out of range for month, use 1-12`],
        ['* * * * 8', `'8' is out of range for day of week, use 0-7`],
        ['30-10 * * * *', `'30-10' is out of range for minute, use 0-59`],
        ['*/0 * * * *', `'*/0' is out of range for minute, use 0-59`],
        ['1, * * * *', `'' is not a valid minute`],
        ['1* * * * *', `'1*' is not a valid minute`],
        ['-1 * * * *', `'-1' is not a valid minute`]
    ])('%j throws', (expression, message) => {
        expect(() => parse(expression)).toThrow(`@esportsplus/cron: invalid expression '${expression}', ${message}`);
    });

    it('throws when no date can match', () => {
        expect(() => times('0 0 30 2 *', '2026-01-01T00:00:00Z', 1)).toThrow('never matches a date');
    });
});


describe('next', () => {
    it.each([
        ['*/20 * * * *', ['2026-01-15T12:40:00Z', '2026-01-15T13:00:00Z', '2026-01-15T13:20:00Z']],
        ['10,50 30 12-13 * * *', ['2026-01-15T12:30:10Z', '2026-01-15T12:30:50Z', '2026-01-15T13:30:10Z']],
        ['0 0 31 * *', ['2026-01-31T00:00:00Z', '2026-03-31T00:00:00Z', '2026-05-31T00:00:00Z']],
        ['0 0 29 2 *', ['2028-02-29T00:00:00Z', '2032-02-29T00:00:00Z', '2036-02-29T00:00:00Z']],
        ['0 9 * * MON-fri', ['2026-01-16T09:00:00Z', '2026-01-19T09:00:00Z', '2026-01-20T09:00:00Z']],
        ['0 0 * * 7', ['2026-01-18T00:00:00Z', '2026-01-25T00:00:00Z', '2026-02-01T00:00:00Z']],
        ['0 0 20 * sun', ['2026-01-18T00:00:00Z', '2026-01-20T00:00:00Z', '2026-01-25T00:00:00Z']],
        ['0 0 1 nov/1 *', ['2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', '2027-11-01T00:00:00Z']],
        ['5/25 * * * *', ['2026-01-15T12:30:00Z', '2026-01-15T12:55:00Z', '2026-01-15T13:05:00Z']],
        ['@weekdays', ['2026-01-16T00:00:00Z', '2026-01-19T00:00:00Z', '2026-01-20T00:00:00Z']],
        ['@yearly', ['2027-01-01T00:00:00Z', '2028-01-01T00:00:00Z', '2029-01-01T00:00:00Z']]
    ])('%s', (expression, expected) => {
        expect(times(expression, '2026-01-15T12:29:30.500Z', 3)).toEqual(expected);
    });

    it('returns a later second when it starts on a match', () => {
        expect(times('* * * * * *', '2026-01-15T12:00:00.000Z', 1)).toEqual(['2026-01-15T12:00:01Z']);
        expect(times('* * * * * *', '2026-01-15T12:00:00.999Z', 1)).toEqual(['2026-01-15T12:00:01Z']);
    });

    it('uses the offset at the time of the match', () => {
        expect(times('0 12 1 1,7 *', '2026-01-15T00:00:00Z', 2, 'America/New_York')).toEqual(['2026-07-01T16:00:00Z', '2027-01-01T17:00:00Z']);
        expect(times('0 0 * * *', '2026-01-15T00:00:00Z', 1, 'Asia/Kolkata')).toEqual(['2026-01-15T18:30:00Z']);
    });

    it('runs skipped times once, right after clocks go forward', () => {
        // 02:00 to 03:00 does not exist
        expect(times('10,40 2 * * *', '2026-03-07T12:00:00Z', 3, 'America/New_York')).toEqual(['2026-03-08T07:00:00Z', '2026-03-09T06:10:00Z', '2026-03-09T06:40:00Z']);
    });

    it('runs repeated times once when clocks go back', () => {
        // 01:00 to 02:00 happens twice
        for (let after of ['2026-02-01T12:00:00Z', '2026-10-31T12:00:00Z']) {
            expect(times('30 1 1 11,12 *', after, 2, 'America/New_York')).toEqual(['2026-11-01T05:30:00Z', '2026-12-01T06:30:00Z']);
        }

        // Started during the second pass
        expect(times('30 1 * * *', '2026-11-01T06:10:00Z', 1, 'America/New_York')).toEqual(['2026-11-02T06:30:00Z']);
    });

    it('runs repeated times twice if it runs every hour', () => {
        expect(times('30 * * * *', '2026-11-01T05:00:00Z', 3, 'America/New_York')).toEqual(['2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z', '2026-11-01T07:30:00Z']);
    });
});


describe('zone', () => {
    it('reads offsets', () => {
        let winter = Date.UTC(2026, 0, 1);

        expect(zone('UTC')(winter)).toBe(0);
        expect(zone('America/St_Johns')(winter)).toBe(-3.5 * 3600_000);
        expect(zone('Asia/Kathmandu')(winter)).toBe(5.75 * 3600_000);
        expect(zone(undefined, -90)(winter)).toBe(-90 * 60_000);
        expect(zone()(winter)).toBe(-new Date(winter).getTimezoneOffset() * 60_000);
        expect(zone('Asia/Tokyo', null)(winter)).toBe(9 * 3600_000);
    });

    it('rejects unknown names', () => {
        expect(() => zone('Mars/Base')).toThrow(RangeError);
    });
});
