import { getDb, getSpace, getTask, listGroundingOverrides, Task, updateSpacePolicy, upsertTask } from '../db';
import { materializeAgentForSpace } from './agent-kernel';
import { SeededTaskTemplate } from './assistant-pack';
import { configureHeartbeatModel, describeHeartbeatModel, type HeartbeatModelChanges } from './heartbeat-model';
import { HEARTBEAT_RULE_SUBJECT } from './heartbeat-memory';
import {
    activeInitiativeOverride,
    configureInitiativeRhythm,
    describeInitiativeRule,
    INITIATIVE_TEMPLATE_ID,
    InitiativeRhythmChanges,
    nextInitiativeSlot,
    readLegacyInitiativeRule,
    RITUAL_WEEKDAYS,
    RitualWeekday,
    ritualLocalDate,
    type RitualSkip,
} from './initiative-rhythm';
import { resolveSpacePolicy } from './policy';
import { formatDateTimeForSpace, resolveSpaceOperationalSettings, resolveSpacePreferences } from './space-preferences';
import {
    buildSeededTaskId,
    ensureDefaultAssistantTasksForSpace,
    getRitualSkip,
    LEGACY_TASK_TIME_ZONE,
    parseStoredTaskConfig,
    registerScheduledTasks,
    rescheduleInitiativeForSpace,
    resolveInitiativeTaskSchedule,
    runAssistantTask,
    stringifyStoredTaskConfig,
} from './tasks';
import { appendTimelineEvent } from './timeline';

export { RITUAL_WEEKDAYS, RitualWeekday };
export const RITUAL_KEYS = ['morning', 'evening', 'weekly', 'initiative'] as const;
export type RitualKey = (typeof RITUAL_KEYS)[number];

export type RitualChanges = InitiativeRhythmChanges &
    HeartbeatModelChanges & {
        time_local?: string;
        weekday?: RitualWeekday;
        skip_today?: boolean;
        only_topic?: string;
        clear_only_topic?: boolean;
    };

export type RitualSummary = {
    key: RitualKey;
    title: string;
    description: string;
    frequency: 'daily' | 'weekly';
    template_id: string;
    task_id: string;
    status: string;
    schedule_value: string;
    last_run_at: string | null;
    time_zone?: string;
    send_when: string;
    skip?: RitualSkip;
    only_topic?: string;
    notification_rule?: string;
    initiative_schedule?: string;
    heartbeat_model?: string;
};

type ResolvedRitual = {
    template: SeededTaskTemplate & {
        ritual_key: RitualKey;
        ritual_frequency: 'daily' | 'weekly';
    };
    task: Task;
};

type ParsedSchedule = {
    minute: number;
    hour: number;
    day_of_week: string;
};

const WEEKDAY_TO_CRON: Record<RitualWeekday, string> = {
    mon: '1',
    tue: '2',
    wed: '3',
    thu: '4',
    fri: '5',
    sat: '6',
    sun: '0',
};

const CRON_TO_WEEKDAY: Record<string, RitualWeekday> = {
    '0': 'sun',
    '1': 'mon',
    '2': 'tue',
    '3': 'wed',
    '4': 'thu',
    '5': 'fri',
    '6': 'sat',
    '7': 'sun',
};

function parseSimpleCron(scheduleValue: string): ParsedSchedule | null {
    const parts = scheduleValue.trim().split(/\s+/);
    if (parts.length !== 5 || parts[2] !== '*' || parts[3] !== '*') return null;

    const minute = Number(parts[0]);
    const hour = Number(parts[1]);
    if (!Number.isInteger(minute) || minute < 0 || minute > 59 || !Number.isInteger(hour) || hour < 0 || hour > 23) {
        return null;
    }

    return {
        minute,
        hour,
        day_of_week: parts[4],
    };
}

function parseTimeLocal(timeLocal: string): { hour: number; minute: number } | null {
    const match = timeLocal.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!match) return null;
    return {
        hour: Number(match[1]),
        minute: Number(match[2]),
    };
}

function ritualTemplatesForSpace(spaceId: string): Array<
    SeededTaskTemplate & {
        ritual_key: RitualKey;
        ritual_frequency: 'daily' | 'weekly';
    }
> {
    return materializeAgentForSpace(spaceId).seeded_tasks.filter(
        (
            template
        ): template is SeededTaskTemplate & {
            ritual_key: RitualKey;
            ritual_frequency: 'daily' | 'weekly';
        } => Boolean(template.ritual_key && template.ritual_frequency)
    );
}

function getInitiativeTask(spaceId: string): Task | undefined {
    const available = materializeAgentForSpace(spaceId).seeded_tasks.some(
        (template) => template.template_id === INITIATIVE_TEMPLATE_ID
    );
    if (available) return getTask(buildSeededTaskId(spaceId, INITIATIVE_TEMPLATE_ID));
}

function initiativeSummary(task: Task, now = new Date()): RitualSummary {
    const schedule = resolveInitiativeTaskSchedule(task);
    const { rhythm, legacy, timeZone, ordinaryTimeZone, enabled, channelMode, skip } = schedule;
    const base = rhythm.base || legacy;
    const override = activeInitiativeOverride(rhythm, timeZone, now);
    const next = enabled ? nextInitiativeSlot(schedule, now) : undefined;
    const ordinary =
        enabled && override && next?.kind === 'override' ? nextInitiativeSlot(schedule, now, true) : undefined;
    const temporary = override
        ? `Temporary rhythm: ${describeInitiativeRule(override)} (${timeZone}) through ${override.until_date} (inclusive).`
        : '';
    const nextDescription = next
        ? `Next review: ${formatDateTimeForSpace(next.at, { timeZone: next.schedule.timeZone, includeTimeZone: true })} under the ${next.kind === 'override' ? 'temporary' : 'ordinary'} rhythm.`
        : enabled
          ? 'Next review follows the legacy cron expression.'
          : channelMode !== 'full'
            ? `Next review: none in ${channelMode} mode. Initiative requires full mode.`
            : 'Next review: none while initiative or the space is disabled.';
    const notificationRule = listGroundingOverrides(task.space_id, { subject: HEARTBEAT_RULE_SUBJECT }).find(
        (item) => item.kind === 'rule'
    );
    return {
        key: 'initiative',
        title: task.title,
        description: 'Periodic reviews of this space for useful work or material updates.',
        send_when: 'Sends a material update or asks when the owner needs to make a decision. Stays quiet otherwise.',
        frequency: 'weekly',
        template_id: INITIATIVE_TEMPLATE_ID,
        task_id: task.id,
        status: task.status === 'active' && !enabled ? 'unavailable' : task.status,
        schedule_value: task.schedule_value,
        last_run_at: task.last_run_at,
        skip: skip && ritualLocalDate(now, skip.timeZone) === skip.date ? skip : undefined,
        notification_rule: notificationRule?.content,
        heartbeat_model: describeHeartbeatModel(task.space_id),
        initiative_schedule: [
            `Ordinary rhythm: ${base ? describeInitiativeRule(base) : task.schedule_value} (${ordinaryTimeZone}).`,
            ordinaryTimeZone !== timeZone
                ? `The inherited schedule keeps its existing timezone. Setting ordinary hours or days will use ${timeZone}.`
                : '',
            temporary,
            nextDescription,
            ordinary
                ? `First review back on the ordinary rhythm: ${formatDateTimeForSpace(ordinary.at, { timeZone: ordinary.schedule.timeZone, includeTimeZone: true })}.`
                : '',
        ]
            .filter(Boolean)
            .join('\n'),
    };
}

function digestSummary({ template, task }: ResolvedRitual, now = new Date()): RitualSummary {
    const space = getSpace(task.space_id);
    const available =
        space?.status?.toUpperCase() === 'ACTIVE' &&
        resolveSpaceOperationalSettings(space.policy_json).channel_mode !== 'off';
    const skip = getRitualSkip(task);
    return {
        key: template.ritual_key,
        title: task.title,
        description: template.ritual_description || '',
        send_when: 'Sends a note when there is concrete, useful material for this digest.',
        frequency: template.ritual_frequency,
        template_id: template.template_id,
        task_id: task.id,
        status: task.status === 'active' && !available ? 'unavailable' : task.status,
        schedule_value: task.schedule_value,
        last_run_at: task.last_run_at,
        time_zone: LEGACY_TASK_TIME_ZONE,
        skip: skip && ritualLocalDate(now, skip.timeZone) === skip.date ? skip : undefined,
        only_topic: parseStoredTaskConfig(task.config_json).ritual?.only_topic,
    };
}

function resolveRitual(spaceId: string, ritualKey: RitualKey): ResolvedRitual | null {
    ensureDefaultAssistantTasksForSpace(spaceId);

    const template = ritualTemplatesForSpace(spaceId).find((item) => item.ritual_key === ritualKey);
    if (!template) return null;

    const task = getTask(buildSeededTaskId(spaceId, template.template_id));
    if (!task) return null;

    return { template, task };
}

export function listRitualsForSpace(spaceId: string): RitualSummary[] {
    if (!resolveSpacePolicy(spaceId).tasks) {
        return [];
    }

    ensureDefaultAssistantTasksForSpace(spaceId);
    const now = new Date();

    const rituals = ritualTemplatesForSpace(spaceId)
        .map<RitualSummary | null>((template) => {
            const task = getTask(buildSeededTaskId(spaceId, template.template_id));
            if (!task) return null;

            return digestSummary({ template, task }, now);
        })
        .filter((item): item is RitualSummary => Boolean(item));
    const initiative = getInitiativeTask(spaceId);
    if (initiative) rituals.push(initiativeSummary(initiative, now));
    return rituals.sort((a, b) => RITUAL_KEYS.indexOf(a.key) - RITUAL_KEYS.indexOf(b.key));
}

export function describeRitualSchedule(scheduleValue: string, frequency: 'daily' | 'weekly'): string {
    const parsed = parseSimpleCron(scheduleValue);
    if (!parsed) {
        const rule = readLegacyInitiativeRule(scheduleValue);
        return rule && rule.times_local.length <= 24 ? describeInitiativeRule(rule) : scheduleValue;
    }

    const time = `${String(parsed.hour).padStart(2, '0')}:${String(parsed.minute).padStart(2, '0')}`;
    if (frequency === 'daily') {
        if (parsed.day_of_week === '1-5') {
            return `weekdays at ${time}`;
        }
        if (parsed.day_of_week === '*') {
            return `daily at ${time}`;
        }
        const weekday = CRON_TO_WEEKDAY[parsed.day_of_week];
        if (weekday) {
            return `recurring on ${weekday} at ${time}`;
        }
        const rule = readLegacyInitiativeRule(scheduleValue);
        return rule ? describeInitiativeRule(rule) : scheduleValue;
    }

    const weekday = CRON_TO_WEEKDAY[parsed.day_of_week];
    return weekday ? `weekly on ${weekday} at ${time}` : `weekly (${scheduleValue})`;
}

export function configureRitualForSpace(spaceId: string, ritualKey: RitualKey, args: RitualChanges): RitualSummary {
    if (!resolveSpacePolicy(spaceId).tasks) {
        throw new Error('Rituals are disabled because scheduled tasks are off in this space.');
    }

    const now = new Date();
    const result = getDb()
        .transaction(() => updateRitual(spaceId, ritualKey, args, now))
        .immediate();
    if (result.reschedule) {
        if (ritualKey === 'initiative') rescheduleInitiativeForSpace(spaceId);
        else registerScheduledTasks();
    }
    return result.summary;
}

function updateRitual(
    spaceId: string,
    ritualKey: RitualKey,
    args: RitualChanges,
    now: Date
): { summary: RitualSummary; reschedule: boolean } {
    if (ritualKey === 'initiative') {
        if (args.only_topic !== undefined || args.clear_only_topic) {
            throw new Error('Use the heartbeat notification rule to change which initiative updates are sent.');
        }
        const heartbeatModel = configureHeartbeatModel(args);
        ensureDefaultAssistantTasksForSpace(spaceId);
        const task = getInitiativeTask(spaceId);
        if (!task) throw new Error('Initiative is not available in this space.');
        const { rhythm, legacy, timeZone } = resolveInitiativeTaskSchedule(task);
        const rhythmChanges = {
            ...args,
            base_times_local: args.base_times_local ?? (args.time_local ? [args.time_local] : undefined),
            base_weekdays: args.base_weekdays ?? (args.weekday ? [args.weekday] : undefined),
        };
        const changesRhythm =
            typeof args.enabled === 'boolean' ||
            rhythmChanges.base_times_local !== undefined ||
            rhythmChanges.base_weekdays !== undefined ||
            args.override !== undefined ||
            args.extend_override_days !== undefined ||
            args.clear_override === true;
        const next =
            changesRhythm || (heartbeatModel === undefined && args.skip_today !== true)
                ? configureInitiativeRhythm(rhythm, legacy, rhythmChanges, timeZone, now)
                : undefined;
        const status = typeof args.enabled === 'boolean' ? (args.enabled ? 'active' : 'paused') : task.status;
        if (next !== undefined || heartbeatModel !== undefined) {
            updateSpacePolicy(spaceId, { initiative_rhythm: next, heartbeat_model: heartbeatModel });
        }
        const skip = args.skip_today === true ? { date: ritualLocalDate(now, timeZone), timeZone } : undefined;
        let updated = { ...task, status };
        if (skip) {
            const config = parseStoredTaskConfig(task.config_json);
            config.ritual = { ...config.ritual, skip };
            updated = { ...updated, config_json: stringifyStoredTaskConfig(config) };
        }
        if (task.status !== status || skip) upsertTask(updated);
        appendTimelineEvent({
            spaceId,
            type: 'ritual.updated',
            refType: 'task',
            refId: task.id,
            summary: `Updated ritual "${task.title}".`,
            details: { ritual_key: ritualKey, status, rhythm: next, skip, heartbeat_model: heartbeatModel },
        });
        return { summary: initiativeSummary(updated, now), reschedule: Boolean(next || skip) };
    }

    if (
        args.heartbeat_preset !== undefined ||
        args.heartbeat_model !== undefined ||
        args.clear_heartbeat_model === true
    ) {
        throw new Error('The heartbeat model can only be set for the initiative ritual.');
    }
    if (
        args.base_times_local ||
        args.base_weekdays ||
        args.override ||
        args.clear_override ||
        args.extend_override_days !== undefined
    ) {
        throw new Error('Weekly times and temporary rhythms are only available for the initiative ritual.');
    }
    const resolved = resolveRitual(spaceId, ritualKey);
    if (!resolved) {
        throw new Error(`Ritual "${ritualKey}" is not available in this space.`);
    }

    if (
        typeof args.enabled !== 'boolean' &&
        !args.time_local &&
        !args.weekday &&
        args.skip_today !== true &&
        args.only_topic === undefined &&
        args.clear_only_topic !== true
    ) {
        throw new Error('No ritual changes were provided.');
    }

    const { template, task } = resolved;
    const config = parseStoredTaskConfig(task.config_json);
    let nextSchedule = task.schedule_value;
    let nextStatus = task.status;

    if (args.time_local) {
        const schedule = parseSimpleCron(task.schedule_value) || parseSimpleCron(template.schedule_value);
        if (!schedule) throw new Error(`Ritual "${template.title}" uses an unsupported schedule format.`);
        const parsedTime = parseTimeLocal(args.time_local);
        if (!parsedTime) {
            throw new Error(`Invalid time "${args.time_local}". Use HH:MM in 24-hour format.`);
        }

        if (template.ritual_frequency === 'daily') {
            nextSchedule = `${parsedTime.minute} ${parsedTime.hour} * * ${schedule.day_of_week}`;
        } else {
            const weekday = args.weekday ? WEEKDAY_TO_CRON[args.weekday] : schedule.day_of_week;
            nextSchedule = `${parsedTime.minute} ${parsedTime.hour} * * ${weekday}`;
        }

        config.ritual = {
            ...(config.ritual || {}),
            custom_schedule: true,
        };
    } else if (args.weekday) {
        if (template.ritual_frequency !== 'weekly') {
            throw new Error(`Ritual "${template.title}" does not accept a weekday override.`);
        }

        const schedule = parseSimpleCron(task.schedule_value) || parseSimpleCron(template.schedule_value);
        if (!schedule) throw new Error(`Ritual "${template.title}" uses an unsupported schedule format.`);
        nextSchedule = `${schedule.minute} ${schedule.hour} * * ${WEEKDAY_TO_CRON[args.weekday]}`;
        config.ritual = {
            ...(config.ritual || {}),
            custom_schedule: true,
        };
    }

    if (typeof args.enabled === 'boolean') {
        nextStatus = args.enabled ? 'active' : 'paused';
        config.ritual = {
            ...(config.ritual || {}),
            custom_status: true,
        };
    }

    if (args.skip_today === true) {
        const timeZone = resolveSpacePreferences(spaceId).timeZone;
        const skip = { date: ritualLocalDate(now, timeZone), timeZone };
        config.ritual = { ...config.ritual, skip };
    }

    if (args.only_topic !== undefined) {
        if (args.clear_only_topic) throw new Error('Choose to set or clear the topic restriction.');
        const topic = typeof args.only_topic === 'string' ? args.only_topic.trim() : '';
        if (!topic || /[\r\n]/.test(topic)) throw new Error('Provide a topic as a short label on one line.');
        config.ritual = { ...config.ritual, only_topic: topic };
    } else if (args.clear_only_topic && config.ritual) {
        delete config.ritual.only_topic;
    }

    const updated = {
        ...task,
        schedule_value: nextSchedule,
        status: nextStatus,
        config_json: stringifyStoredTaskConfig(config),
    };
    upsertTask(updated);

    appendTimelineEvent({
        spaceId,
        type: 'ritual.updated',
        refType: 'task',
        refId: task.id,
        summary: `Updated ritual "${template.title}".`,
        details: {
            ritual_key: ritualKey,
            status: nextStatus,
            schedule: nextSchedule,
            skip: config.ritual?.skip,
            only_topic: config.ritual?.only_topic,
        },
    });

    return {
        summary: digestSummary({ template, task: updated }, now),
        reschedule: typeof args.enabled === 'boolean' || Boolean(args.time_local || args.weekday),
    };
}

export async function runRitualForSpace(spaceId: string, ritualKey: RitualKey): Promise<RitualSummary> {
    if (ritualKey === 'initiative') {
        ensureDefaultAssistantTasksForSpace(spaceId);
        const task = getInitiativeTask(spaceId);
        if (!task) throw new Error('Initiative is not available in this space.');
        const { enabled, channelMode } = resolveInitiativeTaskSchedule(task);
        if (channelMode !== 'full')
            throw new Error(`Initiative requires full mode. This space is in ${channelMode} mode.`);
        if (!enabled) throw new Error('Initiative is disabled in this space.');
        await runAssistantTask(task.id);
        return initiativeSummary(getTask(task.id) || task);
    }
    const resolved = resolveRitual(spaceId, ritualKey);
    if (!resolved) {
        throw new Error(`Ritual "${ritualKey}" is not available in this space.`);
    }

    if (resolved.task.status !== 'active') {
        throw new Error(`Ritual "${resolved.template.title}" is paused. Resume it before running it now.`);
    }

    await runAssistantTask(resolved.task.id);

    return digestSummary({ ...resolved, task: getTask(resolved.task.id) || resolved.task });
}
