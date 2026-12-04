import { Type } from '../core/llm-types';
import { SkillManifest } from './_types';
import {
    getDb,
    getMemoryEntries,
    getRecentMessagesForSpace,
    memberHasTrustFlag,
    getSpaceParticipants,
    getResident,
} from '../db';
import { resolveSpacePolicy } from '../core/policy';
import { HEARTBEAT_PRESETS } from '../core/heartbeat-model';
import { HEARTBEAT_RULE_SUBJECT } from '../core/heartbeat-memory';
import { resolveSpaceIdFromExecutionContext, RuntimeExecutionContext } from '../core/runtime-context';
import { logInfo, logWarn } from '../utils/logging';
import {
    configureRitualForSpace,
    describeRitualSchedule,
    listRitualsForSpace,
    RITUAL_KEYS,
    RITUAL_WEEKDAYS,
    RitualChanges,
    RitualKey,
    RitualSummary,
    runRitualForSpace,
} from '../core/rituals';

type ExecutionContext = Partial<RuntimeExecutionContext>;

function requireRitualAuthority(
    context?: ExecutionContext
): { ok: true; spaceId: string; userId: string } | { ok: false; message: string } {
    if (!context?.userId) {
        return { ok: false, message: '[TOOL_RESULT] Ritual management requires an active chat context.' };
    }

    const spaceId = resolveSpaceIdFromExecutionContext(context);
    if (!spaceId) {
        return { ok: false, message: '[TOOL_RESULT] Ritual management requires an active chat context.' };
    }

    const policy = resolveSpacePolicy(spaceId);
    if (!policy.tasks) {
        return {
            ok: false,
            message: '[TOOL_RESULT] Rituals are disabled because scheduled tasks are off in this space.',
        };
    }

    if (!memberHasTrustFlag(spaceId, context.userId, 'can_assign_tasks')) {
        return { ok: false, message: '[TOOL_RESULT] You do not have permission to manage rituals in this space.' };
    }

    return { ok: true, spaceId, userId: context.userId };
}

function formatRitualDetails(ritual: RitualSummary): string[] {
    return [
        ritual.initiative_schedule ||
            `Schedule: ${describeRitualSchedule(ritual.schedule_value, ritual.frequency)} (${ritual.time_zone}).`,
        `Status: ${ritual.status}`,
        ritual.skip &&
            `Scheduled runs skipped on ${ritual.skip.date} (${ritual.skip.timeZone}). ${ritual.status === 'active' ? 'Resumes automatically afterward.' : 'The skip expires after that date.'}`,
        ritual.only_topic && `Only topic for this digest: ${ritual.only_topic}`,
        ritual.notification_rule && `Initiative notification preference: ${ritual.notification_rule}`,
        ritual.heartbeat_model,
    ].filter((line): line is string => Boolean(line));
}

function formatRitualLine(ritual: RitualSummary): string {
    const number = RITUAL_KEYS.indexOf(ritual.key) + 1;
    return [
        `${number}. ${ritual.title} (${ritual.key})`,
        ...[ritual.description, ritual.send_when, ...formatRitualDetails(ritual)]
            .filter(Boolean)
            .map((line) => `   ${line}`),
    ].join('\n');
}

const skill: SkillManifest = {
    name: 'rituals',
    description: 'Manage simple day and week rituals like morning briefings, evening reviews, and weekly resets',
    version: '1.0.0',
    meta: {
        run_mode: 'inline',
        approval: 'none',
        cost: 'low',
        visibility: 'policy',
        policy_gate: 'tasks',
        required_trust_flag: 'can_assign_tasks',
        pack_tags: ['jeeves', 'office'],
    },
    tools: [
        {
            name: 'ritual_list',
            description:
                'Use for “what do you do on your own?” or to inspect the built-in routines in the current space. Present the returned numbers and titles in a concise numbered list in the user’s language. Include the actual schedules and timezones, purpose and when each sends, and any active temporary rhythm with its expiry or skip. Show paused or unavailable status if present. Preserve the returned numbers even if some routines are missing; they identify the rituals in follow-up requests.',
            parameters: { type: Type.OBJECT, properties: {} },
        },
        {
            name: 'ritual_configure',
            description: `Configure one routine in this space. For numbers or “this one”, use the key from the numbered ritual_list or the routine that is clearly in focus. If the reference is unclear, ask which routine. Use initiative as the sole record of the heartbeat model, ordinary schedule and temporary rhythm. For digest topics use only_topic. For what merits an initiative message, save just that behavioral clause in the user's language via grounding_add_override (kind rule, subject "${HEARTBEAT_RULE_SUBJECT}" or reuse its existing subject). A settings-only request needs no memory write. Exact reminders have their own tools.`,
            parameters: {
                type: Type.OBJECT,
                properties: {
                    ritual_key: {
                        type: Type.STRING,
                        enum: [...RITUAL_KEYS],
                        description: 'Which ritual to configure.',
                    },
                    enabled: {
                        type: Type.BOOLEAN,
                        description: 'Whether the ritual should stay active.',
                    },
                    skip_today: {
                        type: Type.BOOLEAN,
                        description:
                            'Skip remaining scheduled runs of this routine for the current local day. Resume its existing schedule automatically afterward, including any still-active temporary rhythm. Use for “skip today” after resolving which routine the user means.',
                    },
                    only_topic: {
                        type: Type.STRING,
                        description:
                            'Morning, evening, or weekly digest only. Restrict its notes to this short topic label in the user’s language. Use for “keep only transport” when that digest is in focus.',
                    },
                    clear_only_topic: {
                        type: Type.BOOLEAN,
                        description: 'Morning, evening, or weekly digest only. Remove its existing topic restriction.',
                    },
                    time_local: {
                        type: Type.STRING,
                        description: 'Optional HH:MM local time in 24-hour format.',
                    },
                    weekday: {
                        type: Type.STRING,
                        enum: [...RITUAL_WEEKDAYS],
                        description: 'Optional weekday override for weekly rituals.',
                    },
                    base_times_local: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                        description:
                            'Initiative only. Ordinary review times in HH:MM. For a request like twice daily without explicit times, choose practical daytime hours and name them in the reply.',
                    },
                    base_weekdays: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING, enum: [...RITUAL_WEEKDAYS] },
                        description:
                            'Initiative only. Ordinary review days. Omit to keep the current days. Pass all seven for every day.',
                    },
                    override: {
                        type: Type.OBJECT,
                        description:
                            'Initiative only. Replace the single temporary rhythm, effective now through a local date inclusive. Ask if the end date is materially ambiguous.',
                        properties: {
                            until_date: {
                                type: Type.STRING,
                                description: 'Last local date, YYYY-MM-DD, inclusive.',
                            },
                            times_local: {
                                type: Type.ARRAY,
                                items: { type: Type.STRING },
                                description: 'Explicit review times in HH:MM, as an alternative to an hourly window.',
                            },
                            hourly_start_local: {
                                type: Type.STRING,
                                description: 'First review in an hourly window, HH:MM local.',
                            },
                            hourly_end_local: {
                                type: Type.STRING,
                                description: 'Last review in the hourly window, HH:MM local, inclusive.',
                            },
                            weekdays: {
                                type: Type.ARRAY,
                                items: { type: Type.STRING, enum: [...RITUAL_WEEKDAYS] },
                                description: 'Optional weekdays for the temporary rhythm. Defaults to all seven days.',
                            },
                        },
                        required: ['until_date'],
                    },
                    clear_override: {
                        type: Type.BOOLEAN,
                        description: 'Initiative only. End the temporary rhythm now and return to the ordinary rhythm.',
                    },
                    extend_override_days: {
                        type: Type.INTEGER,
                        description:
                            'Initiative only. For “extend it another week”, pass 7 to extend the active temporary rhythm from its current expiry. Its hours and days stay the same. Use only if the intended target is the temporary initiative rhythm.',
                    },
                    heartbeat_preset: {
                        type: Type.STRING,
                        enum: Object.keys(HEARTBEAT_PRESETS),
                        description:
                            'Initiative only. Use bison-31b for Bison 31B or liquid-d1.3-ultra for Liquid d1.3 Ultra.',
                    },
                    heartbeat_model: {
                        type: Type.OBJECT,
                        description: 'Initiative only. Set a specific model from an already configured provider.',
                        properties: {
                            provider: { type: Type.STRING, enum: ['openrouter', 'openai', 'anthropic', 'gemini'] },
                            model: { type: Type.STRING, description: 'Exact model ID from that provider catalog.' },
                            protocol: {
                                type: Type.STRING,
                                enum: ['chat', 'decisions'],
                                description: 'Use decisions for an OpenRouter Decisions model. Chat is the default.',
                            },
                        },
                        required: ['provider', 'model'],
                    },
                    clear_heartbeat_model: {
                        type: Type.BOOLEAN,
                        description: 'Initiative only. Clear the space model and inherit the server heartbeat default.',
                    },
                },
                required: ['ritual_key'],
            },
        },
        {
            name: 'ritual_run_now',
            description: 'Run one of the configured rituals immediately.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    ritual_key: {
                        type: Type.STRING,
                        enum: [...RITUAL_KEYS],
                        description: 'Which ritual to run now.',
                    },
                },
                required: ['ritual_key'],
            },
        },
    ],
    handlers: {
        async ritual_list(_: Record<string, never>, context?: ExecutionContext) {
            const access = requireRitualAuthority(context);
            if (!access.ok) return access.message;

            const rituals = listRitualsForSpace(access.spaceId);
            if (rituals.length === 0) {
                return '[TOOL_RESULT] No day/week rituals are defined for this space yet.';
            }

            return `[TOOL_RESULT] Built-in routines in this space:\n${rituals.map(formatRitualLine).join('\n')}`;
        },

        async ritual_configure(args: RitualChanges & { ritual_key: RitualKey }, context?: ExecutionContext) {
            const access = requireRitualAuthority(context);
            if (!access.ok) return access.message;
            const changesModel =
                args.heartbeat_preset !== undefined ||
                args.heartbeat_model !== undefined ||
                args.clear_heartbeat_model === true;
            if (changesModel && !memberHasTrustFlag(access.spaceId, access.userId, 'can_change_policies')) {
                return '[TOOL_RESULT] You do not have permission to change the heartbeat model in this space.';
            }
            const changesTopic = args.only_topic !== undefined || args.clear_only_topic === true;
            if (changesTopic && !memberHasTrustFlag(access.spaceId, access.userId, 'can_change_policies')) {
                return '[TOOL_RESULT] You do not have permission to change the digest topic in this space.';
            }

            try {
                const { ritual_key, base_times_local, base_weekdays, override, ...changes } = args;
                // The tool executor supplies an empty array for each omitted array field.
                const ritual = configureRitualForSpace(access.spaceId, ritual_key, {
                    ...changes,
                    base_times_local: base_times_local?.length ? base_times_local : undefined,
                    base_weekdays: base_weekdays?.length ? base_weekdays : undefined,
                    override: override && {
                        ...override,
                        times_local: override.times_local?.length ? override.times_local : undefined,
                        weekdays: override.weekdays?.length ? override.weekdays : undefined,
                    },
                });
                return `[TOOL_RESULT] Ritual "${ritual.title}" updated.\n${formatRitualDetails(ritual).join('\n')}`;
            } catch (error: any) {
                return `[TOOL_RESULT] ${error.message}`;
            }
        },

        async ritual_run_now(args: { ritual_key: RitualKey }, context?: ExecutionContext) {
            const access = requireRitualAuthority(context);
            if (!access.ok) return access.message;

            try {
                const ritual = await runRitualForSpace(access.spaceId, args.ritual_key);
                return `[TOOL_RESULT] Ritual "${ritual.title}" ran successfully.`;
            } catch (error: any) {
                return `[TOOL_RESULT] ${error.message}`;
            }
        },
    },

    crons: [
        {
            expression: '0 16 * * 1-5', // 16:00 weekdays
            description: 'Knowledge Gap Audit for onboarding spaces',
            handler: async () => {
                const db = getDb();
                const ONBOARDING_MAX_AGE_DAYS = 14;
                const ONBOARDING_MEMORY_THRESHOLD = 15;

                const spaces = db
                    .prepare(
                        `SELECT * FROM spaces WHERE status = 'ACTIVE' AND created_at >= datetime('now', '-${ONBOARDING_MAX_AGE_DAYS} days')`
                    )
                    .all() as any[];

                for (const space of spaces) {
                    const policy = resolveSpacePolicy(space.id);
                    if (policy.onboarding_complete === true || policy.tasks === false) continue;

                    const spaceMemory = getMemoryEntries('space', space.id, undefined, 50);
                    const workMemory = getMemoryEntries('work', space.id, undefined, 50);
                    let personDensity = 0;
                    const participants = getSpaceParticipants(space.id);
                    for (const p of participants) {
                        const id = p.person_id || p.tg_id;
                        const mems = getMemoryEntries('person', id, undefined, 5);
                        const res = getResident(id);
                        if (mems.length > 0 || Boolean(res?.habits?.trim())) personDensity++;
                    }

                    const density = spaceMemory.length + workMemory.length + personDensity;
                    if (density >= ONBOARDING_MEMORY_THRESHOLD) continue;

                    const recentMessages = getRecentMessagesForSpace(space.id, 20);
                    if (recentMessages.length === 0) continue;

                    const messagesText = recentMessages
                        .map((m: any) => `${m.is_bot ? '[Bot]' : '[User]'}: ${m.content}`)
                        .join('\n');

                    const memoryText =
                        [...spaceMemory, ...workMemory].map((e: any) => `[${e.kind}] ${e.content}`).join('\n') ||
                        'No memory entries yet.';

                    const today = new Date().toLocaleDateString('en-GB', {
                        weekday: 'long',
                        day: 'numeric',
                        month: 'long',
                        year: 'numeric',
                    });

                    const ageMs = Date.now() - new Date(space.created_at).getTime();
                    const ageDays = Math.floor(ageMs / (1000 * 60 * 60 * 24));

                    const prompt = `TODAY IS ${today}.
You are analyzing a workspace where the assistant is in onboarding mode (day ${ageDays + 1}).
Pack type: ${space.assistant_pack_id || 'jeeves'}

Current knowledge base:
${memoryText}

Recent conversation:
${messagesText}

Task: Identify the single most important organizational blind spot
that would cause the assistant to make a mistake or miss context.
Output exactly:
- gap: one-sentence description of the blind spot
- action: either "search:{query}" if the assistant should look it up online,
  or "ask:{question}" if only a human can answer`;

                    try {
                        const { processWithLLM } = await import('../core/llm');
                        const result = await processWithLLM(
                            [
                                {
                                    role: 'system',
                                    content:
                                        'You are an onboarding analyst. Identify organizational blind spots concisely. Reply ONLY with the gap and action lines, nothing else.',
                                },
                                { role: 'user', content: prompt },
                            ],
                            {
                                chatId: space.external_ref,
                                userId: 'system_cron',
                                spaceId: space.id,
                                channel: space.channel || 'telegram',
                                channelRef: space.external_ref,
                                allowedTools: [],
                            }
                        );

                        const responseText = result.text || '';
                        const askMatch = responseText.match(/action:\s*ask:\s*(.+)/i);

                        if (askMatch) {
                            const question = askMatch[1].trim();
                            const channel = space.channel || 'telegram';
                            const channelRef = space.external_ref;
                            if (channelRef) {
                                const { sendChannelMessage } = await import('../channels/runtime');
                                await sendChannelMessage(
                                    channel,
                                    channelRef,
                                    `Пока выстраиваю карту рабочего процесса: ${question}`
                                );
                                logInfo('ONBOARDING', 'knowledge_gap_asked', {
                                    space_id: space.id,
                                    question,
                                });
                            }
                        } else {
                            logInfo('ONBOARDING', 'knowledge_gap_search_suggested', {
                                space_id: space.id,
                                response: responseText.substring(0, 200),
                            });
                        }
                    } catch (err: any) {
                        logWarn('ONBOARDING', 'knowledge_gap_audit_failed', {
                            space_id: space.id,
                            error: err.message,
                        });
                    }
                }
            },
        },
    ],
};

export default skill;
