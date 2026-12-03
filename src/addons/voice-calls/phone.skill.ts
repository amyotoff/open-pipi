/**
 * Delegating a phone call to a voice agent.
 *
 * The interesting part of this skill is what it refuses to do. It will not
 * place a call without an approval, without a configured provider, or without
 * the caller having said what to do when the goal turns out to be impossible —
 * because an unsupervised agent that meets an unanticipated situation will
 * improvise, and improvising on someone's behalf on a phone line is how
 * commitments get made that nobody authorized.
 *
 * The addon behind it lives in src/addons/voice-calls. See docs/addons.md for
 * the pattern this is an example of.
 */

import { Type } from '../../core/llm-types';
import type { SkillManifest } from '../../skills/_types';
import { getSpaceParticipants } from '../../db';
import { logWarn } from '../../utils/logging';
import { RuntimeExecutionContext, resolveSpaceIdFromExecutionContext } from '../../core/runtime-context';
import { BOT_DISPLAY_NAME } from '../../config';
import type { ActionReceipt } from '../../core/action-receipt';
import { CallStageError } from './types';
import { dailyCallLimit } from './guards';
import { inferLanguageFromPhone } from './prompt-builder';
import { listVoiceProviders } from './registry';
import { TASK_TEMPLATES } from './templates';

const E164 = /^\+[1-9]\d{7,14}$/;

const TASK_TYPES = ['booking', 'appointment', 'info_verification', 'follow_up', 'owner_relay'] as const;

const CALL_FIELDS = [
    'phone',
    'task_type',
    'goal',
    'contact_name',
    'service_context',
    'important_details',
    'fallbacks',
    'decision_rights',
    'allowed_actions',
    'hard_blockers',
    'must_collect',
    'forbidden_actions',
    'expected_language',
];

function validateCallArgs(args: Record<string, unknown>) {
    const phone = typeof args.phone === 'string' ? args.phone.trim() : '';
    if (!E164.test(phone)) throw new Error('The phone is not an E.164 number. Include + and a country code.');

    const taskType = args.task_type as (typeof TASK_TYPES)[number];
    if (!TASK_TYPES.includes(taskType)) {
        throw new Error(`Unknown task_type. Choose one of: ${TASK_TYPES.join(', ')}.`);
    }

    const readText = (key: string) => {
        const value = typeof args[key] === 'string' ? args[key].trim() : '';
        if (!value) throw new Error(`${key} is required.`);
        return value;
    };
    const readList = (key: string): string[] => {
        const value = args[key];
        if (value === undefined) return [];
        if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
            throw new Error(`${key} must contain only text.`);
        }
        return value.map((entry: string) => entry.trim()).filter(Boolean);
    };
    const fallbacks = readList('fallbacks');
    if (!fallbacks.length) throw new Error('Give at least one fallback if the goal cannot be met.');

    const language = typeof args.expected_language === 'string' ? args.expected_language.trim().toLowerCase() : '';
    if (language && !/^(?:[a-z]{2}|multi)$/.test(language)) {
        throw new Error('expected_language must be a two-letter language code or multi.');
    }

    const defaults = TASK_TEMPLATES[taskType];
    const mustCollect = readList('must_collect');
    const normalized = {
        phone,
        task_type: taskType,
        goal: readText('goal'),
        contact_name: readText('contact_name'),
        service_context: readText('service_context'),
        important_details: readList('important_details'),
        fallbacks,
        decision_rights: [...new Set([...(defaults.decision_rights ?? []), ...readList('decision_rights')])],
        allowed_actions: defaults.allowed_actions,
        hard_blockers: [...new Set([...(defaults.hard_blockers ?? []), ...readList('hard_blockers')])],
        must_collect: mustCollect.length ? mustCollect : defaults.must_collect,
        forbidden_actions: [...new Set([...defaults.forbidden_actions, ...readList('forbidden_actions')])],
        expected_language: language || inferLanguageFromPhone(phone),
    };
    if (JSON.stringify(normalized).length > 2600) {
        throw new Error('Shorten the call brief so its full details fit in the approval message.');
    }
    return normalized;
}

const callFailures: Record<CallStageError['phase'], string> = {
    not_sent: 'The call request was not sent.',
    submission_unknown:
        'The provider could not confirm whether it accepted the call request. The call was not retried.',
    result_unknown: 'The provider accepted the call request, but the result is unknown. The call was not retried.',
};

/**
 * Who the delegate says it represents.
 *
 * A name, never contact details — it goes into a prompt that a stranger will
 * hear. Falls back to the assistant's own name when the space has no named
 * owner, which reads better on a call than an empty string.
 */
function resolveIdentity(context?: RuntimeExecutionContext): { ownerName: string } {
    const spaceId = resolveSpaceIdFromExecutionContext(context);

    if (spaceId) {
        try {
            const owner = getSpaceParticipants(spaceId).find(
                (participant) => participant.membership_role === 'owner' || participant.role === 'owner'
            );
            const name = owner?.nickname || owner?.display_name;
            if (name) return { ownerName: name };
        } catch (error) {
            logWarn('VOICE', 'owner_lookup_failed', {
                space_id: spaceId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return { ownerName: BOT_DISPLAY_NAME };
}

const skill: SkillManifest = {
    name: 'phone',
    description:
        'Delegate an outbound phone call to a voice agent: bookings, appointments, checking facts, follow-ups, and relaying a message.',
    version: '1.0.0',
    isAvailable: () =>
        dailyCallLimit() > 0 &&
        (listVoiceProviders().some((name) => name !== 'retell') ||
            Boolean(process.env.RETELL_API_KEY && process.env.RETELL_AGENT_ID && process.env.RETELL_FROM_NUMBER)),
    preflight: { delegate_phone_call: validateCallArgs },

    meta: {
        run_mode: 'sidecar',
        approval: 'explicit',
        // A call costs money per minute and is not retractable once someone has
        // picked up.
        cost: 'high',
        visibility: 'owner',
        pack_tags: [],
    },

    toolMeta: {
        delegate_phone_call: {
            approval: 'explicit',
            approval_action: 'delegate_phone_call',
            approval_reason: 'placing a real phone call to a third party on your behalf',
            approval_detail_fields: CALL_FIELDS,
            approval_action_fields: CALL_FIELDS,
            approval_single_use: true,
            approval_resume: true,
            action_receipt: { retryTarget: (args) => (typeof args.phone === 'string' ? args.phone.trim() : undefined) },
        },
    },

    tools: [
        {
            name: 'delegate_phone_call',
            description:
                'Place a real outbound phone call through a voice agent and return a structured result. ' +
                'The agent is on its own once the call starts — you cannot intervene — so state the goal, ' +
                'the limits, and at least one fallback. If you are missing a detail you would need on the ' +
                'call, ask the user instead of calling.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    phone: { type: Type.STRING, description: 'Number in E.164 format, for example +391234567890.' },
                    task_type: {
                        type: Type.STRING,
                        description: `One of: ${TASK_TYPES.join(', ')}.`,
                    },
                    goal: {
                        type: Type.STRING,
                        description:
                            'What the call must achieve, concretely. "Book a table for two on 5 April at 20:00".',
                    },
                    contact_name: { type: Type.STRING, description: 'Who is being called — person or business.' },
                    service_context: {
                        type: Type.STRING,
                        description: 'What kind of call this is, for the agent\'s framing. "Restaurant reservation".',
                    },
                    important_details: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                        description: 'Facts the agent needs on the call: dates, names, known preferences.',
                    },
                    fallbacks: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                        description:
                            'What to do if the goal cannot be met. Give at least one — without it the agent ' +
                            'will invent something.',
                    },
                    decision_rights: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                        description: 'How far the agent may go on its own. "May accept a delivery fee up to 8 euros".',
                    },
                    hard_blockers: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                        description: 'Lines it must not cross. "Must not give a date of birth".',
                    },
                    must_collect: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                        description: "Facts it must come back with. Defaults to the task type's list.",
                    },
                    forbidden_actions: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                        description: 'Extra restrictions on top of the built-in ones.',
                    },
                    expected_language: {
                        type: Type.STRING,
                        description:
                            'ISO 639-1 code for the call, e.g. "it". Omit to infer it from the number\'s country code.',
                    },
                },
                required: [
                    'phone',
                    'task_type',
                    'goal',
                    'contact_name',
                    'service_context',
                    'important_details',
                    'fallbacks',
                ],
            },
        },
    ],

    handlers: {
        delegate_phone_call: async (args: any, context?: RuntimeExecutionContext): Promise<string> => {
            let call: ReturnType<typeof validateCallArgs>;
            try {
                call = validateCallArgs(args);
            } catch (error) {
                return `[TOOL_RESULT] ${(error as Error).message}`;
            }
            const { phone, task_type: taskType } = call;

            const {
                getVoiceProvider,
                registerRetellProvider,
                buildTaskPayload,
                checkCallAllowed,
                recordCallPlaced,
                runCall,
            } = await import('./index');

            const refusal = checkCallAllowed(phone);
            if (refusal) {
                return `[TOOL_RESULT] ${refusal.reason}`;
            }

            // Registered on first use rather than at boot: an install with no
            // calling configured should not pay for this module at startup.
            registerRetellProvider();
            const provider = getVoiceProvider();

            if (!provider) {
                return (
                    '[TOOL_RESULT] Calling is not configured on this install, so no call was placed. ' +
                    'Setting it up is described in docs/addons.md.'
                );
            }

            const payload = buildTaskPayload(taskType, call);

            const spaceId = resolveSpaceIdFromExecutionContext(context);
            // Counted before dialling: a call that hangs or crashes mid-flight
            // still spent a slot, and undercounting is what lets a crash loop
            // dial without bound.
            recordCallPlaced(phone, taskType, spaceId);

            try {
                const outcome = await runCall(provider, phone, {
                    payload,
                    identity: resolveIdentity(context),
                    metadata: { space_id: spaceId ?? null },
                });
                const result = outcome.structuredResult;
                const terminalFailure = outcome.terminalStatus === 'failed' || result?.status === 'failed';
                const answered = !terminalFailure && result?.status !== 'no_answer';
                const providerGoal =
                    outcome.analysis?.custom_analysis_data?.goal_achieved ?? outcome.analysis?.call_successful;
                const agrees = result && Object.entries(result.agreements);
                const appointment = taskType === 'booking' || taskType === 'appointment';
                const confirmedAppointment = result?.agreements.confirmed_time || result?.agreements.confirmed_date;
                const goalAchieved =
                    answered &&
                    result?.status === 'completed' &&
                    (providerGoal === true || providerGoal === 'true') &&
                    (!appointment || Boolean(confirmedAppointment));
                const message = terminalFailure
                    ? 'The provider accepted the call request and reported that the call failed.'
                    : !answered
                      ? 'The call was attempted. No one answered, so the goal remains open.'
                      : goalAchieved
                        ? [
                              'The call ended and the goal was achieved.',
                              result?.summary,
                              agrees?.length
                                  ? `Agreement: ${agrees.map(([name, value]) => `${name.replaceAll('_', ' ')}: ${String(value)}`).join(', ')}.`
                                  : undefined,
                          ]
                              .filter(Boolean)
                              .join(' ')
                        : providerGoal === false || providerGoal === 'false'
                          ? 'The call ended without achieving the goal.'
                          : 'The call ended. The provider did not confirm whether the goal was achieved.';
                const receipt: ActionReceipt = {
                    message,
                    completed: goalAchieved,
                    evidence: { status: terminalFailure ? 'failed' : 'ended', result },
                };
                context?.reportActionReceipt?.(receipt);

                return `[TOOL_RESULT] ${message}${result ? `\n${JSON.stringify(result, null, 2)}` : ''}`;
            } catch (error) {
                const status = error instanceof CallStageError ? error.phase : 'submission_unknown';
                logWarn('VOICE', 'call_failed', { task_type: taskType, status });
                const receipt: ActionReceipt = {
                    message: callFailures[status],
                    completed: false,
                    retryBlocked: status !== 'not_sent',
                    evidence: { status },
                };
                context?.reportActionReceipt?.(receipt);
                return `[TOOL_RESULT] ${receipt.message}`;
            }
        },
    },
};

export default skill;
