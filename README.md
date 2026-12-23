# @esportsplus/cron

Cron jobs, and locks that work across processes. No dependencies.

```sh
pnpm add @esportsplus/cron
```

```ts
import cron from '@esportsplus/cron';

let { debounce, every, lock, once, schedule, throttle } = cron(store);

every('5m', () => lock('refresh', refresh));
```


## Store

`cron` takes a function which receives a field name and returns a store:

| Method | |
|---|---|
| `get(key)` | Returns the value, or `undefined` |
| `set(key, value)` | Writes the value |
| `swap(key, expected, value)` | Optional. Writes `value` only if the key still holds `expected`, returns whether it did |

**Without `swap`, two processes can run the same work at the same time.** Calls through the same `cron()` instance are always safe.

`swap` has to be atomic, compare by content and treat `undefined` as a missing key. With Redis:

```ts
import { createClient } from 'redis';

const SWAP = `
    if (redis.call('HGET', KEYS[1], ARGV[1]) or '') ~= ARGV[2] then
        return 0
    end
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
    return 1
`;

let client = createClient();

await client.connect();

let api = cron((field) => ({
    get: async (key) => {
        let value = await client.hGet(field, key);

        return value ? JSON.parse(value) : undefined;
    },
    set: (key, value) => client.hSet(field, key, JSON.stringify(value)),
    swap: async (key, expected, value) => {
        let args = [key, expected === undefined ? '' : JSON.stringify(expected), JSON.stringify(value)];

        return await client.eval(SWAP, { arguments: args, keys: [field] }) === 1;
    }
}));
```

Claims compare timestamps from different machines, so keep their clocks in sync.


## API

### `debounce(key, fn, options?)`

Returns a function. `fn` runs once, `wait` milliseconds after the last call. It is skipped if another process is running it.

| Option | Default | |
|---|---|---|
| `timeout` | | Milliseconds after which another process can take over |
| `wait` | random, 1000 to 5000 | Milliseconds without calls before `fn` runs |

A number is used as `timeout`. Errors are logged. Calls which never pause for `wait` milliseconds keep postponing `fn`.

```ts
let save = debounce('save', write, { wait: 500 });

save();
save(); // write runs once
```

### `every(interval, fn, options?)`

Starts a [job](#jobs) every `1s`-`59s`, `1m`-`59m` or `1h`-`23h`, in the system time zone.

Intervals follow the clock and restart each minute, hour or day: `45m` runs at :00 and :45. Use a divisor of 60 or 24 for even gaps.

```ts
let job = every('15m', sync);

await job.stop();
```

The only option is `catchUp`, see [missed runs](#missed-runs).

### `lock(key, fn, timeout?)`

Runs `fn` and returns its result, or returns `undefined` right away if the key is locked.

- **Without `timeout`** the lock is held as long as `fn` runs. If the process dies it is free after a minute.
- **With `timeout`** others can take over after that many milliseconds, even if `fn` is still running.

```ts
let report = await lock('report', build);
```

The lock is renewed on a timer, which cannot run while `fn` blocks the event loop. After 40 to 60 seconds of blocking another process can take over. Run CPU-heavy work in a worker thread and await its result inside `fn`.

### `once(key, fn)`

Runs `fn` one time, ever. It runs again if it threw or its process died, so `fn` should be safe to repeat.

A call made while another one is running returns without waiting for it.

```ts
await once('migration-12', migrate);
```

### `schedule(options)`

Creates a [job](#jobs).

| Option | |
|---|---|
| `catchUp` | Store key, makes up for [missed runs](#missed-runs) |
| `cronTime` | [Expression](#expressions), or a `Date` to run once |
| `errorHandler` | Receives errors, they are logged by default |
| `name` | Shown in logged errors |
| `onComplete` | Called by `stop` |
| `onTick` | The work |
| `runOnInit` | Also run right away |
| `start` | Start right away, otherwise call `job.start()` |
| `timeZone` | IANA name, the system time zone by default |
| `unrefTimeout` | Do not keep the process alive |
| `utcOffset` | Minutes, instead of `timeZone` |
| `waitForCompletion` | Skip a run while the previous one is running, and let `stop` wait for it |

```ts
schedule({
    cronTime: '0 9 * * mon-fri',
    onTick: () => lock('digest', send),
    start: true,
    timeZone: 'America/New_York'
});
```

### `throttle(key, ms, fn)`

Returns a function which runs `fn` at most once per `ms` milliseconds. Other calls are dropped, also after `fn` threw.

```ts
let refresh = throttle('prices', 60_000, load);

await refresh();
await refresh(); // dropped
```


## Expressions

```
┌──────────── second, 0-59 ( optional, 0 by default )
│ ┌────────── minute, 0-59
│ │ ┌──────── hour, 0-23
│ │ │ ┌────── day of month, 1-31
│ │ │ │ ┌──── month, 1-12 or jan-dec
│ │ │ │ │ ┌── day of week, 0-7 or sun-sat ( 0 and 7 are Sunday )
* * * * * *
```

Fields accept `*`, `5`, `1-5`, `*/10`, `10-30/5`, `5/10` and lists like `1,15,30-40`. If both day fields are restricted, either one has to match.

Presets: `@secondly`, `@minutely`, `@hourly`, `@daily`, `@weekly`, `@weekdays`, `@weekends`, `@monthly`, `@yearly`.

**When clocks change:**

- **Forward:** skipped times run once, right after the change
- **Back:** repeated times run once, unless the expression includes every hour


## Jobs

| Member | |
|---|---|
| `cronTime` | The expression or date |
| `fireOnTick()` | Runs the job now, resolves once it is done |
| `isActive` | Whether it is started |
| `isCallbackRunning` | Whether `onTick` is running |
| `lastDate()` | `Date` of the last run, or `null` |
| `name` | The `name` option |
| `nextDate()` | `Date` of the next run |
| `nextDates(count)` | The next `count` dates |
| `setTime(cronTime)` | Changes the expression or date |
| `start()` | Starts the job |
| `stop()` | Stops the job, resolves after `onComplete` |

Runs missed while the process was asleep or blocked are combined into one. With `waitForCompletion`, do not await `stop()` inside `onTick`: it waits for that same run.


### Missed runs

A run is skipped if no process is up at that time. With `catchUp` it is made up for on the next start:

```ts
schedule({
    catchUp: 'digest',
    cronTime: '0 9 * * *',
    onTick: send,
    start: true
});

every('6h', sync, { catchUp: 'sync' });
```

The value is a key in the store, use a different one for each job.

- **Several missed runs** are combined into one.
- **The first start** only creates the record. So does a start after the expression or time zone changed.
- **Processes which share the key** run each time once between them, not once each. This needs `swap`.
- **A run that fails or dies partway** is not repeated, it counts as done once it starts.
- **If the store fails** the run is skipped and the error is reported. The next start or the next run makes up for it.
- **`setTime`** never makes up for runs.

With a `Date` as `cronTime`, a missed date runs on the next start, once. Later starts do nothing instead of throwing.


## Upgrading from 0.2

- **Update all processes together.** Keys now have a prefix, such as `lock:`, so 0.2 and 0.3 do not see each other's locks. Finished `once` keys and open `throttle` windows are still recognized.
- **Add `swap`** to your store if you run more than one process.
- **`debounce`** now waits for calls to stop. It used to run every call after a random delay.
- **Jobs** no longer come from the `cron` package. Dates are `Date` instead of luxon's `DateTime`, `job.cronTime` is the expression, `setTime` takes an expression or date, and the `context` and `threshold` options are gone.
