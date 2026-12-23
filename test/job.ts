import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Job from '../src/job';


const DAY = 24 * 60 * 60 * 1000;

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);


beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});


describe('job', () => {
    it('is stopped unless start is set', () => {
        expect(new Job({ cronTime: '@daily', onTick: () => {} }).isActive).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('starts once', async () => {
        let onTick = vi.fn(),
            job = new Job({ cronTime: '* * * * * *', onTick, start: true });

        job.start();
        await vi.advanceTimersByTimeAsync(3000);

        expect(onTick).toHaveBeenCalledTimes(3);
        await job.stop();
    });

    it('rejects a time zone together with an offset', () => {
        expect(() => new Job({ cronTime: '@daily', onTick: () => {}, timeZone: 'UTC', utcOffset: 0 })).toThrow('either timeZone or utcOffset');
    });

    it('lists dates in its time zone', () => {
        let job = new Job({ cronTime: '@daily', onTick: () => {}, timeZone: 'Asia/Tokyo' });

        expect(job.nextDate().getTime()).toBe(Date.UTC(2026, 0, 15, 15));
        expect(job.nextDates(2).map((date) => date.getTime())).toEqual([Date.UTC(2026, 0, 15, 15), Date.UTC(2026, 0, 16, 15)]);
        expect(job.nextDates(0)).toEqual([]);
        expect(new Job({ cronTime: '@daily', onTick: () => {}, utcOffset: -90 }).nextDate().getTime()).toBe(Date.UTC(2026, 0, 16, 1, 30));
    });

    it('waits longer than one timer can', async () => {
        let onTick = vi.fn(),
            job = new Job({ cronTime: '0 0 1 6 *', onTick, start: true, timeZone: 'UTC' });

        await vi.advanceTimersByTimeAsync(Date.UTC(2026, 5, 1) - NOW - 1);
        expect(onTick).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(onTick).toHaveBeenCalledTimes(1);
        await job.stop();
    });

    it('does not run a time twice when its timer is early', async () => {
        let onTick = vi.fn(),
            job = new Job({ cronTime: '* * * * *', onTick, start: true });

        // The clock is set back while it waits
        vi.setSystemTime(NOW - 5000);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(onTick).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5000);
        expect(onTick).toHaveBeenCalledTimes(1);
        await job.stop();
    });

    it('runs once after a pause, then continues from now', async () => {
        let onTick = vi.fn(),
            job = new Job({ cronTime: '* * * * *', onTick, start: true });

        vi.setSystemTime(NOW + DAY);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(onTick).toHaveBeenCalledTimes(1);
        expect(job.nextDate().getTime()).toBe(NOW + DAY + 120_000);
        await job.stop();
    });

    it('runs a date once', async () => {
        let onTick = vi.fn(),
            job = new Job({ cronTime: new Date(NOW + 500), onTick, start: true });

        expect(job.nextDates(3)).toEqual([new Date(NOW + 500)]);
        await vi.advanceTimersByTimeAsync(5000);

        expect(onTick).toHaveBeenCalledTimes(1);
        expect(job.isActive).toBe(false);
        expect(() => job.start()).toThrow('in the past');
        expect(() => new Job({ cronTime: new Date(NaN), onTick, start: true })).toThrow('invalid');
    });

    it('keeps the process alive unless unrefTimeout is set', () => {
        let timers = vi.spyOn(globalThis, 'setTimeout');

        new Job({ cronTime: '@daily', onTick: () => {}, start: true });
        new Job({ cronTime: '@daily', onTick: () => {}, start: true, unrefTimeout: true });

        expect(timers.mock.results.map(({ value }) => (value as NodeJS.Timeout).hasRef())).toEqual([true, false]);
    });

    it('runs at once with runOnInit', async () => {
        let onTick = vi.fn(),
            job = new Job({ cronTime: '@daily', name: 'midnight', onTick, runOnInit: true });

        expect(onTick).toHaveBeenCalledTimes(1);
        expect(job.lastDate()).toEqual(new Date(NOW));
        expect(job.name).toBe('midnight');
    });

    it('skips ticks and stops after the current run with waitForCompletion', async () => {
        let order: string[] = [],
            job = new Job({
                cronTime: '* * * * * *',
                onComplete: () => { order.push('complete'); },
                onTick: async () => {
                    order.push('start');
                    // oxlint-disable-next-line standards/no-fixed-sleep -- fake timers, this is how long the run takes
                    await new Promise((resolve) => setTimeout(resolve, 2500));
                    order.push('end');
                },
                start: true,
                waitForCompletion: true
            });

        await vi.advanceTimersByTimeAsync(3200);
        expect(job.isCallbackRunning).toBe(true);
        expect(order).toEqual(['start']);

        let stopped = job.stop();

        await vi.advanceTimersByTimeAsync(5000);
        await stopped;

        expect(order).toEqual(['start', 'end', 'complete']);
        expect(job.isCallbackRunning).toBe(false);
    });

    it('sends errors to errorHandler, or logs them with its name', async () => {
        let error = new Error('failed'),
            errorHandler = vi.fn(),
            log = vi.spyOn(console, 'error').mockImplementation(() => {});

        await new Job({ cronTime: '@daily', errorHandler, onTick: () => { throw error; } }).fireOnTick();
        expect(errorHandler.mock.calls).toEqual([[error]]);
        expect(log).not.toHaveBeenCalled();

        let job = new Job({ cronTime: '@daily', name: 'report', onComplete: () => { throw error; }, onTick: () => Promise.reject(error) });

        await job.fireOnTick();
        await job.stop();
        expect(log.mock.calls).toEqual(Array(2).fill([`@esportsplus/cron: job 'report' failed:`, error]));
    });

    it('keeps running when setTime changes the expression', async () => {
        let onTick = vi.fn(),
            job = new Job({ cronTime: '@daily', onTick, start: true });

        expect(() => job.setTime('nope')).toThrow('unknown');
        expect(job.cronTime).toBe('@daily');

        job.setTime('*/10 * * * * *');
        await vi.advanceTimersByTimeAsync(30_000);

        expect(onTick).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(1);
        await job.stop();
        expect(vi.getTimerCount()).toBe(0);
    });
});
