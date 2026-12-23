type Schedule = {
    days: Uint8Array;
    everyDay: boolean;
    everyHour: boolean;
    everyWeekday: boolean;
    hours: Uint8Array;
    minutes: Uint8Array;
    months: Uint8Array;
    seconds: Uint8Array;
    weekdays: Uint8Array;
};

type Zone = (timestamp: number) => number;


const ALIASES: Record<string, number> = {
    apr: 4, aug: 8, dec: 12, feb: 2, jan: 1, jul: 7, jun: 6, mar: 3, may: 5, nov: 11, oct: 10, sep: 9,
    fri: 5, mon: 1, sat: 6, sun: 0, thu: 4, tue: 2, wed: 3
};

const DAY = 24 * 60 * 60 * 1000;

const FIELDS = [
    { max: 59, min: 0, name: 'second' },
    { max: 59, min: 0, name: 'minute' },
    { max: 23, min: 0, name: 'hour' },
    { max: 31, min: 1, name: 'day of month' },
    { max: 12, min: 1, name: 'month' },
    { max: 7, min: 0, name: 'day of week' }
];

const MINUTE = 60 * 1000;

const OFFSET_RE = /GMT([+-])(\d+):(\d+)(?::(\d+))?$/;

const PRESETS: Record<string, string> = {
    '@daily': '0 0 0 * * *',
    '@hourly': '0 0 * * * *',
    '@minutely': '0 * * * * *',
    '@monthly': '0 0 0 1 * *',
    '@secondly': '* * * * * *',
    '@weekdays': '0 0 0 * * 1-5',
    '@weekends': '0 0 0 * * 0,6',
    '@weekly': '0 0 0 * * 0',
    '@yearly': '0 0 0 1 1 *'
};

const RANGE_RE = /^(\d+)(?:-(\d+))?(?:\/(\d+))?$/;

const SECOND = 1000;

// February 29 is at most 8 years away
const YEARS_MAX = 9;


let zones = new Map<string, Zone>();


function error(source: string, message: string) {
    return new Error(`@esportsplus/cron: invalid expression '${source}', ${message}`);
}

function findTransition(zone: Zone, start: number, end: number): number {
    let offset = zone(start);

    while (end - start > SECOND) {
        let middle = Math.floor((start + end) / 2 / SECOND) * SECOND;

        if (zone(middle) === offset) {
            start = middle;
        }
        else {
            end = middle;
        }
    }

    return end;
}

function isFull(values: Uint8Array, min: number, max: number) {
    for (let i = min; i <= max; i++) {
        if (!values[i]) {
            return false;
        }
    }

    return true;
}

// Wall clock times are timestamps which read the same in UTC as the clock does in the zone
function nextWall({ days, everyDay, everyWeekday, hours, minutes, months, seconds, weekdays }: Schedule, from: number): number {
    let date = new Date(from),
        end = date.getUTCFullYear() + YEARS_MAX;

    while (date.getUTCFullYear() < end) {
        let day = date.getUTCDate(),
            hour = date.getUTCHours(),
            minute = date.getUTCMinutes(),
            month = date.getUTCMonth(),
            second = date.getUTCSeconds();

        if (!months[month + 1]) {
            date.setUTCMonth(month + 1, 1);
            date.setUTCHours(0, 0, 0);
            continue;
        }

        let inDays = days[day],
            inWeekdays = weekdays[date.getUTCDay()];

        // Either day field is enough when both are restricted, as in every cron
        if (everyDay || everyWeekday ? !(inDays && inWeekdays) : !(inDays || inWeekdays)) {
            date.setUTCDate(day + 1);
            date.setUTCHours(0, 0, 0);
        }
        else if (!hours[hour]) {
            date.setUTCHours(hour + 1, 0, 0);
        }
        else if (!minutes[minute]) {
            date.setUTCMinutes(minute + 1, 0);
        }
        else if (!seconds[second]) {
            date.setUTCSeconds(second + 1);
        }
        else {
            return date.getTime();
        }
    }

    return NaN;
}

function parseField(source: string, field: string, { max, min, name }: typeof FIELDS[number]): Uint8Array {
    let values = new Uint8Array(max + 1);

    for (let part of field.split(',')) {
        let match = RANGE_RE.exec( part[0] === '*' ? `${min}-${max}${part.slice(1)}` : part );

        if (!match) {
            throw error(source, `'${part}' is not a valid ${name}`);
        }

        let lower = +match[1],
            step = +(match[3] ?? 1),
            upper = +(match[2] ?? (match[3] ? max : lower));

        if (lower < min || upper > max || lower > upper || step < 1) {
            throw error(source, `'${part}' is out of range for ${name}, use ${min}-${max}`);
        }

        for (let i = lower; i <= upper; i += step) {
            values[i] = 1;
        }
    }

    return values;
}


/**
 * First time after `after` which matches the schedule.
 *
 * - Clocks go forward: skipped times run once, right after the change
 * - Clocks go back: repeated times run once, unless the schedule includes every hour
 */
const next = (schedule: Schedule, zone: Zone, after: number): number => {
    let cursor = Math.floor(after / SECOND) * SECOND + SECOND;

    while (true) {
        let offset = zone(cursor),
            wall = nextWall(schedule, cursor + offset),
            time = wall - offset;

        if (Number.isNaN(wall)) {
            throw new Error('@esportsplus/cron: expression never matches a date');
        }

        if (zone(time) !== offset) {
            cursor = findTransition(zone, cursor, time);

            if (wall < cursor + zone(cursor)) {
                return cursor;
            }

            continue;
        }

        let previous = zone(time - DAY),
            first = wall - previous;

        // The clock went back and shows this time twice
        if (previous > offset && zone(first) === previous) {
            if (first >= cursor) {
                return first;
            }

            if (!schedule.everyHour) {
                cursor = findTransition(zone, first, time) + previous - offset;
                continue;
            }
        }

        return time;
    }
};

const parse = (source: string): Schedule => {
    let expression = source.trim().toLowerCase();

    expression = (PRESETS[expression] ?? expression).replace(/[a-z]+/g, (alias) => {
        if (ALIASES[alias] === undefined) {
            throw error(source, `'${alias}' is unknown`);
        }

        return `${ALIASES[alias]}`;
    });

    let parts = expression.split(/\s+/);

    // Seconds are optional
    if (parts.length === FIELDS.length - 1) {
        parts.unshift('0');
    }

    if (parts.length !== FIELDS.length) {
        throw error(source, `expected 5 or 6 fields`);
    }

    let [seconds, minutes, hours, days, months, weekdays] = parts.map((part, i) => parseField(source, part, FIELDS[i]));

    // Sunday is 0 or 7
    weekdays[0] |= weekdays[7];

    return {
        days,
        everyDay: isFull(days, 1, 31),
        everyHour: isFull(hours, 0, 23),
        everyWeekday: isFull(weekdays, 0, 6),
        hours,
        minutes,
        months,
        seconds,
        weekdays
    };
};

// Returns a function which reads the UTC offset in milliseconds at a timestamp
const zone = (timeZone?: string | null, utcOffset?: number | null): Zone => {
    if (utcOffset != null) {
        return () => utcOffset * MINUTE;
    }

    if (!timeZone) {
        return (timestamp) => -new Date(timestamp).getTimezoneOffset() * MINUTE;
    }

    let cached = zones.get(timeZone);

    if (!cached) {
        let formatter = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });

        cached = (timestamp) => {
            let match = OFFSET_RE.exec( formatter.format(timestamp) );

            if (!match) {
                return 0;
            }

            return (match[1] === '-' ? -1 : 1) * (+match[2] * 3600 + +match[3] * 60 + +(match[4] ?? 0)) * SECOND;
        };
        zones.set(timeZone, cached);
    }

    return cached;
};


export { next, parse, zone };
export type { Schedule, Zone };
