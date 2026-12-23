import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import cron from '../src/index';
import Job from '../src/job';
import type { Interval } from '../src/types';


const HOUR = 60 * 60 * 1000;

const MINUTE = 60 * 1000;

const SECOND = 1000;


let api = cron(() => ({
        get: async () => undefined,
        set: async () => undefined
    })),
    jobs: Job[] = [],
    tz = process.env.TZ;


function every(...args: Parameters<typeof api.every>) {
    let job = api.every(...args);

    jobs.push(job);

    return job;
}

async function fires(time: Interval, start: string, duration: number) {
    let dates: string[] = [];

    vi.setSystemTime(new Date(start));
    every(time, () => { dates.push(new Date().toISOString().slice(0, 19) + 'Z'); });

    await vi.advanceTimersByTimeAsync(duration);

    return dates;
}


beforeEach(() => {
    process.env.TZ = 'UTC';
    vi.useFakeTimers();
});

afterEach(() => {
    for (let i = 0, n = jobs.length; i < n; i++) {
        void jobs[i].stop();
    }

    jobs.length = 0;

    if (tz === undefined) {
        delete process.env.TZ;
    }
    else {
        process.env.TZ = tz;
    }

    vi.restoreAllMocks();
    vi.useRealTimers();
});


describe('every', () => {

    describe('intervals', () => {

        it.each([
            ['', `Cron: invalid interval ''`],
            ['1d', `Cron: invalid interval '1d'`],
            ['-1s', `Cron: invalid interval '-1s'`],
            ['1.5h', `Cron: invalid interval '1.5h'`],
            [' 1s', `Cron: invalid interval ' 1s'`],
            ['1S', `Cron: invalid interval '1S'`],
            ['0s', 'Cron: seconds interval must be 1-59, got 0'],
            ['60s', 'Cron: seconds interval must be 1-59, got 60'],
            ['0m', 'Cron: minutes interval must be 1-59, got 0'],
            ['60m', 'Cron: minutes interval must be 1-59, got 60'],
            ['0h', 'Cron: hours interval must be 1-23, got 0'],
            ['24h', 'Cron: hours interval must be 1-23, got 24']
        ])('%j throws', (time, message) => {
            expect(() => every(time as Interval, () => {})).toThrow(new Error(message));
            expect(vi.getTimerCount()).toBe(0);
        });

        it.each([
            ['1s', '*/1 * * * * *'],
            ['59s', '*/59 * * * * *'],
            ['1m', '0 */1 * * * *'],
            ['59m', '0 */59 * * * *'],
            ['1h', '0 0 */1 * * *'],
            ['23h', '0 0 */23 * * *'],
            ['007s', '*/7 * * * * *']
        ])('%j uses cron expression %j', (time, source) => {
            expect(every(time as Interval, () => {}).cronTime).toBe(source);
        });

    });


    describe('job', () => {

        it('is a started Job in the system time zone', () => {
            process.env.TZ = 'America/New_York';
            vi.setSystemTime(new Date('2026-01-15T12:30:00Z'));

            let job = every('12h', () => {});

            expect(job).toBeInstanceOf(Job);
            expect(job.isActive).toBe(true);
            expect(job.nextDate()).toEqual(new Date('2026-01-15T17:00:00Z'));
            expect(vi.getTimerCount()).toBe(1);
        });

        it('changing one job leaves another with the same interval alone', async () => {
            let a = vi.fn(),
                b = vi.fn(),
                job = every('10s', a);

            vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
            every('10s', b);
            job.setTime('0 0 0 1 1 *');

            await vi.advanceTimersByTimeAsync(MINUTE);

            expect(a).not.toHaveBeenCalled();
            expect(b).toHaveBeenCalledTimes(6);
        });

        it('stop() ends the ticks and start() resumes them', async () => {
            let fn = vi.fn();

            vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));

            let job = every('1s', fn);

            await vi.advanceTimersByTimeAsync(3 * SECOND);
            void job.stop();
            await vi.advanceTimersByTimeAsync(3 * SECOND);

            expect(fn).toHaveBeenCalledTimes(3);

            job.start();
            await vi.advanceTimersByTimeAsync(3 * SECOND);

            expect(fn).toHaveBeenCalledTimes(6);
        });

        it('calls fn with the job as this and does not wait for the previous call', async () => {
            let contexts: unknown[] = [];

            vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));

            let job = every('1s', function (this: unknown) {
                    contexts.push(this);

                    return new Promise<void>(() => {});
                });

            await vi.advanceTimersByTimeAsync(3 * SECOND);

            expect(contexts).toEqual([job, job, job]);
        });

        it('logs sync and async fn errors and keeps ticking', async () => {
            let error = new Error('fn'),
                log = vi.spyOn(console, 'error').mockImplementation(() => {});

            vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
            every('1s', () => { throw error; });
            every('1s', () => Promise.reject(error));

            await vi.advanceTimersByTimeAsync(2 * SECOND);

            expect(log.mock.calls).toEqual(Array(4).fill(['@esportsplus/cron: job failed:', error]));
        });

    });


    describe('fire times', () => {

        it('aligns to the wall clock instead of the start time', async () => {
            expect(await fires('15s', '2026-01-15T12:00:07.250Z', MINUTE)).toEqual([
                '2026-01-15T12:00:15Z',
                '2026-01-15T12:00:30Z',
                '2026-01-15T12:00:45Z',
                '2026-01-15T12:01:00Z'
            ]);
        });

        it('does not fire at once when started on a boundary', async () => {
            expect(await fires('1m', '2026-01-15T12:00:00Z', 2 * MINUTE)).toEqual([
                '2026-01-15T12:01:00Z',
                '2026-01-15T12:02:00Z'
            ]);
        });

        it('restarts a seconds step each minute', async () => {
            expect(await fires('25s', '2026-01-15T12:00:00Z', 2 * MINUTE)).toEqual([
                '2026-01-15T12:00:25Z',
                '2026-01-15T12:00:50Z',
                '2026-01-15T12:01:00Z',
                '2026-01-15T12:01:25Z',
                '2026-01-15T12:01:50Z',
                '2026-01-15T12:02:00Z'
            ]);
        });

        it('restarts a minutes step each hour', async () => {
            expect(await fires('45m', '2026-01-15T12:00:00Z', 2 * HOUR)).toEqual([
                '2026-01-15T12:45:00Z',
                '2026-01-15T13:00:00Z',
                '2026-01-15T13:45:00Z',
                '2026-01-15T14:00:00Z'
            ]);
        });

        it('restarts an hours step each day', async () => {
            expect(await fires('7h', '2026-02-28T12:00:00Z', 24 * HOUR)).toEqual([
                '2026-02-28T14:00:00Z',
                '2026-02-28T21:00:00Z',
                '2026-03-01T00:00:00Z',
                '2026-03-01T07:00:00Z'
            ]);
        });

        it('uses local hours in a half-hour time zone', async () => {
            process.env.TZ = 'Asia/Kolkata';

            expect(await fires('12h', '2026-01-15T12:00:00Z', 24 * HOUR)).toEqual([
                '2026-01-15T18:30:00Z',
                '2026-01-16T06:30:00Z'
            ]);
        });

        it('fires at the end of the gap when clocks go forward', async () => {
            process.env.TZ = 'America/New_York';

            expect(await fires('2h', '2026-03-08T04:30:00Z', 6 * HOUR)).toEqual([
                '2026-03-08T05:00:00Z',
                '2026-03-08T07:00:00Z',
                '2026-03-08T08:00:00Z',
                '2026-03-08T10:00:00Z'
            ]);
        });

        it('fires in both repeated hours when clocks go back', async () => {
            process.env.TZ = 'America/New_York';

            expect(await fires('1h', '2026-11-01T03:30:00Z', 5 * HOUR)).toEqual([
                '2026-11-01T04:00:00Z',
                '2026-11-01T05:00:00Z',
                '2026-11-01T06:00:00Z',
                '2026-11-01T07:00:00Z',
                '2026-11-01T08:00:00Z'
            ]);
        });

        it('keeps to its own hours when clocks go back', async () => {
            process.env.TZ = 'America/New_York';

            expect(await fires('2h', '2026-11-01T03:30:00Z', 6 * HOUR)).toEqual([
                '2026-11-01T04:00:00Z',
                '2026-11-01T07:00:00Z',
                '2026-11-01T09:00:00Z'
            ]);
        });

    });

});
