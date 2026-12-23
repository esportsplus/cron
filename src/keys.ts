import type { LockState, Store } from './types';


// Holders without a timeout renew their claim this often, and lose it this long after a crash
const LEASE = 60 * 1000;

const RENEW = LEASE / 3;

const SWAP_ATTEMPTS = 25;


type Claim = {
    release: (value?: unknown) => Promise<void>;
};


function isHeld(state: unknown, timeout?: number): boolean {
    let { running, timeout: lease, updatedAt } = (state || {}) as Partial<LockState>;

    return !!running && updatedAt! + (timeout || lease || Infinity) > Date.now();
}


export default (store: Store) => {
    let queues = new Map<string, Promise<unknown>>();

    // Without `swap` the calls of this process take turns, other processes can still interfere
    async function queue<T>(key: string, fn: () => Promise<T>): Promise<T> {
        let task = (queues.get(key) ?? Promise.resolve()).then(fn),
            settled = task.catch(() => {});

        queues.set(key, settled);

        try {
            return await task;
        }
        finally {
            if (queues.get(key) === settled) {
                queues.delete(key);
            }
        }
    }

    // Replaces a value based on the current one. Returns false if `fn` declined with undefined
    async function update(key: string, fn: (current: unknown) => unknown): Promise<boolean> {
        if (!store.swap) {
            return queue(key, async () => {
                let value = fn( await store.get(key) );

                if (value === undefined) {
                    return false;
                }

                await store.set(key, value);

                return true;
            });
        }

        // Another caller changed the key when a swap fails, look at what it wrote
        for (let i = 0; i < SWAP_ATTEMPTS; i++) {
            let current = await store.get(key),
                value = fn(current);

            if (value === undefined) {
                return false;
            }

            if (await store.swap(key, current ?? undefined, value)) {
                return true;
            }
        }

        throw new Error(`@esportsplus/cron: store.swap('${key}') failed ${SWAP_ATTEMPTS} times, does it compare values by content?`);
    }

    /**
     * Marks a key as running, undefined if another caller has it.
     *
     * With a timeout others take over once it ends. Without one the claim is renewed until it is
     * released, so it only ends early if this process dies.
     */
    async function claim(key: string, options: { declined?: (current: unknown) => boolean, timeout?: number } = {}): Promise<Claim | undefined> {
        let owner = crypto.randomUUID(),
            timeout = options.timeout || undefined,
            state = (): LockState => ({ owner, running: true, timeout: timeout ?? LEASE, updatedAt: Date.now() }),
            owned = (value: () => unknown) => update(key, (current) => {
                return (current as LockState | undefined)?.owner === owner ? value() : undefined;
            }),
            claimed = await update(key, (current) => {
                return options.declined?.(current) || isHeld(current, timeout) ? undefined : state();
            });

        if (!claimed) {
            return;
        }

        let timer: ReturnType<typeof setInterval> | undefined;

        async function renew() {
            try {
                if (!await owned(state)) {
                    clearInterval(timer);
                }
            }
            catch (e) {
                console.error(`@esportsplus/cron: renewing '${key}' failed:`, e);
            }
        }

        if (!timeout) {
            timer = setInterval(() => void renew(), RENEW);
            timer.unref?.();
        }

        return {
            // The work is done at this point, a failing store must not replace its result
            release: async (value) => {
                clearInterval(timer);

                try {
                    await owned(() => value ?? { running: false, updatedAt: Date.now() });
                }
                catch (e) {
                    console.error(`@esportsplus/cron: releasing '${key}' failed:`, e);
                }
            }
        };
    }

    return { claim, update };
};
