import { next, parse, zone } from './schedule';
import type { Schedule, Zone } from './schedule';
import type { JobOptions, RunState } from './types';


// Longest delay setTimeout supports
const DELAY_MAX = 2 ** 31 - 1;

// A recorded time further ahead than this comes from a wrong clock, it must not hold back runs
const SKEW_MAX = 60 * 1000;


type Update = (key: string, fn: (current: unknown) => unknown) => Promise<boolean>;


class Job {
    readonly name?: string;

    private active = false;
    private last: Date | null = null;
    private options: JobOptions;
    private pending = new Set<Promise<void>>();
    private running = new Set<Promise<void>>();
    private schedule: Date | Schedule;
    // Changes on every start and stop, so work for an earlier one can tell
    private session = 0;
    private source: Date | string;
    private timer?: ReturnType<typeof setTimeout>;
    private update?: Update;
    private zone: Zone;


    constructor(options: JobOptions, update?: Update) {
        if (options.timeZone != null && options.utcOffset != null) {
            throw new Error('@esportsplus/cron: use either timeZone or utcOffset');
        }

        this.name = options.name;
        this.options = options;
        this.source = options.cronTime;
        this.schedule = typeof options.cronTime === 'string' ? parse(options.cronTime) : options.cronTime;
        this.update = update;
        this.zone = zone(options.timeZone, options.utcOffset);

        if (options.runOnInit) {
            void this.fireOnTick();
        }

        if (options.start) {
            this.start();
        }
    }


    get cronTime() {
        return this.source;
    }

    get isActive() {
        return this.active;
    }

    get isCallbackRunning() {
        return this.running.size > 0;
    }


    private arm(target: number) {
        this.timer = setTimeout(() => {
            // Timers can fire early, and long waits take several
            if (Date.now() < target) {
                this.arm(target);
                return;
            }

            let now = Date.now();

            if (this.schedule instanceof Date) {
                this.active = false;
            }
            else {
                this.arm( this.nextTime(now) );
            }

            void (this.options.catchUp ? this.track( this.tick(target, now) ) : this.fireOnTick());
        }, Math.min(Math.max(target - Date.now(), 1), DELAY_MAX));

        if (this.options.unrefTimeout) {
            this.timer.unref?.();
        }
    }

    private begin(catchUp: boolean) {
        let now = Date.now(),
            time = this.nextTime(now),
            // Whether a date in the past was missed or already ran is up to the store
            past = catchUp && !!this.options.catchUp && time < now;

        if (!(time >= now) && !past) {
            throw new Error(`@esportsplus/cron: date is invalid or in the past`);
        }

        this.session++;

        if (!past) {
            this.active = true;
            this.arm(time);
        }

        if (this.options.catchUp) {
            void this.track( this.recover(now, catchUp) );
        }
    }

    // Identifies the times a record is about, times of another schedule say nothing about this one
    private fingerprint() {
        let { timeZone, utcOffset } = this.options;

        return `${this.source instanceof Date ? this.source.toISOString() : this.source}|${timeZone ?? utcOffset ?? ''}`;
    }

    private nextTime(after = Date.now()) {
        if (this.schedule instanceof Date) {
            return this.schedule.getTime();
        }

        return next(this.schedule, this.zone, after);
    }

    // Makes up for times since the last recorded one, or starts a record at `now`
    private async recover(now: number, catchUp: boolean) {
        let due = 0,
            session = this.session,
            source = this.fingerprint(),
            state: RunState = { source, time: now },
            unknown = false;

        let claimed = await this.update!(`run:${this.options.catchUp}`, (current) => {
            let record = current as Partial<RunState> | undefined;

            unknown = record?.source !== source;

            if (session !== this.session) {
                return;
            }

            if (unknown) {
                return state;
            }

            due = this.nextTime(record!.time);

            return catchUp && due > record!.time! && due <= now ? state : undefined;
        });

        if (!claimed) {
            return;
        }

        if (unknown) {
            if (this.schedule instanceof Date && this.schedule.getTime() < now) {
                throw new Error(`@esportsplus/cron: date is in the past and has no record of being missed`);
            }

            return;
        }

        // Already covered by `runOnInit`
        if (this.last && this.last.getTime() >= due) {
            return;
        }

        await this.fireOnTick();
    }

    private report(error: unknown) {
        if (this.options.errorHandler) {
            this.options.errorHandler(error);
        }
        else {
            console.error(`@esportsplus/cron: job${this.name ? ` '${this.name}'` : ''} failed:`, error);
        }
    }


    // Runs unless another process has this time already
    private async tick(target: number, now: number) {
        let session = this.session,
            source = this.fingerprint(),
            claimed = await this.update!(`run:${this.options.catchUp}`, (current) => {
                let { source: owner, time } = (current || {}) as Partial<RunState>;

                if (session !== this.session || (owner === source && time! >= target && time! <= now + SKEW_MAX)) {
                    return;
                }

                // Not `target`, a late run also covers the times until now
                return { source, time: now };
            });

        if (claimed) {
            await this.fireOnTick();
        }
    }

    private async track(work: Promise<void>) {
        let task = work.catch((e) => this.report(e));

        this.pending.add(task);

        try {
            await task;
        }
        finally {
            this.pending.delete(task);
        }
    }


    // Runs the job now, resolves once it is done
    async fireOnTick() {
        if (this.options.waitForCompletion && this.running.size) {
            return;
        }

        this.last = new Date();

        let run = (async () => this.options.onTick.call(this))().catch((e) => this.report(e));

        this.running.add(run);

        try {
            await run;
        }
        finally {
            this.running.delete(run);
        }
    }

    lastDate() {
        return this.last;
    }

    nextDate() {
        return new Date( this.nextTime() );
    }

    nextDates(count: number) {
        let dates: Date[] = [],
            time = Date.now();

        for (let i = 0; i < count; i++) {
            time = this.nextTime(time);
            dates.push( new Date(time) );

            if (this.schedule instanceof Date) {
                break;
            }
        }

        return dates;
    }

    setTime(cronTime: Date | string) {
        let active = this.active;

        this.schedule = typeof cronTime === 'string' ? parse(cronTime) : cronTime;
        this.source = cronTime;

        if (active) {
            clearTimeout(this.timer);
            this.active = false;
            this.begin(false);
        }
    }

    start() {
        if (this.active) {
            return;
        }

        this.begin(true);
    }

    // Resolves after `onComplete`, with `waitForCompletion` it also waits for the current run
    async stop() {
        clearTimeout(this.timer);
        this.active = false;
        this.session++;

        if (this.options.waitForCompletion) {
            for (let run of [...this.pending, ...this.running]) {
                await run;
            }
        }

        try {
            await this.options.onComplete?.call(this);
        }
        catch (e) {
            this.report(e);
        }
    }
}


export default Job;
