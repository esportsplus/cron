import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import cron from '../src/index';
import type { JobOptions, Store } from '../src/types';


const HOUR = 60 * 60 * 1000;

const NOW = Date.UTC(2026, 0, 15, 12, 30, 0);


let data: Map<string, unknown>,
    delay: number,
    failing: boolean,
    jobs: { stop: () => Promise<void> }[];


async function call() {
    await new Promise<void>((resolve) => setTimeout(resolve, delay));

    if (failing) {
        throw new Error('store is down');
    }
}

// Every call is a separate process with the same store
function start(options: Partial<JobOptions> = {}, atomic = true) {
    let onTick = vi.fn(),
        store: Store = {
            get: async <T>(key: string) => {
                await call();

                return structuredClone(data.get(key)) as T | undefined;
            },
            set: async (key, value) => {
                await call();
                data.set(key, structuredClone(value));
            }
        };

    if (atomic) {
        store.swap = async (key, expected, value) => {
            await call();

            if (!isDeepStrictEqual(data.get(key), expected)) {
                return false;
            }

            data.set(key, structuredClone(value));

            return true;
        };
    }

    let job = cron(() => store).schedule({ catchUp: 'digest', cronTime: '0 * * * *', onTick, start: true, timeZone: 'UTC', ...options });

    jobs.push(job);

    return { job, onTick: (options.onTick ?? onTick) as typeof onTick };
}

async function down(ms: number) {
    await Promise.all(jobs.splice(0).map((job) => job.stop()));
    vi.setSystemTime(Date.now() + ms);
}


beforeEach(() => {
    data = new Map();
    delay = 1;
    failing = false;
    jobs = [];
    vi.useFakeTimers({ now: NOW });
});

afterEach(async () => {
    await down(0);
    vi.restoreAllMocks();
    vi.useRealTimers();
});


describe('catchUp', () => {
    it('does not run on the first start', async () => {
        let { onTick } = start();

        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).not.toHaveBeenCalled();
        expect(data.get('run:digest')).toEqual({ source: '0 * * * *|UTC', time: NOW });

        await vi.advanceTimersByTimeAsync(HOUR);
        expect(onTick).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])('combines missed runs into one, then continues ( swap: %s )', async (atomic) => {
        start({}, atomic);
        await vi.advanceTimersByTimeAsync(HOUR);
        await down(5 * HOUR);

        let { job, onTick } = start({}, atomic);

        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).toHaveBeenCalledTimes(1);
        expect(onTick.mock.contexts[0]).toBe(job);

        await vi.advanceTimersByTimeAsync(HOUR);
        expect(onTick).toHaveBeenCalledTimes(2);

        // Nothing is left for another restart
        await down(1000);

        let again = start({}, atomic);

        await vi.advanceTimersByTimeAsync(1000);
        expect(again.onTick).not.toHaveBeenCalled();
    });

    it('does not run when nothing was missed', async () => {
        start();
        await vi.advanceTimersByTimeAsync(1000);
        await down(10 * 60 * 1000);

        let { onTick } = start();

        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).not.toHaveBeenCalled();
    });

    it('without the option nothing is stored or made up for', async () => {
        start({ catchUp: undefined });
        await vi.advanceTimersByTimeAsync(HOUR);
        await down(5 * HOUR);

        let { onTick } = start({ catchUp: undefined });

        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).not.toHaveBeenCalled();
        expect(data.size).toBe(0);
    });

    it('processes run each time and each missed run once between them', async () => {
        let onTick = vi.fn(),
            options = { onTick };

        start(options);
        start(options);
        start(options);
        await vi.advanceTimersByTimeAsync(3 * HOUR);
        expect(onTick).toHaveBeenCalledTimes(3);

        await down(4 * HOUR);
        start(options);
        start(options);
        start(options);
        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).toHaveBeenCalledTimes(4);
    });

    it('a process that starts during a run does not repeat it', async () => {
        let onTick = vi.fn();

        start({ onTick });
        await vi.advanceTimersByTimeAsync(HOUR / 2 - 1);
        vi.setSystemTime(Date.now() + 2);
        start({ onTick });
        await vi.advanceTimersByTimeAsync(1000);

        expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('a store slower than the first run does not swallow it', async () => {
        delay = 200;
        vi.setSystemTime(NOW + HOUR / 2 - 100);

        let { onTick } = start();

        await vi.advanceTimersByTimeAsync(5000);
        expect(onTick).toHaveBeenCalledTimes(1);
    });

    it('runs a late timer covered are not missed', async () => {
        let first = start();

        await vi.advanceTimersByTimeAsync(1000);
        // The process is asleep
        vi.setSystemTime(NOW + 5 * HOUR);
        await vi.advanceTimersByTimeAsync(HOUR / 2 - 500);
        expect(first.onTick).toHaveBeenCalledTimes(1);
        await down(100);

        let { onTick } = start();

        await vi.advanceTimersByTimeAsync(100);
        expect(onTick).not.toHaveBeenCalled();
    });

    it.each([
        ['expression', { cronTime: '15 * * * *' }],
        ['time zone', { timeZone: 'Asia/Tokyo' }]
    ])('starts over after a change of the %s', async (_, change) => {
        start();
        await vi.advanceTimersByTimeAsync(1000);
        await down(5 * HOUR);

        let { onTick } = start(change);

        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).not.toHaveBeenCalled();
        await down(5 * HOUR);

        let next = start(change);

        await vi.advanceTimersByTimeAsync(1000);
        expect(next.onTick).toHaveBeenCalledTimes(1);
    });

    it('setTime does not make up for times of the new expression', async () => {
        start();
        await vi.advanceTimersByTimeAsync(1000);
        await down(HOUR / 4);

        let { job, onTick } = start();

        await vi.advanceTimersByTimeAsync(1000);
        job.setTime('40 * * * *');
        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).not.toHaveBeenCalled();

        // Past dates are still rejected here
        expect(() => job.setTime(new Date(NOW))).toThrow('in the past');
    });

    it('runOnInit counts as the missed run', async () => {
        start();
        await vi.advanceTimersByTimeAsync(1000);
        await down(5 * HOUR);

        let { onTick } = start({ runOnInit: true });

        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).toHaveBeenCalledTimes(1);
        await down(1000);

        let next = start();

        await vi.advanceTimersByTimeAsync(1000);
        expect(next.onTick).not.toHaveBeenCalled();
    });

    it('makes up for a missed date once', async () => {
        let options = { cronTime: new Date(NOW + HOUR) };

        start(options);
        await vi.advanceTimersByTimeAsync(1000);
        await down(5 * HOUR);

        let missed = start(options);

        expect(missed.job.isActive).toBe(false);
        await vi.advanceTimersByTimeAsync(1000);
        expect(missed.onTick).toHaveBeenCalledTimes(1);
        await down(1000);

        let next = start(options);

        await vi.advanceTimersByTimeAsync(1000);
        expect(next.onTick).not.toHaveBeenCalled();
    });

    it('reports a past date without a record, and rejects an invalid one', async () => {
        let errorHandler = vi.fn<(error: unknown) => void>(),
            { onTick } = start({ cronTime: new Date(NOW - 1), errorHandler });

        await vi.advanceTimersByTimeAsync(1000);
        expect(errorHandler).toHaveBeenCalledTimes(1);
        expect((errorHandler.mock.calls[0][0] as Error).message).toContain('no record');
        expect(onTick).not.toHaveBeenCalled();
        expect(() => start({ cronTime: new Date(NaN) })).toThrow('invalid');
    });

    it('a failing store is reported, its run is made up for on the next start', async () => {
        let errorHandler = vi.fn(),
            { onTick } = start({ errorHandler });

        await vi.advanceTimersByTimeAsync(1000);
        failing = true;
        await vi.advanceTimersByTimeAsync(HOUR / 2);
        expect(errorHandler).toHaveBeenCalledTimes(1);
        expect(onTick).not.toHaveBeenCalled();

        failing = false;
        await down(1000);

        let next = start();

        await vi.advanceTimersByTimeAsync(1000);
        expect(next.onTick).toHaveBeenCalledTimes(1);
    });

    it('a stop before the claim leaves the run to the next start', async () => {
        start();
        await vi.advanceTimersByTimeAsync(1000);
        await down(5 * HOUR);
        delay = 100;

        let { job, onTick } = start();

        await vi.advanceTimersByTimeAsync(50);
        await job.stop();
        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).not.toHaveBeenCalled();

        let next = start();

        await vi.advanceTimersByTimeAsync(1000);
        expect(next.onTick).toHaveBeenCalledTimes(1);
    });

    it('a stop between a timer and its claim leaves the run to the next start', async () => {
        delay = 100;

        let { job, onTick } = start();

        await vi.advanceTimersByTimeAsync(HOUR / 2 + 50);
        await job.stop();
        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).not.toHaveBeenCalled();

        let next = start();

        await vi.advanceTimersByTimeAsync(1000);
        expect(next.onTick).toHaveBeenCalledTimes(1);
    });

    it('another schedule with the same key does not hold back runs', async () => {
        let first = start(),
            second = start({ cronTime: '0 13 * * *' });

        await vi.advanceTimersByTimeAsync(HOUR / 2 + 1000);
        expect(first.onTick).toHaveBeenCalledTimes(1);
        expect(second.onTick).toHaveBeenCalledTimes(1);
    });

    it('stop waits for a claimed run with waitForCompletion', async () => {
        let done = false;

        start();
        await vi.advanceTimersByTimeAsync(1000);
        await down(5 * HOUR);
        delay = 100;

        let { job } = start({
            onTick: async () => {
                // oxlint-disable-next-line standards/no-fixed-sleep -- fake timers, this is how long the run takes
                await new Promise((resolve) => setTimeout(resolve, 500));
                done = true;
            },
            waitForCompletion: true
        });

        // The swap is on its way
        await vi.advanceTimersByTimeAsync(150);

        let stopped = job.stop().then(() => done);

        await vi.advanceTimersByTimeAsync(1000);
        expect(await stopped).toBe(true);
    });

    it('a record from a wrong clock does not hold back runs', async () => {
        data.set('run:digest', { source: '0 * * * *|UTC', time: NOW + 1000 * HOUR });

        let { onTick } = start();

        await vi.advanceTimersByTimeAsync(HOUR);
        expect(onTick).toHaveBeenCalledTimes(1);
        expect((data.get('run:digest') as { time: number }).time).toBeLessThan(NOW + HOUR);
    });

    it('every accepts it', async () => {
        let onTick = vi.fn(),
            store: Store = { get: async (key) => data.get(key) as never, set: async (key, value) => data.set(key, value) },
            { every } = cron(() => store),
            run = () => jobs.push(every('30m', onTick, { catchUp: 'sync' }));

        run();
        await vi.advanceTimersByTimeAsync(1000);
        await down(5 * HOUR);
        run();
        await vi.advanceTimersByTimeAsync(1000);
        expect(onTick).toHaveBeenCalledTimes(1);
        expect(data.has('run:sync')).toBe(true);
    });
});
