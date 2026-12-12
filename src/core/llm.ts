import { Type, FunctionDeclaration, LLMMessage, LLMRequest, LLMResponse } from './llm-types';
import { generateLLM } from './llm-gateway';
export type { LLMMessage } from './llm-types';
import { SpanKind } from '@opentelemetry/api';
import {
    LLM_PROVIDER,
    LLM_TOOLS_PROVIDER,
    LLM_TOOLS_MODEL,
    LLM_VISION_PROVIDER,
    LLM_VISION_MODEL,
    LLM_EXECUTOR_MODEL,
    LLM_ADVISOR_MODEL,
    OLLAMA_URL,
    OLLAMA_MODEL,
    PIPI_ADVISOR_ENABLED,
    PIPI_ADVISOR_MAX_CALLS_PER_TURN,
} from '../config';
import { logEvent, logTokenUsage, getDailyTokenCost } from '../db';
import { guardLLMCall, reportLLMResult, isOllamaHealthy } from './healthcheck';
import { reportOperationalFailure, reportOperationalRecovery } from '../utils/failure-monitor';
import { logError, logInfo, logWarn, summarizeError, summarizeText } from '../utils/logging';
import { RuntimeExecutionContext } from './runtime-context';
import { LLM_KEY_ENV } from './llm-config';
import { CORE_TOOLBOX_TOOL_DECLARATIONS, handleCoreToolboxTool, isCorePrimitiveBackingTool } from './coretoolbox';
import { executeToolCall } from './tool-executor';
import { reportedToolSuccess } from './tool-result';
import { collectHeartbeatSettings, heartbeatMemoryError, type HeartbeatSettingValues } from './heartbeat-memory';
import { formatActionReceipt, type ActionReceipt } from './action-receipt';
import { isNoSendSentinel } from './assistant-reply';
import { PROGRESS_REACTION, startsWithSocialReaction, stripReactionDirectives } from './message-reactions';
import {
    addSpanAttributes,
    addSpanEvent,
    recordActiveSpanException,
    recordLlmRequest,
    withSpan,
} from '../observability';

// Tools that take a long time and warrant a "working on it" heads-up
const LONG_RUNNING_TOOLS = new Set(['browse_web', 'webrun_execute', 'web', 'family_delegate']);
const FOREGROUND_TURN_INTERRUPTED = new Error('Foreground turn interrupted scheduled initiative');

const ADVISOR_TOOL_NAME = 'consult_advisor';
const MAX_ADVISOR_CONTEXT_TURNS = 8;
const MAX_TOOL_ROUNDS = 4;
const sentDailyCostNotices = new Set<string>();
const MUTATION_KIND_PATTERNS: Array<{
    kind: string;
    toolPattern: RegExp;
    claimPatterns: RegExp[];
}> = [
    {
        kind: 'create',
        toolPattern: /(?:^|_)(?:add|create|apply|attach|link|request)(?:_|$)/i,
        claimPatterns: [
            /(?:^|[^\p{L}\p{N}_])(?:я\s+)?(?:добавил(?:а|и)?|создал(?:а|и)?|применил(?:а|и)?|прикрепил(?:а|и)?)\s+(?:задач[уи]|напоминани[ея]|проект|файл|документ|артефакт|запись|тикет|заявку|ссылку|настройк[уи]|пункт\s+в\s+(?:список|задачи)|товар\s+в\s+список)(?=$|[^\p{L}\p{N}_])/iu,
            /(?:^|[^\p{L}\p{N}_])(?:задач(?:а|и)?|напоминани(?:е|я)|проекты?|файлы?|документы?|артефакты?|записи?|тикеты?|заявки?|ссылки?)\s+(?:добавлен[аоы]?|создан[аоы]?|прикреплен[аоы]?|прикреплён[аоы]?)(?=$|[^\p{L}\p{N}_])/iu,
            /\b(?:I(?:'ve| have)?\s+)?(?:added|created|applied|attached|linked)\s+(?:the\s+|a\s+)?(?:task|reminder|project|file|document|artifact|record|ticket|request|link|setting)\b/i,
        ],
    },
    {
        kind: 'update',
        toolPattern: /(?:^|_)(?:update|set|edit|mark|complete|pause|resume|open|close|resolve|upsert|learn)(?:_|$)/i,
        claimPatterns: [
            /(?:^|[^\p{L}\p{N}_])(?:я\s+)?(?:обновил(?:а|и)?|изменил(?:а|и)?|отметил(?:а|и)?|выполнил(?:а|и)?|закрыл(?:а|и)?|поставил(?:а|и)?|перен[её]с(?:ла|ли)?)\s+(?:статус|задач[уи]|напоминани[ея]|проект|файл|документ|артефакт|запись|роль|политику|настройк[уи]|пункт|товар|встречу|дедлайн)(?=$|[^\p{L}\p{N}_])/iu,
            /(?:^|[^\p{L}\p{N}_])(?:статусы?|задач(?:а|и)?|напоминани(?:е|я)|проекты?|файлы?|документы?|артефакты?|записи?|роли?|политики?|настройки?|пункты?|товары?|встречи?|дедлайны?)\s+(?:обновлен[аоы]?|обновлён[аоы]?|изменен[аоы]?|изменён[аоы]?|отмечен[аоы]?|выполнен[аоы]?)(?=$|[^\p{L}\p{N}_])/iu,
            /\b(?:I(?:'ve| have)?\s+)?(?:updated|changed|edited|marked|completed|closed|moved|paused|resumed)\s+(?:the\s+|a\s+)?(?:status|task|reminder|project|file|document|artifact|record|role|policy|setting|item|meeting|deadline)\b/i,
        ],
    },
    {
        kind: 'delete',
        toolPattern: /(?:^|_)(?:delete|remove|clear|cancel|detach|unlink|archive)(?:_|$)/i,
        claimPatterns: [
            /(?:^|[^\p{L}\p{N}_])(?:я\s+)?(?:удалил(?:а|и)?|очистил(?:а|и)?|отменил(?:а|и)?|архивировал(?:а|и)?)\s+(?:все\s+)?(?:задач[уи]|напоминани[ея]|проект|файл|документ|артефакт|запись|сообщени[ея]|список|пункт|товар|встречу)(?=$|[^\p{L}\p{N}_])/iu,
            /(?:^|[^\p{L}\p{N}_])(?:задач(?:а|и)?|напоминани(?:е|я)|проекты?|файлы?|документы?|артефакты?|записи?|сообщени(?:е|я)|списки?|пункты?|товары?|встречи?)\s+(?:удален[аоы]?|удалён[аоы]?|очищен[аоы]?|отменен[аоы]?|отменён[аоы]?)(?=$|[^\p{L}\p{N}_])/iu,
            /(?:^|[^\p{L}\p{N}_])истори[яю]\s+сообщений[^.!?\n]{0,80}\s(?:удален[аоы]?|удалён[аоы]?|очищен[аоы]?)(?=$|[^\p{L}\p{N}_])/iu,
            /(?:^|[^\p{L}\p{N}_])(?:список\s+(?:задач|дел|напоминаний)\s+(?:теперь\s+)?пуст)(?=$|[^\p{L}\p{N}_])/iu,
            /\b(?:I(?:'ve| have)?\s+)?(?:deleted|removed|cleared|cancelled|canceled|detached|unlinked|archived)\s+(?:the\s+|a\s+)?(?:task|reminder|project|file|document|artifact|record|message|list|item|meeting)\b/i,
        ],
    },
    {
        kind: 'save',
        toolPattern: /(?:^|_)(?:remember|save|write|append|record|log)(?:_|$)/i,
        claimPatterns: [
            /(?:^|[^\p{L}\p{N}_])(?:я\s+)?(?:сохранил(?:а|и)?|записал(?:а|и)?|зафиксировал(?:а|и)?|запомнил(?:а|и)?|сохранен[оаы]?|сохранён[оаы]?|записан[оаы]?|зафиксирован[оаы]?)(?=$|[^\p{L}\p{N}_])/iu,
            /(?:^|[^\p{L}\p{N}_])(?:я\s+)?(?:завершил(?:а|и)?\s+сбор|собрал(?:а|и)?|структурировал(?:а|и)?)\s+(?:данные|транскрипт(?:ы|ов)?|инициативы|решения|контекст)(?=$|[^\p{L}\p{N}_])/iu,
            /(?:^|[^\p{L}\p{N}_])(?:все\s+)?(?:данные|транскрипты|инициативы|решения)\s+(?:собраны|структурированы|сохранены|зафиксированы)(?=$|[^\p{L}\p{N}_])/iu,
            /\b(?:I(?:'ve| have)?\s+)?(?:saved|wrote|written|recorded|logged|remembered)\b/i,
        ],
    },
    {
        kind: 'schedule',
        toolPattern: /(?:^|_)(?:schedule|remind|reminder|task_create|set_reminder)(?:_|$)/i,
        claimPatterns: [
            /(?:^|[^\p{L}\p{N}_])(?:я\s+)?(?:установил(?:а|и)?|запланировал(?:а|и)?|назначил(?:а|и)?)\s+(?:новое\s+)?(?:напоминание|задачу|встречу)(?=$|[^\p{L}\p{N}_])/iu,
            /(?:^|[^\p{L}\p{N}_])(?:напоминание|задача|встреча)\s+(?:успешно\s+)?(?:установлен[оа]?|создан[оа]?|запланирован[оа]?|назначен[оа]?)(?=$|[^\p{L}\p{N}_])/iu,
            /\b(?:I(?:'ve| have)?\s+)?(?:set|scheduled)\s+(?:the\s+|a\s+)?(?:reminder|task|meeting)\b/i,
        ],
    },
    {
        kind: 'send',
        toolPattern: /(?:^|_)(?:send|message|notify|call)(?:_|$)/i,
        claimPatterns: [
            /(?:^|[^\p{L}\p{N}_])(?:я\s+)?(?:отправил(?:а|и)?|послал(?:а|и)?|уведомил(?:а|и)?|позвонил(?:а|и)?|отправлен[оаы]?)(?=$|[^\p{L}\p{N}_])/iu,
            /\b(?:I(?:'ve| have)?\s+)?(?:sent|notified|called)\b/i,
        ],
    },
];
const TOOL_RESULT_FAILURE_PATTERN =
    /\b(?:error executing|no handler found|approval required|blocked|requires\b|permission|denied|not found|could not|couldn't|cannot|can't|failed|failure|unavailable|disabled|invalid|unknown|no changes?|nothing (?:was )?(?:changed|deleted|removed|updated))\b/i;
const MUTATION_REQUEST_PATTERN =
    /(?:^|[^\p{L}\p{N}_])(?:удал(?:и|ить|ил)|очист(?:и|ить|ил)|обнов(?:и|ить|ил)|созда(?:й|ть|л)|установ(?:и|ить|ил)|зафиксир(?:уй|овать|овал)|отмет(?:ь|ить|ил)|добав(?:ь|ить|ил)|сохран(?:и|ить|ил)|отправ(?:ь|ить|ил)|измен(?:и|ить|ил)|перен(?:еси|ести|ес|ёс)|закр(?:ой|ыть|ыл)|выполн(?:и|ить|ил)|напомни|поставь|запиши|delete|clear|update|create|set|record|mark|add|save|send|change|move|close|complete|schedule|cancel)(?=$|[^\p{L}\p{N}_])/iu;

const LIST_SKILLS_TOOL: FunctionDeclaration = {
    name: 'list_skills',
    description: 'List all currently loaded skills and their capabilities.',
    parameters: { type: Type.OBJECT, properties: {} },
};

const ADVISOR_TOOL: FunctionDeclaration = {
    name: ADVISOR_TOOL_NAME,
    description:
        'Ask the stronger advisor model for strategic guidance on a hard subproblem. Use sparingly and only when you are materially uncertain about the best next step.',
    parameters: {
        type: Type.OBJECT,
        properties: {
            question: {
                type: Type.STRING,
                description: 'A focused question about the difficult part of the task.',
            },
            current_plan: {
                type: Type.STRING,
                description: 'Optional summary of your current plan, hypothesis, or intended next step.',
            },
            known_constraints: {
                type: Type.STRING,
                description: 'Optional constraints, risks, or findings that the advisor should account for.',
            },
        },
        required: ['question'],
    },
};

function trimAdvisorText(value: string | undefined, maxLength: number): string {
    const normalized = (value || '').replace(/\s+/g, ' ').trim();
    if (!normalized) return '';
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

function renderAdvisorConversationSnippet(conversationHistory: LLMMessage[]): string {
    return conversationHistory
        .slice(-MAX_ADVISOR_CONTEXT_TURNS)
        .map((turn) => {
            const calls = (turn.toolCalls || [])
                .map((call) => `[tool_call] ${call.name} ${JSON.stringify(call.args)}`)
                .join('\n');
            return `${turn.role.toUpperCase()}:\n${trimAdvisorText(turn.content, 1200)}${calls ? `\n${calls}` : ''}`;
        })
        .join('\n\n');
}

function buildExecutorSystemInstruction(
    systemInstruction?: string,
    noToolsAvailable: boolean = false
): string | undefined {
    const advisorEnabled = PIPI_ADVISOR_ENABLED && Boolean(LLM_ADVISOR_MODEL?.trim());
    const parts: string[] = [];

    if (systemInstruction?.trim()) {
        parts.push(systemInstruction.trim());
    }

    parts.push(
        [
            'Execution integrity policy:',
            '- Never say or imply that you changed data, created or cancelled a reminder, updated a status, saved memory or a file, deleted anything, or sent a message unless a successful tool result in this same turn proves that exact action happened.',
            '- A plan, intention, recommendation, or remembered conversation is not execution. Clearly distinguish proposed work from completed work.',
            '- If the required tool was unavailable, blocked, failed, or was not called, say briefly that the action was not completed. Never manufacture a success receipt.',
        ].join('\n')
    );

    if (noToolsAvailable) {
        parts.push(
            [
                'Tool availability for this turn:',
                '- No functions or tools are available in this turn. Do not attempt a function call.',
                '- You may still answer, draft, reason, or propose a plan. If the user asks for an external action, state briefly that it was not completed.',
            ].join('\n')
        );
    }

    if (advisorEnabled) {
        parts.push(
            [
                'Internal execution policy:',
                `- You are the executor model. Do the work yourself by default.`,
                `- If you hit a genuinely difficult ambiguity, conflicting evidence, or a high-stakes planning fork, you may call "${ADVISOR_TOOL_NAME}" for strategy.`,
                `- Keep advisor questions focused and concrete, and use the advisor at most ${PIPI_ADVISOR_MAX_CALLS_PER_TURN} time(s) for this user turn.`,
                '- Do not use the advisor for routine drafting, simple lookups, or cosmetic rewrites.',
                '- After receiving advisor guidance, continue the task yourself and give the final answer in your own voice.',
            ].join('\n')
        );
    }

    return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function inferMutationKinds(toolName: string, toolArgs?: any): Set<string> {
    const operation = typeof toolArgs?.operation === 'string' ? toolArgs.operation : '';
    const action = typeof toolArgs?.action === 'string' ? toolArgs.action : '';
    const subject = `${toolName} ${operation} ${action}`.trim();
    const kinds = new Set<string>();

    for (const candidate of MUTATION_KIND_PATTERNS) {
        if (candidate.toolPattern.test(subject)) {
            kinds.add(candidate.kind);
        }
    }
    if (toolName === 'followup_create') {
        kinds.add('save');
        kinds.add('schedule');
    }
    if (toolName === 'followup_cancel') kinds.add('update');
    if (toolName === 'grounding_add_override') {
        kinds.add('save');
        kinds.add('update');
    }

    return kinds;
}

function isSuccessfulToolResult(toolName: string, result: string): boolean {
    const reported = reportedToolSuccess(toolName, result);
    if (reported !== undefined) return reported;

    if (toolName === 'grounding_add_override') {
        // This handler returns the active record after the database upsert.
        // Its user-authored content can legitimately contain words such as "disabled".
        return /^\[TOOL_RESULT\] Grounding override #\d+ is active for /u.test(result);
    }

    const normalized = result.replace(/\s+/g, ' ').trim();
    if (!normalized || TOOL_RESULT_FAILURE_PATTERN.test(normalized)) return false;
    if (/\b(?:cleared|updated|removed|deleted|cancelled|canceled)\s+0\b/i.test(normalized)) return false;
    return true;
}

function findClaimedMutationKinds(text: string): Set<string> {
    const kinds = new Set<string>();

    for (const candidate of MUTATION_KIND_PATTERNS) {
        if (candidate.claimPatterns.some((pattern) => pattern.test(text))) {
            kinds.add(candidate.kind);
        }
    }

    return kinds;
}

function truthfulNonExecutionMessage(latestUserMessage: string): string {
    if (/[а-яё]/i.test(latestUserMessage)) {
        return 'Не выполнил: в этом ходе не было успешного инструмента, изменяющего данные.';
    }
    return 'Not completed: no data-changing tool succeeded in this turn.';
}

export function enforceExecutionIntegrity(
    draft: string,
    latestUserMessage: string,
    successfulMutationKinds: Set<string>
): { text: string; guarded: boolean; removedSections: number } {
    const sections = draft.split(/(\n{2,})/);
    let removedSections = 0;

    const kept = sections.filter((section) => {
        if (/^\n{2,}$/.test(section)) return true;
        const claimedKinds = findClaimedMutationKinds(section);
        if (claimedKinds.size === 0) return true;

        const unsupported = [...claimedKinds].some((kind) => !successfulMutationKinds.has(kind));
        if (unsupported) {
            removedSections += 1;
            return false;
        }
        return true;
    });

    if (removedSections === 0) {
        return { text: draft, guarded: false, removedSections: 0 };
    }

    const sanitized = kept
        .join('')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    const requestedMutation = MUTATION_REQUEST_PATTERN.test(latestUserMessage);
    const notice = truthfulNonExecutionMessage(latestUserMessage);
    const text = requestedMutation ? [sanitized, notice].filter(Boolean).join('\n\n') : sanitized || notice;

    return { text, guarded: true, removedSections };
}

async function handleMetaTool(
    callName: string,
    args: any,
    context?: RuntimeExecutionContext,
    handlers?: Record<string, (args: any, context?: RuntimeExecutionContext) => Promise<string>>,
    onStart?: () => void
): Promise<string | null> {
    if (callName === 'list_skills') {
        const { getRegisteredCapabilitiesForContext } = await import('../skills/_registry');
        const skills = getRegisteredCapabilitiesForContext(context);
        return skills.map((s: any) => `${s.skill}: ${s.description} (${s.tools.length} tools)`).join('\n');
    }
    if (callName === 'request_new_skill' || callName === 'clear_skill_requests') {
        const { getRegisteredHandlersForContext } = await import('../skills/_registry');
        const handlers = getRegisteredHandlersForContext(context);
        if (callName === 'request_new_skill' && handlers.atelier_request_capability) {
            return await handlers.atelier_request_capability(
                {
                    capability_gap: args.capability_gap || args.skill_name,
                    skill_name: args.skill_name,
                    user_title: args.user_title,
                    description: args.description,
                    user_request: args.user_request,
                    hardware_needed: args.hardware_needed,
                },
                context
            );
        }
        if (callName === 'clear_skill_requests' && handlers.atelier_clear_requests) {
            return await handlers.atelier_clear_requests({}, context);
        }
    }

    if (handlers) {
        const coreResult = await handleCoreToolboxTool(callName, args, context, handlers, onStart);
        if (coreResult !== null) {
            return coreResult;
        }
    }

    return null;
}

function tryOfflineFallback(_text: string): string | null {
    return null;
}

function isModelRateLimited(error?: { status?: number; message?: string } | null): boolean {
    return error?.status === 429 || /\b(?:HTTP 429|429 Too Many Requests)\b/i.test(error?.message || '');
}

async function sendContextProgressSignal(context: RuntimeExecutionContext): Promise<void> {
    const runtime = await import('../channels/runtime');
    await runtime.sendContextTyping(context);
}

async function notifyDailyCost(text: string): Promise<void> {
    const runtime = await import('../channels/runtime');
    await runtime.notifyPrimaryHousehold(text);
}

function claimDailyCostNotice(tier: 'near_limit' | 'over_limit'): boolean {
    const day = new Date().toISOString().slice(0, 10);
    const key = `${day}:${tier}`;
    if (sentDailyCostNotices.has(key)) return false;
    sentDailyCostNotices.add(key);

    for (const existing of sentDailyCostNotices) {
        if (!existing.startsWith(`${day}:`)) sentDailyCostNotices.delete(existing);
    }
    return true;
}

export async function processWithLLM(
    messages: LLMMessage[],
    {
        foregroundReaction,
        ...context
    }: RuntimeExecutionContext & {
        foregroundReaction?: { requiresText: boolean; onLongToolStart?(): void };
    }
): Promise<{ text: string; failure?: string; modelUnavailable?: true; suppressed?: 'foreground-turn' }> {
    const latestUserMessage = messages.filter((message) => message.role === 'user').pop()?.content || '';
    return await withSpan(
        'llm.process',
        {
            attributes: {
                user_id: context.userId,
                space_id: context.spaceId,
                channel: context.channel,
                channel_ref: context.channelRef || context.chatId,
                task_id: context.taskId,
                message_count: messages.length,
                ...summarizeText(latestUserMessage),
            },
        },
        async () => {
            const startedMs = Date.now();
            let finalProvider: string = LLM_PROVIDER;
            let finalModel = LLM_EXECUTOR_MODEL;
            let finalStatus = 'ok';
            const checkForegroundTurn = () => {
                if (context.scheduledInitiative?.interrupted()) throw FOREGROUND_TURN_INTERRUPTED;
            };

            try {
                checkForegroundTurn();
                logInfo('LLM', 'request_started', {
                    message_count: messages.length,
                    ...summarizeText(latestUserMessage),
                });

                const blocked = guardLLMCall();
                if (blocked) {
                    finalProvider = 'guard';
                    finalStatus = 'blocked';
                    addSpanAttributes({ 'app.llm.blocked': true, 'app.llm.block_reason': blocked });
                    logWarn('LLM', 'blocked_by_guard', { reason: blocked });
                    const offline = tryOfflineFallback(latestUserMessage);
                    if (offline && !context.scheduledInitiative) return { text: offline };
                    return {
                        text: `LLM сейчас недоступен: ${blocked}`,
                        ...(context.scheduledInitiative ? { failure: blocked } : {}),
                    };
                }

                const originalSystemInstruction = messages.find((m) => m.role === 'system')?.content;
                const noToolsAvailable = Array.isArray(context.allowedTools) && context.allowedTools.length === 0;
                const systemInstruction = buildExecutorSystemInstruction(originalSystemInstruction, noToolsAvailable);
                const advisorEnabled = PIPI_ADVISOR_ENABLED && Boolean(LLM_ADVISOR_MODEL?.trim());
                addSpanAttributes({
                    'app.llm.executor_model': LLM_EXECUTOR_MODEL,
                    'app.llm.advisor_enabled': advisorEnabled,
                    'app.llm.advisor_model': advisorEnabled ? LLM_ADVISOR_MODEL : 'disabled',
                });

                const conversationHistory: LLMMessage[] = messages
                    .filter((m) => m.role !== 'system')
                    .map((m) => ({ ...m }));
                if (conversationHistory.length === 0) {
                    conversationHistory.push({ role: 'user', content: 'Start.' });
                }

                const { getRegisteredToolsForContext, getRegisteredHandlersForContext, getActionReceiptPolicyForTool } =
                    await import('../skills/_registry');
                const registeredSkillTools = getRegisteredToolsForContext(context);
                const hasExplicitToolAllowlist = Array.isArray(context.allowedTools);
                const skillTools = hasExplicitToolAllowlist
                    ? registeredSkillTools
                    : registeredSkillTools.filter((tool) => !isCorePrimitiveBackingTool(tool.name));
                const defaultTools = advisorEnabled
                    ? [...CORE_TOOLBOX_TOOL_DECLARATIONS, LIST_SKILLS_TOOL, ADVISOR_TOOL]
                    : [...CORE_TOOLBOX_TOOL_DECLARATIONS, LIST_SKILLS_TOOL];
                const additionalTools = hasExplicitToolAllowlist
                    ? defaultTools.filter((tool) => !!tool.name && context.allowedTools!.includes(tool.name))
                    : defaultTools;
                const allTools = [...skillTools, ...additionalTools];
                const toolsExposed = allTools.length > 0;
                const executorProvider = toolsExposed ? LLM_TOOLS_PROVIDER : LLM_PROVIDER;
                const executorModel = toolsExposed ? LLM_TOOLS_MODEL : LLM_EXECUTOR_MODEL;
                finalProvider = executorProvider;
                finalModel = executorModel;
                addSpanAttributes({
                    'app.llm.provider': executorProvider,
                    'app.llm.model': executorModel,
                    'app.llm.executor_model': executorModel,
                });
                addSpanAttributes({ 'app.llm.tool_declarations': allTools.length });
                addSpanAttributes({
                    'app.llm.backing_tool_declarations_hidden': registeredSkillTools.length - skillTools.length,
                });

                const trackTokens = (model: string, resp: LLMResponse) => {
                    const inputTokens = resp?.usage?.inputTokens || 0;
                    const outputTokens = resp?.usage?.outputTokens || 0;
                    if (inputTokens > 0 || outputTokens > 0 || resp.usage.costUsd !== undefined) {
                        // Attributed to the space whose turn this is, so the
                        // dashboard can say which conversation costs money.
                        // Undefined for work that belongs to no conversation.
                        logTokenUsage(model, inputTokens, outputTokens, context.spaceId, resp.usage.costUsd);
                    }
                };

                const isDeepInitiativeTurn =
                    /(?:^|[:_-])daily_initiative(?:$|[:_-])/i.test(context.taskId || '') ||
                    (context.taskId || '').startsWith('system:atelier-self-review:');
                const baseConfig = {
                    system: systemInstruction,
                    tools: allTools.length > 0 ? allTools : undefined,
                    temperature: isDeepInitiativeTurn ? 0.4 : 0.3,
                    reasoning: isDeepInitiativeTurn ? ('high' as const) : undefined,
                };

                const generate = async (request: LLMRequest, mode: 'executor' | 'advisor') => {
                    checkForegroundTurn();
                    const result = await withSpan(
                        'llm.gateway.generate',
                        {
                            kind: SpanKind.CLIENT,
                            attributes: {
                                provider: request.provider ?? LLM_PROVIDER,
                                model: request.model,
                                mode,
                                history_turns: request.messages.length,
                                has_tools: Boolean(request.tools?.length),
                            },
                        },
                        async () => {
                            const candidate = await generateLLM(request);
                            trackTokens(request.model, candidate);
                            addSpanAttributes({
                                'app.llm.finish_reason': candidate.finishReason || 'N/A',
                                'app.llm.tool_calls': candidate.toolCalls.length,
                                'app.llm.has_text': Boolean(candidate.text),
                            });
                            return candidate;
                        }
                    );
                    checkForegroundTurn();
                    return result;
                };
                const callModel = async (
                    model: string,
                    history: LLMMessage[],
                    extra?: Partial<LLMRequest> & { system?: string }
                ) => {
                    const config = { ...baseConfig, ...extra };
                    return await generate(
                        {
                            ...config,
                            provider: executorProvider,
                            model,
                            messages: [
                                ...(config.system ? [{ role: 'system' as const, content: config.system }] : []),
                                ...history,
                            ],
                        },
                        'executor'
                    );
                };
                const attempts = [
                    { model: executorModel, label: executorModel },
                    {
                        model: executorModel,
                        label: `${executorModel}-retry`,
                        extra: { reasoning: 'minimal' as const },
                    },
                ];

                let response: LLMResponse | null = null;
                let lastError: any = null;
                let usedModel = attempts[0].model;

                const isEmptyResponse = (resp: LLMResponse): boolean => {
                    if (!resp) return true;
                    try {
                        const hasText = !!resp.text;
                        const hasTools = resp.toolCalls && resp.toolCalls.length > 0;
                        if (!hasText && !hasTools) {
                            const calls = resp.toolCalls;
                            logInfo('LLM', 'empty_response_parts', {
                                tool_count: calls?.length ?? 0,
                            });
                            return true;
                        }
                        return false;
                    } catch {
                        return true;
                    }
                };

                for (const att of attempts) {
                    try {
                        const candidate: any = await callModel(att.model, conversationHistory, att.extra);

                        if (isEmptyResponse(candidate)) {
                            logWarn('LLM', 'empty_response', {
                                model: att.label,
                                finish_reason: candidate?.finishReason || 'N/A',
                            });
                            continue;
                        }

                        response = candidate;
                        usedModel = att.model;
                        finalModel = att.model;
                        addSpanAttributes({ 'app.llm.provider': executorProvider, 'app.llm.model': att.model });
                        logInfo('LLM', 'response_received', {
                            model: att.label,
                            has_text: Boolean(candidate?.text),
                            tool_calls: candidate?.toolCalls?.length || 0,
                            finish_reason: candidate?.finishReason || 'N/A',
                        });
                        break;
                    } catch (err: any) {
                        checkForegroundTurn();
                        lastError = err;
                        if (isModelRateLimited(err)) {
                            const delay = 2000 + Math.random() * 1000;
                            addSpanEvent('llm.rate_limited', {
                                model: att.label,
                                retry_delay_ms: Math.round(delay),
                            });
                            logWarn('LLM', 'rate_limited', {
                                model: att.label,
                                retry_delay_ms: Math.round(delay),
                            });
                            await new Promise((r) => setTimeout(r, delay));
                        }

                        logWarn('LLM', 'attempt_failed', {
                            model: att.label,
                            ...summarizeError(err),
                        });
                    }
                }

                if (!response) {
                    checkForegroundTurn();
                    logError('LLM', 'all_llm_attempts_exhausted', summarizeError(lastError));
                    reportLLMResult(false);

                    if (!toolsExposed && isOllamaHealthy()) {
                        try {
                            finalProvider = 'ollama';
                            finalModel = OLLAMA_MODEL;
                            logInfo('LLM', 'ollama_fallback_start', { model: OLLAMA_MODEL });
                            const ollamaPrompt = [
                                systemInstruction || '',
                                ...messages
                                    .filter((m) => m.role !== 'system')
                                    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`),
                            ].join('\n');

                            const controller = new AbortController();
                            const timeout = setTimeout(() => controller.abort(), 30000);

                            const ollamaRes = await withSpan(
                                'llm.ollama.generate',
                                {
                                    kind: SpanKind.CLIENT,
                                    attributes: {
                                        provider: 'ollama',
                                        model: OLLAMA_MODEL,
                                    },
                                },
                                async () => {
                                    return await fetch(`${OLLAMA_URL}/api/generate`, {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({
                                            model: OLLAMA_MODEL,
                                            prompt: ollamaPrompt,
                                            stream: false,
                                        }),
                                        signal: controller.signal,
                                    });
                                }
                            );
                            clearTimeout(timeout);
                            checkForegroundTurn();

                            if (ollamaRes.ok) {
                                const ollamaData = await ollamaRes.json();
                                checkForegroundTurn();
                                const ollamaText = ollamaData.response?.trim();
                                if (ollamaText) {
                                    addSpanAttributes({ 'app.llm.provider': 'ollama', 'app.llm.model': OLLAMA_MODEL });
                                    logInfo('LLM', 'ollama_fallback_complete', summarizeText(ollamaText));
                                    logTokenUsage(
                                        `ollama:${OLLAMA_MODEL}`,
                                        ollamaData.prompt_eval_count || 0,
                                        ollamaData.eval_count || 0,
                                        context.spaceId
                                    );
                                    return { text: ollamaText };
                                }
                            }
                            logWarn('LLM', 'ollama_fallback_empty', { status: ollamaRes.status });
                        } catch (ollamaErr: any) {
                            checkForegroundTurn();
                            logError('LLM', 'ollama_fallback_failed', summarizeError(ollamaErr));
                        }
                    }

                    finalStatus = 'upstream_unavailable';
                    finalProvider = finalProvider === 'ollama' ? 'ollama' : executorProvider;
                    reportOperationalFailure('llm', lastError?.message || 'all LLM attempts exhausted');
                    if (isModelRateLimited(lastError) && !context.taskId && !context.scheduledInitiative) {
                        return {
                            text: /[а-яё]/i.test(latestUserMessage)
                                ? 'Сейчас модель перегружена. Попробуй чуть позже.'
                                : 'The model is busy right now. Please try again shortly.',
                            modelUnavailable: true,
                        };
                    }
                    if (toolsExposed) {
                        return {
                            text: `Маршрут инструментов ${executorProvider}/${executorModel} сейчас недоступен. Проверь ${LLM_KEY_ENV[executorProvider]} и настройки маршрута.`,
                            modelUnavailable: true,
                            ...(context.scheduledInitiative ? { failure: 'upstream unavailable' } : {}),
                        };
                    }
                    const offline = tryOfflineFallback(latestUserMessage);
                    if (offline && !context.scheduledInitiative) return { text: offline };
                    return {
                        text: 'Сейчас не удалось получить ответ от модели. Проверь LLM/Ollama и попробуй ещё раз.',
                        modelUnavailable: true,
                        ...(context.scheduledInitiative ? { failure: 'upstream unavailable' } : {}),
                    };
                }

                reportLLMResult(true);
                reportOperationalRecovery('llm');
                logInfo('LLM', 'response_ready', {
                    has_text: Boolean(response?.text),
                    tool_calls: response?.toolCalls?.length || 0,
                    finish_reason: response?.finishReason || 'N/A',
                });

                const handlers = getRegisteredHandlersForContext(context);
                let advisorCalls = 0;

                const consultAdvisor = async (args: any): Promise<string> => {
                    if (!advisorEnabled) {
                        return '[ADVISOR_NOTE] Advisor strategy is disabled for this runtime. Continue with your own reasoning.';
                    }

                    if (advisorCalls >= PIPI_ADVISOR_MAX_CALLS_PER_TURN) {
                        return '[ADVISOR_NOTE] Advisor budget for this turn is already used. Continue without another consultation.';
                    }

                    const question = trimAdvisorText(typeof args?.question === 'string' ? args.question : '', 1200);
                    if (!question) {
                        return '[ADVISOR_NOTE] Advisor needs a focused question. Continue with your own best plan.';
                    }

                    advisorCalls += 1;
                    const advisorStartedMs = Date.now();
                    let advisorStatus = 'ok';
                    const currentPlan = trimAdvisorText(
                        typeof args?.current_plan === 'string' ? args.current_plan : '',
                        1200
                    );
                    const knownConstraints = trimAdvisorText(
                        typeof args?.known_constraints === 'string' ? args.known_constraints : '',
                        1200
                    );
                    const recentConversation = renderAdvisorConversationSnippet(conversationHistory);

                    addSpanEvent('llm.advisor_consult_start', {
                        advisor_call: advisorCalls,
                        advisor_model: LLM_ADVISOR_MODEL,
                    });
                    logInfo('LLM', 'advisor_consult_start', {
                        advisor_call: advisorCalls,
                        advisor_model: LLM_ADVISOR_MODEL,
                        ...summarizeText(question),
                    });

                    const advisorPrompt = [
                        'The executor model is requesting strategic guidance for a difficult moment.',
                        `Latest user request:\n${trimAdvisorText(latestUserMessage, 1600) || 'N/A'}`,
                        originalSystemInstruction
                            ? `Relevant system instructions:\n${trimAdvisorText(originalSystemInstruction, 1800)}`
                            : '',
                        currentPlan ? `Executor plan so far:\n${currentPlan}` : '',
                        knownConstraints ? `Constraints and findings:\n${knownConstraints}` : '',
                        recentConversation ? `Recent conversation:\n${recentConversation}` : '',
                        `Focused question:\n${question}`,
                    ]
                        .filter(Boolean)
                        .join('\n\n');

                    try {
                        const advisorResponse = await generate(
                            {
                                provider: LLM_PROVIDER,
                                model: LLM_ADVISOR_MODEL,
                                messages: [
                                    {
                                        role: 'system',
                                        content:
                                            'You are the internal advisor for another model. Give concise strategic guidance only. Do not address the end user, do not call tools, and do not solve the whole task end-to-end. Reply with three short sections: Assessment, Recommended next step, Watch-outs.',
                                    },
                                    { role: 'user', content: advisorPrompt },
                                ],
                                temperature: 0.2,
                            },
                            'advisor'
                        );

                        const advisorText = trimAdvisorText(advisorResponse?.text, 2400);

                        if (!advisorText) {
                            advisorStatus = 'empty';
                            logWarn('LLM', 'advisor_consult_empty', { advisor_model: LLM_ADVISOR_MODEL });
                            return '[ADVISOR_NOTE] Advisor returned no guidance. Continue with your own reasoning.';
                        }

                        addSpanEvent('llm.advisor_consult_complete', {
                            advisor_call: advisorCalls,
                            advisor_model: LLM_ADVISOR_MODEL,
                            ...summarizeText(advisorText),
                        });
                        logInfo('LLM', 'advisor_consult_complete', {
                            advisor_call: advisorCalls,
                            advisor_model: LLM_ADVISOR_MODEL,
                            ...summarizeText(advisorText),
                        });
                        return advisorText;
                    } catch (err: any) {
                        checkForegroundTurn();
                        advisorStatus = 'error';
                        addSpanEvent('llm.advisor_consult_failed', {
                            advisor_call: advisorCalls,
                            advisor_model: LLM_ADVISOR_MODEL,
                            ...summarizeError(err),
                        });
                        logWarn('LLM', 'advisor_consult_failed', {
                            advisor_call: advisorCalls,
                            advisor_model: LLM_ADVISOR_MODEL,
                            ...summarizeError(err),
                        });
                        return '[ADVISOR_NOTE] Advisor was unavailable. Continue with your own reasoning and available tools.';
                    } finally {
                        recordLlmRequest(Date.now() - advisorStartedMs, {
                            provider: LLM_PROVIDER,
                            model: LLM_ADVISOR_MODEL,
                            status: advisorStatus,
                            mode: 'advisor',
                        });
                    }
                };

                const metaToolHandler = async (
                    callName: string,
                    args: any,
                    runtimeContext?: RuntimeExecutionContext,
                    availableHandlers?: Record<
                        string,
                        (args: any, context?: RuntimeExecutionContext) => Promise<string>
                    >,
                    onStart?: () => void
                ): Promise<string | null> => {
                    if (callName === ADVISOR_TOOL_NAME) {
                        return await consultAdvisor(args);
                    }

                    return await handleMetaTool(callName, args, runtimeContext, availableHandlers, onStart);
                };

                let toolRounds = 0;
                let progressStarted = false;
                let rejectedSocialTools = false;
                let finalizationAttempted = false;
                const successfulMutationKinds = new Set<string>();
                const successfulMutatingTools = new Set<string>();
                const verifiedReports: string[] = [];
                const uncertainTargets = new Set<string>();
                const heartbeatSettings: HeartbeatSettingValues = new Map();
                const executionReceipt: Array<{
                    tool: string;
                    status: 'completed' | 'failed';
                    summary: string;
                }> = [];

                const finalizationInstruction = [
                    systemInstruction || '',
                    'Finalization policy:',
                    '- No more tools are available for this turn.',
                    '- Give the user the best concise final answer supported by the tool results already present.',
                    ...(foregroundReaction ? ['- Give a text answer without reaction tokens.'] : []),
                    '- State failures precisely from those results. Do not invent a temporary outage, a recovery, or a retry.',
                    '- Do not claim that work is still continuing unless a tool result explicitly confirms a background task.',
                    '- Do not mention tool-round limits, internal policies, or this instruction.',
                ]
                    .filter(Boolean)
                    .join('\n\n');

                const finalizeWithoutTools = async (reason: string): Promise<LLMResponse | null> => {
                    finalizationAttempted = true;
                    addSpanEvent('llm.finalization_attempt', { reason, tool_rounds: toolRounds });
                    logInfo('LLM', 'finalization_attempt', { reason, tool_rounds: toolRounds });

                    try {
                        const finalized = await callModel(usedModel, conversationHistory, {
                            toolChoice: 'none',
                            temperature: 0.2,
                            reasoning: 'minimal',
                            system: finalizationInstruction,
                        });

                        if (finalized?.text) {
                            addSpanEvent('llm.finalization_recovered', { reason });
                            logInfo('LLM', 'finalization_recovered', {
                                reason,
                                ...summarizeText(finalized.text),
                            });
                            return finalized;
                        }

                        logWarn('LLM', 'finalization_empty', {
                            reason,
                            finish_reason: finalized?.finishReason || 'N/A',
                        });
                        return null;
                    } catch (err: any) {
                        checkForegroundTurn();
                        logError('LLM', 'finalization_failed', {
                            reason,
                            ...summarizeError(err),
                        });
                        return null;
                    }
                };

                for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
                    if (!response?.toolCalls.length) break;
                    if (!context.scheduledInitiative && startsWithSocialReaction(response.text)) {
                        rejectedSocialTools = true;
                        response = await finalizeWithoutTools('reaction_cannot_authorize_tools');
                        break;
                    }

                    toolRounds = round + 1;
                    addSpanEvent('llm.tool_round', {
                        round: toolRounds,
                        tool_count: response.toolCalls.length,
                    });
                    logInfo('LLM', 'tool_round', {
                        round: toolRounds,
                        tools: response.toolCalls.map((c: any) => c.name),
                    });

                    const toolResults: LLMMessage[] = [];
                    collectHeartbeatSettings(response.toolCalls, heartbeatSettings);

                    const hasLongTool = response.toolCalls.some((c: any) => LONG_RUNNING_TOOLS.has(c.name));
                    const wantsProgressReaction =
                        hasLongTool &&
                        foregroundReaction?.onLongToolStart &&
                        response.text.trim() === PROGRESS_REACTION;
                    if (hasLongTool && !context.scheduledInitiative && !wantsProgressReaction && !progressStarted) {
                        try {
                            await sendContextProgressSignal(context);
                        } catch {
                            // Non-critical, don't crash if notification fails
                        }
                    }

                    for (const call of response.toolCalls) {
                        checkForegroundTurn();
                        let result: string;
                        let receipt: ActionReceipt | undefined;
                        const receiptPolicy = getActionReceiptPolicyForTool(call.name);
                        const target = receiptPolicy?.retryTarget?.(call.args);
                        const targetKey = target ? `${call.name}:${target}` : undefined;
                        const reminder =
                            call.name === 'reminder_set' ||
                            (call.name === 'automations' && call.args.operation === 'set_reminder');

                        if (targetKey && uncertainTargets.has(targetKey)) {
                            toolResults.push({
                                role: 'tool',
                                toolCallId: call.id,
                                toolName: call.name,
                                content: '[TOOL_ERROR] The previous attempt has an unknown outcome. Do not retry it.',
                            });
                            continue;
                        }

                        try {
                            result =
                                heartbeatMemoryError(call, heartbeatSettings) ??
                                (await executeToolCall({
                                    toolName: call.name,
                                    toolArgs: call.args,
                                    context: {
                                        ...context,
                                        reportActionReceipt: (value) => {
                                            receipt = value;
                                        },
                                    },
                                    handlers,
                                    metaHandler: metaToolHandler,
                                    onStart:
                                        wantsProgressReaction &&
                                        LONG_RUNNING_TOOLS.has(call.name) &&
                                        allTools.some((tool) => tool.name === call.name)
                                            ? () => {
                                                  if (progressStarted) return;
                                                  progressStarted = true;
                                                  foregroundReaction.onLongToolStart?.();
                                              }
                                            : undefined,
                                }));
                        } catch (err: any) {
                            checkForegroundTurn();
                            result = `Error executing "${call.name}": ${err.message}`;
                            logError('LLM', 'tool_execution_failed', {
                                tool: call.name,
                                ...summarizeError(err),
                            });
                        }

                        checkForegroundTurn();
                        if (receipt) {
                            verifiedReports.push(formatActionReceipt(receipt));
                            if (receipt.retryBlocked && targetKey) uncertainTargets.add(targetKey);
                        } else if (receiptPolicy || reminder) {
                            const detail = result.replace(/^\[TOOL_(?:RESULT|ERROR)\]\s*/u, '').trim();
                            verifiedReports.push(
                                reminder ? `Reminder creation was not confirmed.${detail ? ` ${detail}` : ''}` : detail
                            );
                        }

                        const mutationKinds = inferMutationKinds(call.name, call.args);
                        const toolSucceeded = receipt
                            ? receipt.completed
                            : !receiptPolicy && !reminder && isSuccessfulToolResult(call.name, result);
                        if (mutationKinds.size > 0 && toolSucceeded) {
                            successfulMutatingTools.add(call.name);
                            for (const kind of mutationKinds) {
                                successfulMutationKinds.add(kind);
                            }
                        }

                        const normalizedResult = result.replace(/\s+/g, ' ').trim();
                        executionReceipt.push({
                            tool: call.name,
                            status: toolSucceeded ? 'completed' : 'failed',
                            summary: toolSucceeded ? 'Completed successfully.' : normalizedResult.slice(0, 280),
                        });

                        toolResults.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: result });
                    }

                    conversationHistory.push(response.message, ...toolResults);

                    try {
                        if (toolRounds === MAX_TOOL_ROUNDS) {
                            response = await finalizeWithoutTools('tool_budget_exhausted');
                        } else {
                            response = await callModel(usedModel, conversationHistory);
                            if (
                                response &&
                                !response.text &&
                                (!response.toolCalls || response.toolCalls.length === 0)
                            ) {
                                response = await finalizeWithoutTools('empty_follow_up');
                            }
                        }
                    } catch (err: any) {
                        checkForegroundTurn();
                        finalStatus = 'follow_up_failed';
                        logError('LLM', 'follow_up_call_failed', summarizeError(err));
                        response = await finalizeWithoutTools('follow_up_failed');
                    }

                    if (!response) {
                        break;
                    }
                }

                const requiresTextReply = () => {
                    if (
                        !response?.text.trim() ||
                        (!rejectedSocialTools &&
                            (!foregroundReaction || (toolRounds === 0 && !foregroundReaction.requiresText)))
                    ) {
                        return false;
                    }
                    const text = stripReactionDirectives(response.text);
                    return !text || isNoSendSentinel(text);
                };
                const rejectedReactionReply = requiresTextReply();
                if ((!response?.text || rejectedReactionReply) && !finalizationAttempted) {
                    response = await finalizeWithoutTools(
                        rejectedReactionReply
                            ? 'reaction_cannot_replace_text'
                            : response?.toolCalls?.length
                              ? 'tool_budget_exhausted'
                              : 'empty_follow_up'
                    );
                }

                addSpanAttributes({
                    'app.llm.tool_rounds': toolRounds,
                    'app.llm.advisor_calls': advisorCalls,
                    'app.llm.finalization_attempted': finalizationAttempted,
                });
                const draftResponse =
                    requiresTextReply() || ((rejectedReactionReply || rejectedSocialTools) && !response?.text)
                        ? 'Не удалось подготовить текстовый ответ. Попробуй ещё раз.'
                        : response?.text || '';
                const textAfterTools =
                    rejectedSocialTools || (foregroundReaction && toolRounds > 0)
                        ? stripReactionDirectives(draftResponse)
                        : draftResponse;
                const guardedResponse = enforceExecutionIntegrity(
                    textAfterTools,
                    latestUserMessage,
                    successfulMutationKinds
                );
                addSpanAttributes({
                    'app.llm.action_claim_guarded': guardedResponse.guarded,
                    'app.llm.action_claim_sections_removed': guardedResponse.removedSections,
                    'app.llm.successful_mutating_tools': successfulMutatingTools.size,
                });
                if (guardedResponse.guarded) {
                    logWarn('LLM', 'unsupported_action_claim_removed', {
                        removed_sections: guardedResponse.removedSections,
                        successful_mutating_tools: [...successfulMutatingTools],
                    });
                }
                const textResponse = verifiedReports.filter(Boolean).join('\n\n') || guardedResponse.text;

                if (!textResponse) {
                    finalStatus = 'finalization_failed';
                    logEvent('llm_turn_failed', {
                        space_id: context.spaceId || null,
                        turn_id: context.turnId || context.taskId || null,
                        reason: finalizationAttempted ? 'finalization_failed' : 'empty_response',
                        tool_rounds: toolRounds,
                        tools: executionReceipt,
                    });
                    reportOperationalFailure('llm', 'finalization produced no user-facing text');
                    logWarn('LLM', 'reply_suppressed_after_finalization_failure', {
                        turn_id: context.turnId || context.taskId || null,
                        tool_rounds: toolRounds,
                        tool_count: executionReceipt.length,
                    });
                }

                const dailyCost = getDailyTokenCost();
                const isInternalTurn = context.userId.startsWith('system_');
                if (
                    !isInternalTurn &&
                    dailyCost.cost_usd >= 1.8 &&
                    dailyCost.cost_usd < 2.0 &&
                    claimDailyCostNotice('near_limit')
                ) {
                    setTimeout(() => {
                        void notifyDailyCost(
                            `Кстати, сегодня уже $${dailyCost.cost_usd.toFixed(2)} потратил на разговоры. Если так пойдёт, дойдём до $2 — буду вынужден намекнуть на экономию.`
                        );
                    }, 2000);
                } else if (!isInternalTurn && dailyCost.cost_usd >= 2.0 && claimDailyCostNotice('over_limit')) {
                    setTimeout(() => {
                        void notifyDailyCost(
                            `Всё, господа. $2 потрачено. Больше не разговариваю сегодня. Шучу. Но если серьёзно — может стоит притормозить?`
                        );
                    }, 2000);
                }

                return {
                    text: textResponse,
                    ...(context.scheduledInitiative && !textResponse ? { failure: finalStatus } : {}),
                };
            } catch (error: any) {
                if (error === FOREGROUND_TURN_INTERRUPTED) {
                    finalStatus = 'suppressed';
                    return { text: '', suppressed: 'foreground-turn' as const };
                }
                finalStatus = 'runtime_error';
                recordActiveSpanException(error);
                logError('LLM', 'runtime_error', summarizeError(error));
                reportOperationalFailure('llm', error.message || 'unknown LLM error');
                return {
                    text: 'Произошла ошибка при обработке запроса. Подробности записаны в лог; попробуй ещё раз через минуту.',
                    ...(context.scheduledInitiative ? { failure: 'runtime error' } : {}),
                };
            } finally {
                recordLlmRequest(Date.now() - startedMs, {
                    provider: finalProvider,
                    model: finalModel,
                    status: finalStatus,
                });
            }
        }
    );
}

export async function processWithVision(
    systemPrompt: string,
    userPrompt: string,
    base64Image: string,
    mimeType: string = 'image/jpeg'
): Promise<{ text: string }> {
    return await withSpan(
        'llm.vision.process',
        {
            attributes: {
                provider: LLM_VISION_PROVIDER,
                model: LLM_VISION_MODEL,
                mime_type: mimeType,
                prompt_chars: userPrompt.length,
                image_base64_chars: base64Image.length,
            },
        },
        async () => {
            const startedMs = Date.now();
            let status = 'ok';

            try {
                const blocked = guardLLMCall();
                if (blocked) return { text: `LLM сейчас недоступен: ${blocked}` };
                logEvent('tool_call', { tool: 'vision_analyze', ok: true });

                const response = await withSpan(
                    'llm.vision.generate_content',
                    {
                        kind: SpanKind.CLIENT,
                        attributes: {
                            provider: LLM_VISION_PROVIDER,
                            model: LLM_VISION_MODEL,
                            mime_type: mimeType,
                        },
                    },
                    async () => {
                        return await generateLLM({
                            provider: LLM_VISION_PROVIDER,
                            model: LLM_VISION_MODEL,
                            messages: [
                                { role: 'system', content: systemPrompt },
                                { role: 'user', content: userPrompt, images: [{ data: base64Image, mimeType }] },
                            ],
                            temperature: 0.7,
                        });
                    }
                );

                logTokenUsage(
                    LLM_VISION_MODEL,
                    response.usage.inputTokens,
                    response.usage.outputTokens,
                    undefined,
                    response.usage.costUsd
                );
                reportOperationalRecovery('vision');
                return { text: response.text || 'Не удалось извлечь осмысленный ответ из изображения.' };
            } catch (error: any) {
                status = 'error';
                recordActiveSpanException(error);
                logError('VISION', 'analysis_failed', summarizeError(error));
                logEvent('tool_call', { tool: 'vision_analyze', ok: false, error: error.message });
                reportOperationalFailure('vision', error.message);
                return {
                    text: `Маршрут обработки изображений ${LLM_VISION_PROVIDER}/${LLM_VISION_MODEL} сейчас недоступен. Проверь ${LLM_KEY_ENV[LLM_VISION_PROVIDER]} и настройки маршрута.`,
                };
            } finally {
                recordLlmRequest(Date.now() - startedMs, {
                    provider: LLM_VISION_PROVIDER,
                    model: LLM_VISION_MODEL,
                    status,
                    mode: 'vision',
                });
            }
        }
    );
}

/**
 * One-shot text generation with no tool loop, for background work that needs a model
 * but not an agent: wiki triage, compilation, lint judgement.
 *
 * Honours the same daily-cost guard as the chat path (D13 in docs/brain-wiki-plan.md).
 * When the budget is gone this returns `blocked` instead of throwing, so the caller can
 * leave the job queued and try again tomorrow rather than dropping it.
 */
export async function generateOneShotText(input: {
    system: string;
    prompt: string;
    mode: 'executor' | 'advisor';
    spaceId?: string;
    temperature?: number;
    timeoutMs?: number;
}): Promise<{ text: string; model: string; blocked?: string }> {
    const advisorEnabled = PIPI_ADVISOR_ENABLED && Boolean(LLM_ADVISOR_MODEL?.trim());
    const model = input.mode === 'advisor' && advisorEnabled ? LLM_ADVISOR_MODEL : LLM_EXECUTOR_MODEL;
    const blocked = guardLLMCall();
    if (blocked) {
        logWarn('LLM', 'one_shot_blocked', { reason: blocked, mode: input.mode });
        return { text: '', model, blocked };
    }

    const startedMs = Date.now();
    let status = 'ok';

    try {
        return await withSpan(
            'llm.one_shot',
            {
                kind: SpanKind.CLIENT,
                attributes: { provider: LLM_PROVIDER, model, mode: input.mode, space_id: input.spaceId },
            },
            async () => {
                const response = await generateLLM({
                    model,
                    messages: [
                        { role: 'system', content: input.system },
                        { role: 'user', content: input.prompt },
                    ],
                    temperature: input.temperature ?? 0.2,
                    timeoutMs: input.timeoutMs ?? 60000,
                });

                const inputTokens = response.usage.inputTokens || 0;
                const outputTokens = response.usage.outputTokens || 0;
                if (inputTokens > 0 || outputTokens > 0) {
                    logTokenUsage(model, inputTokens, outputTokens, input.spaceId, response.usage.costUsd);
                }

                return { text: (response?.text || '').trim(), model };
            }
        );
    } catch (error: any) {
        status = 'error';
        recordActiveSpanException(error);
        logError('LLM', 'one_shot_failed', summarizeError(error));
        return { text: '', model, blocked: error?.message || 'model call failed' };
    } finally {
        recordLlmRequest(Date.now() - startedMs, { provider: LLM_PROVIDER, model, status, mode: input.mode });
    }
}
