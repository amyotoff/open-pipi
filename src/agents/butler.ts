import { cleanAssistantReply, isNoSendSentinel } from '../core/assistant-reply';
import { buildTelegramSpaceId, getTask, logEvent, storeMessage } from '../db';
import { processWithLLM, processWithVision } from '../core/llm';
import { processWithOllama } from '../core/ollama';
import { sendSpaceFile, sendSpaceMessage } from '../channels/runtime';
import { composeConversationContext } from '../core/context-composer';
import { BRIEF_PIN_HOURS, createBriefPage, shouldCreateDailyBriefPage } from '../core/brief-pages';
import { logError, logInfo, summarizeError, summarizeText } from '../utils/logging';
import { addSpanAttributes, addSpanEvent, recordActiveSpanException, withSpan } from '../observability';
import { classifyMessageRoute, isDeferredDeviceRequest } from '../core/local-triage';
import type { MessageOptions } from '../channels/_types';
import { beginForegroundTurn } from '../core/space-turns';
import {
    reactionInstructions,
    readMessageReactionPreference,
    readAcknowledgmentReaction,
    stripReactionDirectives,
    type IncomingReaction,
} from '../core/message-reactions';

/** An empty options object is noise; callers that pass nothing should pass nothing. */
function messageOptions(options: MessageOptions): MessageOptions | undefined {
    return Object.keys(options).length > 0 ? options : undefined;
}

function addDailyBriefLink(input: { taskId?: string; spaceId: string; responseText: string }): {
    text: string;
    pin: boolean;
    url: string | null;
    filePath: string | null;
    fileName: string | null;
} {
    if (!input.taskId) {
        return { text: input.responseText, pin: false, url: null, filePath: null, fileName: null };
    }

    const task = getTask(input.taskId);
    if (!shouldCreateDailyBriefPage(task)) {
        return { text: input.responseText, pin: false, url: null, filePath: null, fileName: null };
    }

    const page = createBriefPage({
        spaceId: input.spaceId,
        taskTitle: task.title,
        text: input.responseText,
    });
    if (!page.url) {
        return {
            text: `${input.responseText}\n\nBrief: HTML-файл прикреплю отдельным сообщением.`,
            pin: false,
            url: null,
            filePath: page.filePath,
            fileName: page.fileName,
        };
    }

    return {
        text: `${input.responseText}\n\nBrief: ${page.url}`,
        pin: true,
        url: page.url,
        filePath: null,
        fileName: null,
    };
}

export type ButlerOutcome =
    | { status: 'queued'; outboxId?: string; question?: boolean }
    | { status: 'no_send'; acknowledged?: boolean }
    | { status: 'suppressed' | 'failed'; reason: string };

type ButlerInput = {
    channel?: string;
    channelRef: string;
    senderId: string;
    text: string;
    requestText?: string;
    household?: { messageId: string; threadId?: string; followup?: boolean; question?: string };
    spaceId?: string;
    taskId?: string;
    suppressNoSend?: boolean;
    correlationId?: string;
    quietOnModelFailure?: boolean;
    reaction?: IncomingReaction;
    scheduledInitiative?: { deliveryKey: string; interrupted(): boolean };
};

/**
 * Legacy positional form. The leading argument used to be a Telegram context
 * and was never read — callers already pass null — so it is typed away rather
 * than dragging the SDK into the agent.
 */
export async function handleButlerMessage(
    unused: null,
    chatId: string,
    senderId: string,
    text: string,
    options?: { taskId?: string }
): Promise<ButlerOutcome>;
export async function handleButlerMessage(input: ButlerInput): Promise<ButlerOutcome>;
export async function handleButlerMessage(
    arg1: null | ButlerInput,
    chatId?: string,
    senderId?: string,
    text?: string,
    options?: { taskId?: string }
): Promise<ButlerOutcome> {
    const input =
        typeof arg1 === 'object' && arg1 !== null && 'channelRef' in arg1
            ? {
                  channel: arg1.channel || 'telegram',
                  channelRef: arg1.channelRef,
                  senderId: arg1.senderId,
                  text: arg1.text,
                  requestText: arg1.requestText,
                  household: arg1.household,
                  taskId: arg1.taskId,
                  suppressNoSend: arg1.suppressNoSend,
                  correlationId: arg1.correlationId,
                  quietOnModelFailure: arg1.quietOnModelFailure,
                  reaction: arg1.reaction,
                  scheduledInitiative: arg1.scheduledInitiative,
                  spaceId:
                      arg1.spaceId ||
                      (arg1.channel === 'telegram' || !arg1.channel
                          ? buildTelegramSpaceId(arg1.channelRef)
                          : `${arg1.channel}:${arg1.channelRef}`),
              }
            : {
                  channel: 'telegram',
                  channelRef: chatId!,
                  senderId: senderId!,
                  text: text!,
                  taskId: options?.taskId,
                  suppressNoSend: false,
                  correlationId: undefined,
                  scheduledInitiative: undefined,
                  spaceId: buildTelegramSpaceId(chatId!),
              };

    let deliveryStarted = false;
    const finishTurn = input.scheduledInitiative ? undefined : beginForegroundTurn(input.spaceId);
    return withSpan(
        'assistant.butler.message',
        {
            attributes: {
                channel: input.channel,
                channel_ref: input.channelRef,
                sender_id: input.senderId,
                space_id: input.spaceId,
                task_id: input.taskId,
                ...summarizeText(input.text),
            },
        },
        async (): Promise<ButlerOutcome> => {
            const routing = input.scheduledInitiative
                ? { route: 'complex', source: 'scheduled_initiative' }
                : input.household?.followup
                  ? { route: 'complex', source: 'household_followup' }
                  : readMessageReactionPreference(input.text)
                    ? { route: 'complex', source: 'reaction_preference' }
                    : await classifyMessageRoute(input.text);
            const simple = routing.route === 'simple';
            const spaceId = input.spaceId;
            addSpanAttributes({ 'app.butler.simple': simple });
            logInfo('BUTLER', 'triage_start', {
                channel: input.channel,
                ref: input.channelRef,
                sender: input.senderId,
                simple,
                routing_source: routing.source,
                ...summarizeText(input.text),
            });

            let responseText: string;
            let modelUnavailable: boolean | undefined;
            const reaction = !input.taskId && !input.scheduledInitiative ? input.reaction : undefined;

            if (simple) {
                const { llmMessages, systemPrompt } = composeConversationContext({
                    spaceId,
                    senderId: input.senderId,
                    channelRef: input.channelRef,
                    messageLimit: 15,
                });
                const history = llmMessages
                    .filter((m) => m.role !== 'system')
                    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
                    .join('\n');
                const prompt = history ? `${history}\nUser: ${input.text}` : input.text;

                const result = await processWithOllama(
                    prompt,
                    reaction && !reaction.requiresText
                        ? `${systemPrompt}\n\n${reactionInstructions(true, false)}`
                        : systemPrompt
                );
                responseText = result.text;
                modelUnavailable = result.modelUnavailable;
                addSpanAttributes({ 'app.butler.engine': result.fromOllama ? 'ollama' : 'llm_fallback' });
                logEvent('triage', { simple: true, ollama: result.fromOllama, routing_source: routing.source });
                logInfo('BUTLER', 'triage_complete', {
                    engine: result.fromOllama ? 'ollama' : 'llm_fallback',
                    ...summarizeText(responseText),
                });
            } else {
                const { llmMessages } = composeConversationContext({
                    spaceId,
                    senderId: input.senderId,
                    channelRef: input.channelRef,
                    scheduledPrompt: input.scheduledInitiative ? input.text : undefined,
                    householdTurn: input.household,
                });
                const progress = reaction && new AbortController();
                if (reaction && llmMessages[0]?.role === 'system') {
                    llmMessages[0].content += `\n\n${reactionInstructions(!reaction.requiresText, reaction.allowProgress)}`;
                }
                const response = await processWithLLM(llmMessages, {
                    chatId: input.channel === 'telegram' ? input.channelRef : undefined,
                    userId: input.senderId,
                    spaceId,
                    channel: input.channel,
                    channelRef: input.channelRef,
                    taskId: input.taskId,
                    turnId: input.correlationId,
                    ...(isDeferredDeviceRequest(input.requestText ?? input.text)
                        ? { disabledTools: ['home_assistant_control'] }
                        : {}),
                    ...(reaction && progress
                        ? {
                              foregroundReaction: {
                                  requiresText: reaction.requiresText,
                                  ...(reaction.allowProgress
                                      ? { onLongToolStart: () => void reaction.send('👀', progress.signal) }
                                      : {}),
                              },
                          }
                        : {}),
                    ...(input.scheduledInitiative ? { scheduledInitiative: input.scheduledInitiative } : {}),
                }).finally(() => progress?.abort());
                if (response.suppressed || input.scheduledInitiative?.interrupted()) {
                    return { status: 'suppressed', reason: 'foreground-turn' };
                }
                if (input.taskId && response.failure) {
                    return { status: 'failed', reason: response.failure };
                }
                responseText = response.text;
                modelUnavailable = response.modelUnavailable;
                addSpanAttributes({ 'app.butler.engine': 'llm' });
                logEvent('triage', { simple: false, ollama: false, routing_source: routing.source });
                logInfo('BUTLER', 'triage_complete', {
                    engine: 'llm',
                    ...summarizeText(responseText),
                });
            }

            if (modelUnavailable && input.quietOnModelFailure && !input.taskId && !input.scheduledInitiative) {
                return { status: 'no_send' };
            }

            if (
                input.household &&
                (isNoSendSentinel(responseText) ||
                    /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\s\uFE0F\u200D]+$/u.test(responseText))
            )
                return { status: 'no_send' };
            const acknowledgment = reaction && !reaction.requiresText && readAcknowledgmentReaction(responseText);
            if (acknowledgment && !isNoSendSentinel(acknowledgment.fallback)) {
                if (await reaction.send(acknowledgment.emoji))
                    return { status: 'no_send', ...(input.household ? { acknowledged: true } : {}) };
                responseText = acknowledgment.fallback;
            }
            if (!input.scheduledInitiative) responseText = stripReactionDirectives(responseText);
            const unsanitizedResponseText = responseText;
            responseText = cleanAssistantReply(responseText, input.text);
            if (!responseText && unsanitizedResponseText.trim()) {
                addSpanEvent('assistant.butler.reply_suppressed', { reason: 'unsolicited_tail_or_topic' });
                logInfo('BUTLER', 'reply_suppressed', {
                    task_id: input.taskId,
                    reason: 'unsolicited_tail_or_topic',
                });
                return { status: 'suppressed', reason: 'unsolicited_tail_or_topic' };
            }

            if (
                (input.taskId || input.suppressNoSend || (reaction && !reaction.requiresText)) &&
                isNoSendSentinel(responseText)
            ) {
                addSpanEvent('assistant.butler.reply_suppressed', { reason: 'no_send_sentinel' });
                logInfo('BUTLER', 'reply_suppressed', {
                    task_id: input.taskId,
                    reason: 'no_send_sentinel',
                });
                return { status: 'no_send' };
            }
            if (input.scheduledInitiative?.interrupted()) {
                return { status: 'suppressed', reason: 'foreground-turn' };
            }

            if (responseText) {
                const prepared = addDailyBriefLink({
                    taskId: input.taskId,
                    spaceId,
                    responseText,
                });

                addSpanEvent('assistant.butler.reply_prepared', {
                    response_chars: prepared.text.length,
                    ...(prepared.url ? { brief_url: prepared.url } : {}),
                });
                // Addressed to the space, so an answer reaches every surface the
                // conversation is open on rather than only the one it came from.
                deliveryStarted = true;
                const sendResult = await sendSpaceMessage(
                    spaceId,
                    prepared.text,
                    messageOptions({
                        ...(input.correlationId ? { correlationId: input.correlationId } : {}),
                        ...(input.household
                            ? {
                                  replyOrigin: {
                                      transport: input.channel,
                                      endpointId: input.channelRef,
                                      threadId: input.household.threadId,
                                  },
                              }
                            : {}),
                        ...(input.scheduledInitiative ? { idempotencyKey: input.scheduledInitiative.deliveryKey } : {}),
                        ...(prepared.pin
                            ? { pin: true, unpinAfterHours: BRIEF_PIN_HOURS, pinDisableNotification: true }
                            : {}),
                    })
                );

                if (input.taskId) {
                    if (!sendResult.success) return { status: 'failed', reason: sendResult.error || 'queue-rejected' };
                    if (!sendResult.messageId?.startsWith('outbox:')) {
                        return { status: 'suppressed', reason: 'no-outbound-entry' };
                    }
                }
                if (input.scheduledInitiative) {
                    // The durable outbox and the heartbeat receipt are the source
                    // for scheduled messages, including the user-facing explanation.
                    return { status: 'queued' };
                }

                if (prepared.filePath) {
                    const fileResult = await sendSpaceFile(spaceId, prepared.filePath, {
                        filename: prepared.fileName || undefined,
                        caption: 'Brief HTML',
                        pin: true,
                        unpinAfterHours: BRIEF_PIN_HOURS,
                        pinDisableNotification: true,
                    });
                    if (!fileResult.success) {
                        await sendSpaceMessage(
                            spaceId,
                            `Не смог прикрепить Brief HTML: ${fileResult.error || 'канал не поддерживает файлы'}.`
                        );
                    }
                }

                storeMessage({
                    id: `bot-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
                    space_id: spaceId,
                    channel_ref: input.channelRef,
                    sender_id: 'jivs',
                    content: prepared.text,
                    timestamp: new Date().toISOString(),
                    is_bot: 1,
                });
                if (input.household && sendResult.success && sendResult.messageId?.startsWith('outbox:')) {
                    return {
                        status: 'queued',
                        outboxId: sendResult.messageId.slice(7),
                        question: /[?？]\s*$/u.test(prepared.text),
                    };
                }
                return sendResult.success
                    ? { status: 'queued' }
                    : { status: 'failed', reason: sendResult.error || 'queue-rejected' };
            }
            return { status: 'suppressed', reason: 'empty-response' };
        }
    )
        .catch((error): ButlerOutcome => {
            if (!input.household || deliveryStarted) throw error;
            logEvent('household_generation_failed', { spaceId: input.spaceId, messageId: input.household.messageId });
            return { status: 'suppressed', reason: 'generation-error' };
        })
        .finally(finishTurn);
}

export interface ButlerPhotoInput {
    channel: string;
    channelRef: string;
    spaceId: string;
    senderId: string;
    caption: string;
    correlationId?: string;
    /**
     * Already fetched by the transport. The assistant reasons about an image,
     * not about a Telegram file id — resolving one needs a bot token, which is
     * exactly the kind of thing that must not reach an agent.
     */
    image: { base64: string; mimeType: string };
}

export async function handleButlerPhoto(input: ButlerPhotoInput) {
    const finishTurn = beginForegroundTurn(input.spaceId);
    await withSpan(
        'assistant.butler.photo',
        {
            attributes: {
                channel: input.channel,
                channel_ref: input.channelRef,
                sender_id: input.senderId,
                has_caption: Boolean(input.caption),
                ...summarizeText(input.caption),
            },
        },
        async () => {
            try {
                const { systemPrompt } = composeConversationContext({
                    spaceId: input.spaceId,
                    senderId: input.senderId,
                    channelRef: input.channelRef,
                });

                const userPrompt = input.caption
                    ? `The user sent a photo with this caption: "${input.caption}". Analyze the image and answer helpfully and directly.`
                    : 'The user sent a photo without a caption. Describe what you see, infer what is relevant, and suggest the most useful next step.';

                const visionResponse = await processWithVision(
                    systemPrompt,
                    userPrompt,
                    input.image.base64,
                    input.image.mimeType
                );

                if (visionResponse.text) {
                    addSpanEvent('assistant.butler.photo_reply_sent', {
                        response_chars: visionResponse.text.length,
                    });
                    await sendSpaceMessage(
                        input.spaceId,
                        visionResponse.text,
                        messageOptions({
                            ...(input.correlationId ? { correlationId: input.correlationId } : {}),
                        })
                    );

                    storeMessage({
                        id: `bot-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
                        space_id: input.spaceId,
                        channel: input.channel,
                        channel_ref: input.channelRef,
                        sender_id: 'jivs',
                        content: visionResponse.text,
                        timestamp: new Date().toISOString(),
                        is_bot: 1,
                    });
                }
            } catch (err: any) {
                recordActiveSpanException(err, { 'app.butler.photo_status': 'failed' });
                logError('BUTLER', 'photo_processing_failed', summarizeError(err));
                await sendSpaceMessage(input.spaceId, 'Не удалось обработать фото. Попробуй ещё раз.');
            }
        }
    ).finally(finishTurn);
}
