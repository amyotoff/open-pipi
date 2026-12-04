import type { LLMToolCall } from './llm-types';
import type { RitualChanges } from './rituals';

export const HEARTBEAT_RULE_SUBJECT = 'Heartbeat notifications';

// Compare whole values, including a model written as "Bison 31B" instead of "bison-31b".
function words(value: string): string {
    return value
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

export type HeartbeatSettingValues = Map<string, 'rhythm' | 'model'>;

export function collectHeartbeatSettings(calls: LLMToolCall[], settings: HeartbeatSettingValues): void {
    for (const { name, args } of calls) {
        if (name !== 'ritual_configure' || args.ritual_key !== 'initiative') continue;
        const change: RitualChanges = args;
        const rhythm = [
            change.time_local,
            change.base_times_local,
            change.base_weekdays,
            change.override?.times_local,
            change.override?.weekdays,
            change.override?.hourly_start_local,
            change.override?.hourly_end_local,
            change.override?.until_date,
        ].flat();
        for (const value of rhythm) {
            if (typeof value === 'string' && words(value)) settings.set(words(value), 'rhythm');
        }
        for (const value of [change.heartbeat_preset, change.heartbeat_model?.model]) {
            if (typeof value === 'string' && words(value)) settings.set(words(value), 'model');
        }
    }
}

const memoryTextFields: Record<string, string[]> = {
    grounding_add_override: ['subject', 'content'],
    memory_remember: ['fact'],
    resident_learn_habit: ['habit'],
    insight_add: ['insight'],
    append_note: ['topic', 'text'],
};

export function heartbeatMemoryError(
    { name, args }: LLMToolCall,
    settings: HeartbeatSettingValues
): string | undefined {
    const fields = memoryTextFields[name];
    if (!settings.size || !Object.hasOwn(memoryTextFields, name)) return;
    const text = fields
        .map((field) => args[field])
        .filter((value) => typeof value === 'string')
        .join(' ');
    const note = ` ${words(text)} `;
    const matches = new Set<string>();
    for (const [value, kind] of settings) {
        if (note.includes(` ${value} `)) matches.add(kind);
    }
    // An unrelated meeting can legitimately share the heartbeat's date and time.
    const heartbeatRule =
        name === 'grounding_add_override' &&
        typeof args.subject === 'string' &&
        words(args.subject) === words(HEARTBEAT_RULE_SUBJECT);
    if ((heartbeatRule && matches.size > 0) || (matches.has('rhythm') && matches.has('model'))) {
        return '[TOOL_ERROR] Blocked duplicate heartbeat settings. Keep the rhythm and model in ritual_configure. Retry the rule with only the owner’s preference about what is worth reporting. If none was given, skip this memory write.';
    }
}
