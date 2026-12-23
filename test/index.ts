import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDeepStrictEqual } from 'node:util';

import cron from '../src/index';
import Job from '../src/job';
import type { Store } from '../src/types';


const LEASE = 60_000;

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);


let atomic = true;


// Values are copied like a real store does, and every call takes a moment
function setup(initial: Record<string, unknown> = {}) {
    let calls: string[] = [],
        data = new Map<string, unknown>(Object.entries(initial)),
        store: Store = {
            get: async <T>(key: string) => {
                calls.push('get');
                await Promise.resolve();

                return structuredClone(data.get(key)) as T | undefined;
            },
            set: async <T>(key: string, value: T) => {
                calls.push('set');
                await Promise.resolve();
                data.set(key, structuredClone(value));
            }
        };

    if (atomic) {
        store.swap = async (key, expected, value) => {
            calls.push('swap');
            await Promise.resolve();

            if (!isDeepStrictEqual(data.get(key), expected)) {
                return false;
            }

            data.set(key, structuredClone(value));

            return true;
        };
    }

    return { api: cron(() => store), calls, data, store };
}

function sleep(ms: number) {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
}


beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});


describe('api', () => {
    it('creates the store once, eagerly, with the lock field', () => {
        let factory = vi.fn(() => setup().store);

        expect(Object.keys(cron(factory)).sort()).toEqual(['debounce', 'every', 'lock', 'once', 'schedule', 'throttle']);
        expect(factory.mock.calls).toEqual([['@esportsplus/server/cron.lock']]);
    });

    it('schedule returns a Job', () => {
        expect(setup().api.schedule({ cronTime: '@daily', onTick: () => {} })).toBeInstanceOf(Job);
    });
});


describe.each([{ name: 'with swap', value: true }, { name: 'without swap', value: false }])('store $name', ({ value }) => {
    beforeEach(() => {
        atomic = value;
    });


    describe('concurrent callers', () => {
        it('only one of them runs', async () => {
            let { api } = setup(),
                fns = [vi.fn(() => sleep(50)), vi.fn(() => sleep(50)), vi.fn(() => sleep(50))],
                calls: Promise<unknown>[] = [],
                throttled = [api.throttle('key', 1000, fns[2]), api.throttle('key', 1000, fns[2])];

            for (let i = 0; i < 10; i++) {
                calls.push(api.lock('key', fns[0]), api.once('key', fns[1]), throttled[i % 2]());
            }

            await vi.advanceTimersByTimeAsync(100);
            await Promise.all(calls);

            expect(fns.map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1]);
        });

        it('different keys and helpers do not block each other', async () => {
            let { api } = setup(),
                fn = vi.fn(() => sleep(50)),
                calls = [api.lock('a', fn), api.lock('b', fn), api.once('a', fn), api.throttle('a', 1000, fn)()];

            await vi.advanceTimersByTimeAsync(100);
            await Promise.all(calls);

            expect(fn).toHaveBeenCalledTimes(4);
        });
    });


    describe('lock', () => {
        it('returns the result and can be taken again', async () => {
            let { api } = setup();

            await expect(api.lock('key', () => 42)).resolves.toBe(42);
            await expect(api.lock('key', async () => 43, 500)).resolves.toBe(43);
        });

        it('releases and rethrows when fn fails', async () => {
            let { api } = setup(),
                error = new Error('fn');

            await expect(api.lock('key', () => { throw error; })).rejects.toBe(error);
            await expect(api.lock('key', () => Promise.reject(error))).rejects.toBe(error);
            await expect(api.lock('key', () => 'ran')).resolves.toBe('ran');
        });

        it('a late holder does not release the lock of the next one', async () => {
            let { api } = setup(),
                order: string[] = [],
                hold = (name: string, ms: number) => api.lock('key', async () => {
                    order.push(`${name}+`);
                    await sleep(ms);
                    order.push(`${name}-`);
                }, 50),
                a = hold('a', 80);

            await vi.advanceTimersByTimeAsync(60);

            let b = hold('b', 45);

            await vi.advanceTimersByTimeAsync(30);
            await hold('c', 1);
            await vi.advanceTimersByTimeAsync(100);
            await Promise.all([a, b]);

            expect(order).toEqual(['a+', 'b+', 'a-', 'b-']);
        });

        it.each([
            { elapsed: 499, runs: false },
            { elapsed: 500, runs: true }
        ])('a timeout of 500 is taken over after $elapsed ms: $runs', async ({ elapsed, runs }) => {
            let { api } = setup(),
                fn = vi.fn();

            void api.lock('key', () => new Promise(() => {}), 500);
            await vi.advanceTimersByTimeAsync(elapsed);
            await api.lock('key', fn, 500);

            expect(fn).toHaveBeenCalledTimes(runs ? 1 : 0);
        });

        it('without a timeout it is held as long as fn runs', async () => {
            let { api } = setup(),
                fn = vi.fn(),
                long = api.lock('key', () => sleep(LEASE * 10));

            for (let i = 0; i < 9; i++) {
                await vi.advanceTimersByTimeAsync(LEASE);
                await api.lock('key', fn);
            }

            expect(fn).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(LEASE);
            await long;
            expect(vi.getTimerCount()).toBe(0);

            await api.lock('key', fn);
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('without a timeout it frees itself after a crash', async () => {
            let { api, data } = setup(),
                fn = vi.fn();

            void api.lock('key', () => new Promise(() => {}));
            await vi.advanceTimersByTimeAsync(10);

            // The holder is gone, only its record is left
            let after = setup(Object.fromEntries(data)).api;

            vi.clearAllTimers();
            vi.setSystemTime(NOW + LEASE - 1);
            await after.lock('key', fn);
            expect(fn).not.toHaveBeenCalled();
            expect(api).toBeDefined();

            vi.setSystemTime(NOW + LEASE);
            await after.lock('key', fn);
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('stops renewing after losing the key', async () => {
            let { api, data } = setup();

            void api.lock('key', () => new Promise(() => {}));
            await vi.advanceTimersByTimeAsync(10);
            data.delete('lock:key');
            await vi.advanceTimersByTimeAsync(LEASE);

            expect(data.has('lock:key')).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
        });

        it('keeps the outcome of fn when the release fails', async () => {
            let { api, store } = setup(),
                error = new Error('fn'),
                log = vi.spyOn(console, 'error').mockImplementation(() => {}),
                offline = async () => { throw new Error('store'); };

            await expect(api.lock('a', () => { store.get = offline; return 42; })).resolves.toBe(42);
            // oxlint-disable-next-line typescript/unbound-method -- the test store is made of plain functions
            store.get = setup().store.get;
            await expect(api.lock('b', () => { store.get = offline; throw error; })).rejects.toBe(error);

            expect(log.mock.calls.map(([message]) => message as string)).toEqual([
                `@esportsplus/cron: releasing 'lock:a' failed:`,
                `@esportsplus/cron: releasing 'lock:b' failed:`
            ]);
        });

        it('logs a failed renewal and tries again', async () => {
            let { api, store } = setup(),
                fn = vi.fn(),
                // oxlint-disable-next-line typescript/unbound-method -- the test store is made of plain functions
                get = store.get,
                log = vi.spyOn(console, 'error').mockImplementation(() => {}),
                long = api.lock('key', () => sleep(LEASE * 2));

            await vi.advanceTimersByTimeAsync(10);
            store.get = async () => { throw new Error('store'); };
            await vi.advanceTimersByTimeAsync(LEASE / 3);
            store.get = get;
            await vi.advanceTimersByTimeAsync(LEASE);
            await api.lock('key', fn);

            expect(fn).not.toHaveBeenCalled();
            expect(log.mock.calls.map(([message]) => message as string)).toEqual([`@esportsplus/cron: renewing 'lock:key' failed:`]);

            await vi.advanceTimersByTimeAsync(LEASE);
            await long;
        });

        it('rejects without calling fn when the store fails, then recovers', async () => {
            let { api, store } = setup(),
                error = new Error('store'),
                fn = vi.fn(),
                // oxlint-disable-next-line typescript/unbound-method -- the test store is made of plain functions
                get = store.get;

            store.get = () => Promise.reject(error);
            await expect(api.lock('key', fn)).rejects.toBe(error);
            expect(fn).not.toHaveBeenCalled();

            store.get = get;
            await api.lock('key', fn);
            expect(fn).toHaveBeenCalledTimes(1);
        });
    });


    describe('once', () => {
        it('runs once, later calls read the store once', async () => {
            let { api, calls, data } = setup(),
                fn = vi.fn();

            await api.once('key', fn);
            expect(data.get('once:key')).toBe(true);

            calls.length = 0;
            await api.once('key', fn);

            expect(calls).toEqual(['get']);
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('runs again when fn failed or the key was removed', async () => {
            let { api, data } = setup(),
                error = new Error('fn'),
                fn = vi.fn();

            await expect(api.once('key', () => Promise.reject(error))).rejects.toBe(error);
            await api.once('key', fn);
            data.delete('once:key');
            await api.once('key', fn);

            expect(fn).toHaveBeenCalledTimes(2);
        });

        it('runs again when the process died during fn', async () => {
            let { api, data } = setup(),
                fn = vi.fn();

            void api.once('key', () => new Promise(() => {}));
            await vi.advanceTimersByTimeAsync(10);
            vi.clearAllTimers();
            vi.setSystemTime(NOW + LEASE);

            await setup(Object.fromEntries(data)).api.once('key', fn);
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('knows what versions before 0.3 finished', async () => {
            let { api } = setup({ done: true, failed: false, locked: { running: false, updatedAt: NOW } }),
                fn = vi.fn();

            await api.once('done', fn);
            expect(fn).not.toHaveBeenCalled();

            await api.once('failed', fn);
            await api.once('locked', fn);
            expect(fn).toHaveBeenCalledTimes(2);
        });
    });


    describe('throttle', () => {
        it('drops calls inside the window, also from other wrappers', async () => {
            let { api } = setup(),
                fn = vi.fn(),
                run = api.throttle('key', 500, fn);

            await run();
            vi.setSystemTime(NOW + 499);
            await run();
            await api.throttle('key', 500, fn)();
            expect(fn).toHaveBeenCalledTimes(1);

            vi.setSystemTime(NOW + 500);
            await run();
            expect(fn).toHaveBeenCalledTimes(2);
        });

        it('rethrows an fn error and keeps the window open', async () => {
            let { api } = setup(),
                error = new Error('fn'),
                fn = vi.fn(() => { throw error; }),
                run = api.throttle('key', 500, fn);

            await expect(run()).rejects.toBe(error);
            await run();
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('continues the window of versions before 0.3', async () => {
            let { api } = setup({ key: NOW - 400 }),
                fn = vi.fn(),
                run = api.throttle('key', 500, fn);

            await run();
            expect(fn).not.toHaveBeenCalled();

            vi.setSystemTime(NOW + 100);
            await run();
            await run();
            expect(fn).toHaveBeenCalledTimes(1);
        });
    });


    describe('debounce', () => {
        it('collapses calls into one run after the last one', async () => {
            let { api } = setup(),
                fn = vi.fn(),
                run = api.debounce('key', fn, { wait: 100 });

            for (let i = 0; i < 20; i++) {
                expect(run()).toBeUndefined();
                await vi.advanceTimersByTimeAsync(50);
            }

            expect(fn).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(50);
            expect(fn).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(10_000);
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it.each([{ random: 0, wait: 1000 }, { random: 1 - Number.EPSILON, wait: 4999 }])('waits $wait ms if Math.random is $random', async ({ random, wait }) => {
            let { api } = setup(),
                fn = vi.fn();

            vi.spyOn(Math, 'random').mockReturnValue(random);
            api.debounce('key', fn)();

            await vi.advanceTimersByTimeAsync(wait - 1);
            expect(fn).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(fn).toHaveBeenCalledTimes(1);
        });

        it('runs again for a call during a run', async () => {
            let { api } = setup(),
                fn = vi.fn(() => sleep(250)),
                run = api.debounce('key', fn, { wait: 100 });

            run();
            await vi.advanceTimersByTimeAsync(150);
            run();
            await vi.advanceTimersByTimeAsync(1000);

            expect(fn).toHaveBeenCalledTimes(2);
            expect(vi.getTimerCount()).toBe(0);
        });

        it('skips a run while another process has the key, up to the timeout', async () => {
            let held = { 'debounce:key': { owner: 'other', running: true, timeout: LEASE, updatedAt: NOW } },
                fns = [vi.fn(), vi.fn(), vi.fn()];

            setup(held).api.debounce('key', fns[0], { wait: 100 })();
            setup(held).api.debounce('key', fns[1], { timeout: 100, wait: 100 })();
            setup(held).api.debounce('key', fns[2], 500)();
            await vi.advanceTimersByTimeAsync(10_000);

            expect(fns.map((fn) => fn.mock.calls.length)).toEqual([0, 1, 1]);
        });

        it('logs errors and runs again later', async () => {
            let { api } = setup(),
                error = new Error('fn'),
                fn = vi.fn(() => { throw error; }),
                log = vi.spyOn(console, 'error').mockImplementation(() => {}),
                run = api.debounce('key', fn, { wait: 100 });

            run();
            await vi.advanceTimersByTimeAsync(200);
            run();
            await vi.advanceTimersByTimeAsync(200);

            expect(log.mock.calls).toEqual(Array(2).fill([`@esportsplus/cron: debounce('key') failed:`, error]));
        });
    });
});


it('explains a swap which never succeeds', async () => {
    let { api, store } = setup();

    store.swap = async () => false;

    await expect(api.lock('key', () => {})).rejects.toThrow('does it compare values by content?');
});
