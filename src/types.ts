import type Job from './job';


type DebounceOptions = {
    // Milliseconds after which another process can take over a run
    timeout?: number;
    // Milliseconds without calls before `fn` runs, random between 1 and 5 seconds by default
    wait?: number;
};

type Interval = `${number}${'s' | 'm' | 'h'}`;

type EveryOptions = Pick<JobOptions, 'catchUp'>;

type JobOptions = {
    // Store key of the last covered time. Runs missed while no process was running are made up for on
    // start, combined into one. Processes which share the key run each time once between them
    catchUp?: string;
    // Expression with 5 or 6 fields, a preset like '@daily', or a date to run once
    cronTime: Date | string;
    errorHandler?: (error: unknown) => void;
    name?: string;
    // Called by `stop`
    onComplete?: (this: Job) => Promise<void> | void;
    onTick: (this: Job) => Promise<void> | void;
    runOnInit?: boolean;
    start?: boolean;
    // IANA name, the system time zone by default
    timeZone?: string;
    // Do not keep the process alive
    unrefTimeout?: boolean;
    // Minutes, instead of a time zone
    utcOffset?: number;
    // Skip a tick while the previous one is running
    waitForCompletion?: boolean;
};

type LockState = { owner?: string, running: boolean, timeout?: number, updatedAt: number };

type RunState = { source: string, time: number };

interface Store {
    get<T>(key: string): Promise<T | undefined>;
    set<T>(key: string, value: T): Promise<unknown>;
    // Atomic: writes `value` only if the key still holds `expected` ( compared by content, undefined
    // if missing ) and returns whether it did. Required to lock across processes.
    swap?<T>(key: string, expected: T | undefined, value: T): Promise<boolean>;
}


export type { DebounceOptions, EveryOptions, Interval, JobOptions, LockState, RunState, Store };
