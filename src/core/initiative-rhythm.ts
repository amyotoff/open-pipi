import { parseSpacePolicyRecord } from './space-preferences';

export const INITIATIVE_TEMPLATE_ID = 'daily_initiative';
export const RITUAL_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type RitualWeekday = (typeof RITUAL_WEEKDAYS)[number];
export type RitualSkip = { date: string; timeZone: string };

type RhythmRule = {
    times_local: string[];
    weekdays: RitualWeekday[];
};

type RhythmOverride = RhythmRule & { until_date: string };

export type InitiativeRhythm = {
    enabled?: boolean;
    base?: RhythmRule;
    override?: RhythmOverride;
};

export type InitiativeRhythmChanges = {
    enabled?: boolean;
    base_times_local?: string[];
    base_weekdays?: RitualWeekday[];
    override?: {
        times_local?: string[];
        hourly_start_local?: string;
        hourly_end_local?: string;
        weekdays?: RitualWeekday[];
        until_date: string;
    };
    clear_override?: boolean;
    extend_override_days?: number;
};

export type InitiativeSlot = {
    at: Date;
    kind: 'base' | 'override';
    schedule: { rule: string; timeZone: string };
};

type InitiativeSchedule = {
    rhythm: InitiativeRhythm;
    legacy?: RhythmRule;
    timeZone: string;
    ordinaryTimeZone: string;
    skip?: RitualSkip;
};

const DAY_MS = 86_400_000;

function localFormatter(timeZone: string): Intl.DateTimeFormat {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    });
}

function localMinute(at: number, formatter: Intl.DateTimeFormat): string {
    const parts = Object.fromEntries(formatter.formatToParts(at).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function localDay(at: number, formatter: Intl.DateTimeFormat): string {
    return localMinute(at, formatter).slice(0, 10);
}

export function ritualLocalDate(at: Date, timeZone: string): string {
    return localDay(at.getTime(), localFormatter(timeZone));
}

function offsetAt(probe: number, formatter: Intl.DateTimeFormat): number {
    return Date.parse(`${localMinute(probe, formatter)}Z`) - probe;
}

function parseTime(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
    if (match) return `${match[1].padStart(2, '0')}:${match[2]}`;
}

function validateTimes(value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > 24) {
        throw new Error('Provide between 1 and 24 local times in HH:MM format.');
    }
    const normalized = value.map((time) => {
        const parsed = parseTime(time);
        if (!parsed) throw new Error(`Invalid local time "${String(time)}". Use HH:MM in 24-hour format.`);
        return parsed;
    });
    return [...new Set(normalized)].sort();
}

function validateWeekdays(value: unknown): RitualWeekday[] {
    if (!Array.isArray(value) || value.length === 0 || value.some((day) => !RITUAL_WEEKDAYS.includes(day))) {
        throw new Error('Provide one or more weekdays using mon, tue, wed, thu, fri, sat, sun.');
    }
    return RITUAL_WEEKDAYS.filter((day) => value.includes(day));
}

function validateDate(value: unknown): string {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const parsed = new Date(`${value}T00:00:00Z`);
        if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value)) return value;
    }
    throw new Error('Provide a valid local end date in YYYY-MM-DD format (inclusive).');
}

function storedRule(value: unknown): RhythmRule | undefined {
    if (!value || typeof value !== 'object') return;
    const rule = value as Partial<RhythmRule>;
    try {
        return { times_local: validateTimes(rule.times_local), weekdays: validateWeekdays(rule.weekdays) };
    } catch {
        return;
    }
}

export function readInitiativeRhythm(policyJson: string | null | undefined): InitiativeRhythm {
    const value = parseSpacePolicyRecord(policyJson).initiative_rhythm;
    if (!value || typeof value !== 'object') return {};
    const stored = value as InitiativeRhythm;
    const base = storedRule(stored.base);
    const rule = storedRule(stored.override);
    let override: RhythmOverride | undefined;
    if (rule) {
        try {
            override = { ...rule, until_date: validateDate(stored.override?.until_date) };
        } catch {
            // Malformed stored overrides must not suppress the base schedule.
        }
    }
    return { enabled: typeof stored.enabled === 'boolean' ? stored.enabled : undefined, base, override };
}

function cronField(field: string, min: number, max: number): number[] | undefined {
    const values = new Set<number>();
    for (const item of field.split(',')) {
        const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(item);
        if (!match) return;
        const start = match[1] === '*' ? min : Number(match[1]);
        const end = match[2] ? Number(match[2]) : match[1] === '*' ? max : start;
        const step = match[3] ? Number(match[3]) : 1;
        if (start < min || end > max || start > end || step < 1) return;
        for (let value = start; value <= end; value += step) values.add(value);
    }
    return [...values].sort((a, b) => a - b);
}

const CRON_WEEKDAYS = ['sun', ...RITUAL_WEEKDAYS.slice(0, 6), 'sun'];

// Seeded initiative cron historically used a weekly minute/hour/day schedule.
export function readLegacyInitiativeRule(schedule: string): RhythmRule | undefined {
    const fields = schedule.trim().split(/\s+/);
    if (fields.length !== 5 || fields[2] !== '*' || fields[3] !== '*') return;
    const minutes = cronField(fields[0], 0, 59);
    const hours = cronField(fields[1], 0, 23);
    const days = cronField(
        fields[4]
            .toLowerCase()
            .replace(/\b(sun|mon|tue|wed|thu|fri|sat)\b/g, (day) => String(CRON_WEEKDAYS.indexOf(day))),
        0,
        7
    );
    if (!minutes || !hours || !days) return;
    const times = hours.flatMap((hour) =>
        minutes.map((minute) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`)
    );
    return {
        times_local: times,
        weekdays: RITUAL_WEEKDAYS.filter((day) => days.some((index) => CRON_WEEKDAYS[index] === day)),
    };
}

function getOverrideTimes(change: NonNullable<InitiativeRhythmChanges['override']>): string[] {
    if (change.hourly_start_local === undefined && change.hourly_end_local === undefined) {
        return validateTimes(change.times_local);
    }
    const start = parseTime(change.hourly_start_local);
    const end = parseTime(change.hourly_end_local);
    if (change.times_local !== undefined || !start || !end || start > end || start.slice(3) !== end.slice(3)) {
        throw new Error('Provide explicit temporary times or a same-day hourly window with matching minutes.');
    }
    const firstHour = Number(start.slice(0, 2));
    return Array.from(
        { length: Number(end.slice(0, 2)) - firstHour + 1 },
        (_, index) => `${String(firstHour + index).padStart(2, '0')}:${start.slice(3)}`
    );
}

export function configureInitiativeRhythm(
    current: InitiativeRhythm,
    legacy: RhythmRule | undefined,
    changes: InitiativeRhythmChanges,
    timeZone: string,
    now: Date
): InitiativeRhythm {
    if (
        typeof changes.enabled !== 'boolean' &&
        changes.base_times_local === undefined &&
        changes.base_weekdays === undefined &&
        changes.override === undefined &&
        changes.extend_override_days === undefined &&
        !changes.clear_override
    ) {
        throw new Error('No initiative changes were provided.');
    }
    if (
        [changes.clear_override, changes.override !== undefined, changes.extend_override_days !== undefined].filter(
            Boolean
        ).length > 1
    ) {
        throw new Error('Choose one change to the temporary rhythm: replace, extend, or end it.');
    }

    const next = { ...current };
    if (typeof changes.enabled === 'boolean') next.enabled = changes.enabled;
    if (changes.base_times_local !== undefined || changes.base_weekdays !== undefined) {
        const original = current.base || legacy;
        next.base = {
            times_local: validateTimes(changes.base_times_local ?? original?.times_local),
            weekdays: validateWeekdays(changes.base_weekdays ?? original?.weekdays),
        };
    }
    if (changes.clear_override) delete next.override;
    if (changes.override !== undefined) {
        if (!changes.override || (!next.base && !legacy)) {
            throw new Error('Set an ordinary weekly rhythm before adding a temporary rhythm.');
        }
        const untilDate = validateDate(changes.override.until_date);
        if (untilDate < localDay(now.getTime(), localFormatter(timeZone))) {
            throw new Error('The temporary rhythm must end today or on a future local date.');
        }
        next.override = {
            times_local: getOverrideTimes(changes.override),
            weekdays: validateWeekdays(changes.override.weekdays ?? RITUAL_WEEKDAYS),
            until_date: untilDate,
        };
    }
    if (changes.extend_override_days !== undefined) {
        const override = activeInitiativeOverride(current, timeZone, now);
        if (!override) throw new Error('There is no active temporary rhythm to extend.');

        const days = changes.extend_override_days;
        if (!Number.isSafeInteger(days) || days < 1) {
            throw new Error('Provide a positive number of whole days to extend the temporary rhythm.');
        }
        const until = new Date(Date.parse(`${override.until_date}T00:00:00Z`) + days * DAY_MS);
        if (Number.isNaN(until.getTime()) || until.getUTCFullYear() > 9999) {
            throw new Error('The extended end date is out of range.');
        }
        next.override = { ...override, until_date: until.toISOString().slice(0, 10) };
    }
    return next;
}

function firstSlotForRule(
    rule: RhythmRule,
    after: number,
    formatter: Intl.DateTimeFormat,
    untilDate?: string
): Date | undefined {
    const firstDay = Date.parse(`${localDay(after, formatter)}T00:00:00Z`);
    // At most a week to reach the next eligible weekday, and another week if DST removed that slot.
    for (let day = firstDay; day < firstDay + 15 * DAY_MS; day += DAY_MS) {
        const date = new Date(day);
        const dayKey = date.toISOString().slice(0, 10);
        if (untilDate && dayKey > untilDate) return;
        if (!rule.weekdays.includes(CRON_WEEKDAYS[date.getUTCDay()] as RitualWeekday)) continue;

        // Sample both sides of any offset change on this local day. Round-trip each candidate
        // through the zone to reject spring-forward minutes and choose the first fall-back minute.
        const offsets = [day - DAY_MS, day + 2 * DAY_MS].map((probe) => offsetAt(probe, formatter));
        for (const time of rule.times_local) {
            const local = `${dayKey}T${time}`;
            const utc = Date.parse(`${local}Z`);
            const first = Math.min(
                ...offsets
                    .map((offset) => utc - offset)
                    .filter((candidate) => localMinute(candidate, formatter) === local)
            );
            if (Number.isFinite(first) && first > after) return new Date(first);
        }
    }
}

function endOfOverride(untilDate: string, formatter: Intl.DateTimeFormat): number {
    const nominalMidnight = Date.parse(`${untilDate}T00:00:00Z`) + DAY_MS;
    const followingDate = new Date(nominalMidnight).toISOString().slice(0, 10);
    const midnight = `${followingDate}T00:00`;
    const candidates = [nominalMidnight - DAY_MS, nominalMidnight + DAY_MS]
        .map((probe) => nominalMidnight - offsetAt(probe, formatter))
        .filter((at) => localMinute(at, formatter) === midnight);
    if (candidates.length) return Math.min(...candidates);

    // Some zones advance the clock at midnight. Find the first real minute of the new date.
    let before = nominalMidnight - DAY_MS;
    let after = nominalMidnight + DAY_MS;
    while (after - before > 60_000) {
        const probe = Math.floor((before + after) / 120_000) * 60_000;
        if (localDay(probe, formatter) > untilDate) after = probe;
        else before = probe;
    }
    return after;
}

export function nextInitiativeSlot(
    schedule: InitiativeSchedule,
    after: Date = new Date(),
    ordinaryOnly = false
): InitiativeSlot | undefined {
    const slot = findNextInitiativeSlot(schedule, after, ordinaryOnly);
    const skip = schedule.skip;
    if (slot && skip && ritualLocalDate(slot.at, skip.timeZone) === skip.date) {
        const end = endOfOverride(skip.date, localFormatter(skip.timeZone));
        return findNextInitiativeSlot(schedule, new Date(end - 1), ordinaryOnly);
    }
    return slot;
}

function findNextInitiativeSlot(
    { rhythm, legacy, timeZone, ordinaryTimeZone }: InitiativeSchedule,
    after: Date,
    ordinaryOnly: boolean
): InitiativeSlot | undefined {
    const overrideFormatter = localFormatter(timeZone);
    const override =
        rhythm.override && localDay(after.getTime(), overrideFormatter) <= rhythm.override.until_date
            ? rhythm.override
            : undefined;
    if (!ordinaryOnly && override) {
        const at = firstSlotForRule(override, after.getTime(), overrideFormatter, override.until_date);
        if (at) {
            return {
                at,
                kind: 'override',
                schedule: {
                    rule: `Temporary rhythm: ${describeInitiativeRule(override)} through ${override.until_date} (inclusive).`,
                    timeZone,
                },
            };
        }
    }
    const base = rhythm.base || legacy;
    if (base) {
        const afterOverride = override ? endOfOverride(override.until_date, overrideFormatter) - 1 : -Infinity;
        const at = firstSlotForRule(base, Math.max(after.getTime(), afterOverride), localFormatter(ordinaryTimeZone));
        if (at) {
            return {
                at,
                kind: 'base',
                schedule: { rule: `Ordinary rhythm: ${describeInitiativeRule(base)}.`, timeZone: ordinaryTimeZone },
            };
        }
    }
}

export function activeInitiativeOverride(
    rhythm: InitiativeRhythm,
    timeZone: string,
    now: Date
): RhythmOverride | undefined {
    const override = rhythm.override;
    if (override && ritualLocalDate(now, timeZone) <= override.until_date) {
        return override;
    }
}

export function describeInitiativeRule(rule: RhythmRule): string {
    const days = rule.weekdays.join(', ');
    return `${rule.times_local.join(', ')} on ${days}`;
}
