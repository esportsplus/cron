import Job from './job';
import keys from './keys';
import type { DebounceOptions, EveryOptions, Interval, JobOptions, Store } from './types';


const INTERVAL_RE = /^(\d+)(s|m|h)$/;

const UNITS = {
    h: { cron: (n: number) => `0 0 */${n} * * *`, max: 23, name: 'hours' },
    m: { cron: (n: number) => `0 */${n} * * * *`, max: 59, name: 'minutes' },
    s: { cron: (n: number) => `*/${n} * * * * *`, max: 59, name: 'seconds' }
};

const WAIT_MAX = 5 * 1000;

const WAIT_MIN = 1000;


export default (factory: (field: string) => Store) => {
    let store = factory('@esportsplus/server/cron.lock'),
        { claim, update } = keys(store);

    // Versions before 0.3 did not prefix keys. Without this, work they finished would run again
    async function legacy(key: string, type: 'boolean' | 'number') {
        let value = await store.get(key);

        return typeof value === type ? value : undefined;
    }

    return {
        debounce: (key: string, fn: (() => Promise<void> | void), options: DebounceOptions | number = {}) => {
            let { timeout, wait } = typeof options === 'number' ? { timeout: options } as DebounceOptions : options,
                running = false,
                timer: ReturnType<typeof setTimeout> | undefined;

            function schedule() {
                clearTimeout(timer);
                timer = setTimeout(() => void run(), wait ?? Math.floor(Math.random() * (WAIT_MAX - WAIT_MIN)) + WAIT_MIN);
            }

            async function run() {
                // Called again during a run, which may have missed the latest changes
                if (running) {
                    schedule();
                    return;
                }

                running = true;

                try {
                    let claimed = await claim(`debounce:${key}`, { timeout });

                    if (!claimed) {
                        return;
                    }

                    try {
                        await fn();
                    }
                    finally {
                        await claimed.release();
                    }
                }
                catch (e) {
                    console.error(`@esportsplus/cron: debounce('${key}') failed:`, e);
                }
                finally {
                    running = false;
                }
            }

            return schedule;
        },
        every: (time: Interval, fn: () => Promise<void> | void, { catchUp }: EveryOptions = {}) => {
            let match = INTERVAL_RE.exec(time);

            if (!match) {
                throw new Error(`Cron: invalid interval '${time}'`);
            }

            let n = parseInt(match[1], 10),
                { cron, max, name } = UNITS[match[2] as keyof typeof UNITS];

            if (n < 1 || n > max) {
                throw new Error(`Cron: ${name} interval must be 1-${max}, got ${n}`);
            }

            return new Job({ catchUp, cronTime: cron(n), onTick: fn, start: true }, update);
        },
        lock: async <T>(key: string, fn: () => Promise<T> | T, timeout?: number): Promise<T | undefined> => {
            let claimed = await claim(`lock:${key}`, { timeout });

            if (!claimed) {
                return;
            }

            try {
                return await fn();
            }
            finally {
                await claimed.release();
            }
        },
        once: async (key: string, fn: () => Promise<void> | void) => {
            let done = await store.get(`once:${key}`) ?? await legacy(key, 'boolean');

            if (done === true) {
                return;
            }

            let claimed = await claim(`once:${key}`, { declined: (current) => current === true });

            if (!claimed) {
                return;
            }

            try {
                await fn();
            }
            catch (e) {
                await claimed.release();
                throw e;
            }

            await claimed.release(true);
        },
        schedule: (options: JobOptions) => new Job(options, update),
        throttle: (key: string, ms: number, fn: () => Promise<void> | void) => {
            let migrated = false,
                previous: unknown;

            return async () => {
                if (!migrated) {
                    previous = await legacy(key, 'number');
                    migrated = true;
                }

                let claimed = await update(`throttle:${key}`, (current) => {
                    let last = (current ?? previous) as number | undefined;

                    return last && last + ms > Date.now() ? undefined : Date.now();
                });

                if (claimed) {
                    await fn();
                }
            };
        }
    };
};
export type { DebounceOptions, EveryOptions, Interval, Job, JobOptions, Store };
