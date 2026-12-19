/**
 * The one path an inbound message takes, whatever carried it.
 *
 *   normalize -> dedup pre-check -> binding -> participant -> permissions
 *   -> persist -> agent
 *
 * Adapters call handleIncoming and nothing else. They never choose a pack, load
 * grounding, touch memory, or run the model.
 */

import { SpanKind } from '@opentelemetry/api';
import {
    getParticipantIdentity,
    getSpace,
    listGroundingOverrides,
    logEvent,
    storeMessage,
    updateVoiceTranscript,
    upsertSpace,
    DENIED_SPACE_STATUS,
    type Space,
} from '../db';
import { isOwner } from '../config';
import { buildChannelPersonId, sendChannelMessage, sendChannelMessageNow } from '../channels/runtime';
import { listPendingApprovalDetails, recordApprovalResponse } from '../utils/approvals';
import { executeApprovedToolContinuations, formatApprovedToolContinuationReply } from '../core/approval-continuation';
import { logInfo, logWarn, summarizeText } from '../utils/logging';
import { evaluateAuthorityGuard } from '../core/authority-guard';
import { addSpanAttributes, addSpanEvent, recordInboundMessage, withSpan } from '../observability';
import { resolveSpaceOperationalSettings } from '../core/space-preferences';
import { handleButlerMessage, handleButlerPhoto } from '../agents/butler';
import { beginForegroundTurn } from '../core/space-turns';
import { resolveTransportBinding } from './binding-resolver';
import { resolveParticipant } from './participant-resolver';
import { getOutboxEntry, readOutboxPayload } from './outbox';
import {
    evaluateParticipation,
    shouldHandlePrimaryGroupMessage,
    hasPrimaryGroupTrigger,
    hasGroupRequest,
    isDialogueFollowup,
    recentDialogue,
    rememberDialogue,
} from './participation';
import { getTransport } from '../transports/registry';
import { markDialogueAccepted } from '../setup/dialogue-evidence';
import { transcribeVoice } from '../core/voice-transcription';
import { MESSAGE_REACTION_RULE, readMessageReactionPreference, type IncomingReaction } from '../core/message-reactions';
import { isStandaloneThanks } from '../core/assistant-reply';
import type { IncomingAttachment, IncomingMessage } from '../transports/types';

const ACCESS_DENIED_REPLY = 'Sorry. I only work with approved users.';

export interface HandleIncomingOptions {
    /**
     * A transport whose "primary group" is a fixed configured endpoint says so
     * here; Telegram leaves it unset and lets space policy decide.
     */
    declaredPrimaryGroup?: boolean;
    /** Reply in place, for refusals that should never outlive the process. */
    respond?: (text: string) => Promise<void>;
}

function readImageAttachment(message: IncomingMessage): IncomingAttachment | undefined {
    return message.content.attachments?.find((attachment) => attachment.type === 'image');
}

function incomingReaction(message: IncomingMessage, spaceId: string): IncomingReaction | undefined {
    if (
        message.sender.isBot ||
        message.content.attachments?.length ||
        (message.endpoint.type !== 'direct' && !message.addressedToAssistant)
    ) {
        return undefined;
    }

    const adapter = getTransport(message.transport);
    if (!adapter?.react) return undefined;

    const text = message.content.text || '';
    const currentPreference = readMessageReactionPreference(text);
    const readStandingPreference = () =>
        listGroundingOverrides(spaceId, { subject: MESSAGE_REACTION_RULE })
            .find(({ kind }) => kind === 'rule')
            ?.content.toLowerCase();
    const standingPreference = readStandingPreference();
    if (currentPreference === 'off' || standingPreference === 'off') return undefined;

    const destination = {
        endpointId: message.endpoint.id,
        endpointType: message.endpoint.type,
        threadId: message.threadId,
    };
    const { transportMessageId, correlationId } = message;
    let attempted = false;
    return {
        requiresText: /[?¿؟？]/u.test(text) || currentPreference === 'sparse',
        allowProgress: currentPreference !== 'sparse' && standingPreference !== 'sparse',
        async send(emoji, signal) {
            if (attempted) return false;
            attempted = true;
            try {
                const preference = readStandingPreference();
                if (preference === 'off' || (emoji === '👀' && preference === 'sparse')) return false;
                if (await adapter.react?.(destination, transportMessageId, emoji, signal)) return true;
            } catch {
                // A failed reaction cannot fail the turn or block the text reply.
            }
            if (!signal?.aborted) logInfo('GATEWAY', 'reaction_undelivered', { correlation_id: correlationId });
            return false;
        },
    };
}

/**
 * Answer a refusal on the spot rather than through the outbox.
 *
 * A refusal is only meaningful in the moment it is given, and queueing one
 * would spend the retry budget re-offering it to someone who is not allowed to
 * talk to the assistant in the first place.
 */
async function reply(message: IncomingMessage, text: string, options?: HandleIncomingOptions): Promise<void> {
    if (options?.respond) {
        await options.respond(text);
        return;
    }
    await sendChannelMessageNow(message.transport, message.endpoint.id, text);
}

function injectReplyContext(message: IncomingMessage, text: string): string {
    const replyText = message.replyTo?.text;
    if (!replyText) return text;

    const replyAuthor = message.replyTo?.sender?.displayName || message.replyTo?.sender?.username || 'Someone';
    const snippet = replyText.length > 150 ? `${replyText.substring(0, 150)}...` : replyText;
    logInfo('GATEWAY', 'reply_context_injected', {
        reply_author_present: Boolean(replyAuthor),
        ...summarizeText(replyText),
    });
    return `[Replying to ${replyAuthor}: "${snippet}"]\n${text}`;
}

async function resolveRoutedApproval(input: {
    message: IncomingMessage;
    spaceId: string;
    participantId: string;
    content: string;
    options?: HandleIncomingOptions;
}): Promise<{ content: string; handled: boolean; hasApproval: boolean }> {
    const { message, spaceId, participantId } = input;
    const rawText = message.content.text || '';
    const approvalScope = { spaceId, chatId: message.endpoint.id, userId: participantId };
    const pendingTools = new Map(
        listPendingApprovalDetails(approvalScope).map(({ actionClass, toolName }) => [actionClass, toolName])
    );
    const approval = recordApprovalResponse(approvalScope, rawText);
    for (const actionClass of approval.granted) {
        logEvent('approval_decision', {
            space_id: spaceId,
            user_id: participantId,
            channel: message.transport,
            channel_ref: message.endpoint.id,
            action_class: actionClass,
            tool_name:
                approval.continuations?.find((item) => item.actionClass === actionClass)?.toolName ||
                pendingTools.get(actionClass) ||
                null,
            decision: 'approved',
            source: 'message',
        });
    }
    for (const actionClass of approval.denied) {
        logEvent('approval_decision', {
            space_id: spaceId,
            user_id: participantId,
            channel: message.transport,
            channel_ref: message.endpoint.id,
            action_class: actionClass,
            tool_name: pendingTools.get(actionClass) || null,
            decision: 'denied',
            source: 'message',
        });
    }
    let content = input.content;
    if (approval.granted.length > 0) {
        content = `[SYSTEM] User approved sensitive actions: ${approval.granted.join(', ')}.\n${content}`;
    }
    if (approval.denied.length > 0) {
        content = `[SYSTEM] User denied sensitive actions: ${approval.denied.join(', ')}.\n${content}`;
    }

    if (!approval.continuations?.length) return { content, handled: false, hasApproval: pendingTools.size > 0 };

    const results = await executeApprovedToolContinuations(approval.continuations, {
        userId: participantId,
        spaceId,
        chatId: message.transport === 'telegram' ? message.endpoint.id : undefined,
        channel: message.transport,
        channelRef: message.endpoint.id,
    });
    const response = formatApprovedToolContinuationReply(results) || 'The approved action could not be completed.';
    await reply(message, response, input.options);
    return { content, handled: true, hasApproval: true };
}

function persist(input: { message: IncomingMessage; space: Space; participantId: string; content: string }): {
    inserted: boolean;
} {
    return storeMessage({
        id: input.message.id,
        space_id: input.space.id,
        channel: input.message.transport,
        channel_ref: input.message.endpoint.id,
        sender_id: input.participantId,
        content: input.content,
        timestamp: input.message.timestamp,
        is_bot: 0,
        transport: input.message.transport,
        transport_message_id: input.message.transportMessageId,
    });
}

/**
 * The authority guard compares against internal participant ids, so a reply
 * target has to be translated the same way its author was.
 */
function resolveReplyTargetParticipantId(message: IncomingMessage): string | undefined {
    const targetId = message.replyTo?.sender?.transportUserId;
    if (!targetId) return undefined;

    const identity = getParticipantIdentity(message.transport, targetId);
    return identity?.participant_id ?? buildChannelPersonId(message.transport, targetId);
}

/**
 * Route one inbound message.
 *
 * Deduplication happens twice on purpose. The cheap pre-check drops an obvious
 * replay before any resolution work; the insert is the authoritative guard,
 * because it needs the resolved space and it always runs before the agent. Two
 * racing deliveries of the same event therefore still produce one run.
 */
export async function handleIncoming(message: IncomingMessage, options?: HandleIncomingOptions): Promise<void> {
    let finishTurn: (() => void) | undefined;
    await withSpan(
        'gateway.message',
        {
            kind: SpanKind.CONSUMER,
            attributes: {
                'messaging.system': message.transport,
                'messaging.destination.name': message.endpoint.id,
                'messaging.message.id': message.id,
                'app.correlation_id': message.correlationId,
            },
        },
        async () => {
            let text = message.content.text || '';
            const image = readImageAttachment(message);
            const voice =
                message.transport === 'telegram'
                    ? message.content.attachments?.find((attachment) => attachment.type === 'voice')
                    : undefined;

            addSpanAttributes({
                'enduser.id': message.sender.transportUserId,
                'app.endpoint_type': message.endpoint.type,
                'app.has_image': Boolean(image),
                ...summarizeText(text),
            });
            logInfo('GATEWAY', 'incoming', {
                transport: message.transport,
                endpoint: message.endpoint.id,
                sender: message.sender.transportUserId,
                endpoint_type: message.endpoint.type,
                correlation_id: message.correlationId,
                ...summarizeText(text),
            });

            // May this person talk to the assistant here at all?
            //
            // Two ways to qualify, and they are not the same thing: a transport
            // that authenticated its sender has proven who they are and checked
            // their membership, while the owner allowlist is the trust anchor
            // where the transport cannot prove anything.
            //
            // Deliberately not called "is owner" — an authenticated web member
            // passes this and is not one. Anything that must be owner-only
            // should ask the participant's role, not reuse this.
            const senderIsAuthorized =
                message.senderAuthenticated === true || isOwner(message.sender.transportUserId, message.transport);
            const isDirect = message.endpoint.type === 'direct';

            // Look up without creating anything first. Only an owner — or a
            // direct chat, which has always registered its sender so a refusal
            // can be recorded — may cause a space to come into existence.
            let binding = resolveTransportBinding(message, { allowBootstrap: false });
            if (!binding.space && (senderIsAuthorized || isDirect)) {
                binding = resolveTransportBinding(message);
            }

            const space = binding.space;
            if (!space) {
                addSpanAttributes({ 'app.binding': 'unresolved' });
                logWarn('GATEWAY', 'binding_unresolved', {
                    transport: message.transport,
                    endpoint: message.endpoint.id,
                    sender_authorized: senderIsAuthorized,
                });
                return;
            }

            addSpanAttributes({ 'app.space_id': space.id, 'app.binding_source': binding.source });

            const participation = evaluateParticipation({
                message,
                space,
                declaredPrimaryGroup: options?.declaredPrimaryGroup,
            });
            recordInboundMessage(
                {
                    channel: message.transport,
                    is_direct: participation.isDirect,
                    is_primary_group: participation.isPrimaryGroup,
                },
                text.length
            );

            // An external group is answerable by people who are not owners; every
            // other surface stays owner-only, exactly as before.
            //
            // Attachments are the exception to the exception: they have always
            // required an owner, on every surface. Vision is the most expensive
            // call the assistant makes, and an attached client group is full of
            // people the operator did not vouch for.
            const isExternalTelegramGroup =
                message.transport === 'telegram' &&
                !participation.isDirect &&
                participation.groupMode === 'external' &&
                !image &&
                !voice;

            if (!senderIsAuthorized && !isExternalTelegramGroup) {
                addSpanAttributes({ 'app.access': 'denied' });
                logWarn('GATEWAY', 'ignored_non_owner', {
                    transport: message.transport,
                    endpoint: message.endpoint.id,
                    sender: message.sender.transportUserId,
                });

                if (participation.isDirect) {
                    const participant = resolveParticipant(message, space.id);
                    persist({
                        message,
                        space,
                        participantId: participant.participantId,
                        content: '[ACCESS_DENIED_DIRECT_CONTACT]',
                    });
                    // The refusal needed a space to be recorded in, but a stranger's
                    // chat must not become a working space: on start the scheduler
                    // seeds the pack's tasks into every ACTIVE space and runs them.
                    if (String(space.status || 'ACTIVE').toUpperCase() === 'ACTIVE') {
                        upsertSpace({ ...space, status: DENIED_SPACE_STATUS });
                    }
                    await reply(message, ACCESS_DENIED_REPLY, options);
                }
                return;
            }

            // Someone refused earlier has since been allowed: their chat works again.
            if (String(space.status || '').toUpperCase() === DENIED_SPACE_STATUS) {
                upsertSpace({ ...space, status: 'ACTIVE' });
                space.status = 'ACTIVE';
                const { ensureDefaultAssistantTasksForSpace, registerScheduledTasks } = await import('../core/tasks');
                ensureDefaultAssistantTasksForSpace(space.id);
                registerScheduledTasks();
            }

            const participant = resolveParticipant(message, space.id);
            addSpanAttributes({ 'app.participant_id': participant.participantId });

            let content = image ? `[PHOTO] ${text}` : voice ? '[VOICE]' : injectReplyContext(message, text);

            const stored = persist({ message, space, participantId: participant.participantId, content });
            if (!stored.inserted) {
                // The transport delivered this event before. Running the agent
                // again would answer the same question twice.
                addSpanEvent('gateway.duplicate_dropped');
                logInfo('GATEWAY', 'duplicate_dropped', {
                    transport: message.transport,
                    message_id: message.id,
                });
                return;
            }

            const settings = resolveSpaceOperationalSettings(getSpace(space.id)?.policy_json);
            addSpanAttributes({ 'app.channel_mode': settings.channel_mode });
            if (settings.channel_mode !== 'full') return;

            const standaloneThanks =
                !message.sender.isBot &&
                !message.content.attachments?.length &&
                isStandaloneThanks(text, message.addressedToAssistant);

            finishTurn = beginForegroundTurn(space.id);
            if (voice) {
                if (!participation.isDirect && !participation.isPrimaryGroup) return;
                let transcript: string | null = null;
                try {
                    if (process.env.PIPI_TELEGRAM_VOICE_MODEL?.trim() && process.env.GEMINI_API_KEY?.trim()) {
                        const audio = await getTransport(message.transport)?.resolveAttachment?.(voice);
                        if (audio) transcript = await transcribeVoice(audio, space.id);
                    }
                } catch {
                    logWarn('GATEWAY', 'voice_transcription_failed', { message_id: message.id });
                }
                if (!transcript) {
                    if (participation.isDirect || message.addressedToAssistant) {
                        await reply(
                            message,
                            'I could not transcribe that voice message. Please send it as text. No action was taken.',
                            options
                        );
                    }
                    return;
                }

                text = [text, transcript].filter(Boolean).join('\n');
                message = { ...message, content: { ...message.content, text } };
                content = injectReplyContext(message, text);
                updateVoiceTranscript(message.id, content);
            }

            if (image) {
                if (!participation.isDirect && !participation.isPrimaryGroup) return;

                // Fetched only now, past the permission checks, so an
                // unapproved sender cannot make the assistant download files.
                const resolved = await getTransport(message.transport)?.resolveAttachment?.(image);
                if (!resolved) {
                    logWarn('GATEWAY', 'attachment_unresolved', {
                        transport: message.transport,
                        attachment_id: image.id,
                    });
                    return;
                }

                await handleButlerPhoto({
                    channel: message.transport,
                    channelRef: message.endpoint.id,
                    spaceId: space.id,
                    senderId: participant.participantId,
                    caption: text,
                    image: resolved,
                    correlationId: message.correlationId,
                });
                return;
            }

            if (participation.isPrimaryGroup) {
                const authorityGuard = evaluateAuthorityGuard({
                    spaceId: space.id,
                    senderId: participant.participantId,
                    text,
                    replyTarget: message.replyTo
                        ? {
                              personId: resolveReplyTargetParticipantId(message),
                              displayName:
                                  message.replyTo.sender?.displayName || message.replyTo.sender?.username || undefined,
                              isBot: message.replyTo.sender?.isBot,
                          }
                        : undefined,
                });

                addSpanAttributes({ 'app.authority_guard_allowed': authorityGuard.allow });
                if (!authorityGuard.allow) {
                    addSpanEvent('gateway.authority_blocked');
                    await reply(message, authorityGuard.reason, options);
                    return;
                }
            }

            if (participation.isDirect) {
                const approval = await resolveRoutedApproval({
                    message,
                    spaceId: space.id,
                    participantId: participant.participantId,
                    content,
                    options,
                });
                if (approval.handled) return;
                content = approval.content;
                addSpanAttributes({ 'app.route': 'direct_butler' });
                if (
                    message.transport === 'telegram' &&
                    isOwner(message.sender.transportUserId, 'telegram') &&
                    message.endpoint.id === message.sender.transportUserId &&
                    text.trim().length > 0 &&
                    !text.trimStart().startsWith('/')
                ) {
                    try {
                        markDialogueAccepted({
                            transport: message.transport,
                            endpointType: message.endpoint.type,
                            endpointId: message.endpoint.id,
                            ownerTelegramId: message.sender.transportUserId,
                            correlationId: message.correlationId,
                        });
                    } catch {}
                }
                await handleButlerMessage({
                    channel: message.transport,
                    channelRef: message.endpoint.id,
                    senderId: participant.participantId,
                    text: content,
                    spaceId: space.id,
                    correlationId: message.correlationId,
                    ...(message.replyTo ? { requestText: text } : {}),
                    quietOnModelFailure: standaloneThanks && !approval.hasApproval,
                    reaction: approval.hasApproval ? undefined : incomingReaction(message, space.id),
                });
                return;
            }

            if (!participation.isPrimaryGroup) return;

            // A follow-up changes participation only. Approval still requires an explicit address.
            const household =
                participation.groupMode === 'household' && message.transport === 'telegram' && !message.sender.isBot;
            const key = JSON.stringify([space.id, message.endpoint.id, message.threadId, participant.participantId]);
            const otherPerson = !message.addressedToAssistant && (message.replyTo || /(?<![\p{L}\d_])@\w+/u.test(text));
            const previous =
                household && !otherPerson && !message.addressedToAssistant && !standaloneThanks
                    ? recentDialogue(key)
                    : undefined;
            const entry = previous && getOutboxEntry(previous.outboxId);
            const delivered =
                entry?.status === 'sent' &&
                entry.endpoint_id === message.endpoint.id &&
                entry.transport === message.transport &&
                entry.space_id === space.id &&
                (entry.thread_id ?? undefined) === message.threadId &&
                entry.sent_at &&
                Date.parse(entry.sent_at) <= Date.parse(message.timestamp) + 999;
            const question =
                delivered && previous?.question && text.trim() && text.length <= 500
                    ? readOutboxPayload(entry).content.text?.trim().split('\n').at(-1)?.slice(-500)
                    : undefined;
            if (previous && question) previous.question = false;
            const followup = !!question || (!!delivered && isDialogueFollowup(text));
            const shouldHandle =
                followup ||
                (await shouldHandlePrimaryGroupMessage(
                    {
                        endpointId: message.endpoint.id,
                        text,
                        addressedToAssistant: message.addressedToAssistant,
                    },
                    {
                        allowPassiveTurns: participation.groupMode !== 'external',
                        allowRequestTriggers:
                            participation.groupMode !== 'external' || participation.externalGroupMode === 'auto',
                    }
                ));
            addSpanAttributes({ 'app.primary_group_handled': shouldHandle });
            if (!shouldHandle) return;

            let hasApproval = false;
            if (message.addressedToAssistant) {
                const approval = await resolveRoutedApproval({
                    message,
                    spaceId: space.id,
                    participantId: participant.participantId,
                    content,
                    options,
                });
                if (approval.handled) return;
                content = approval.content;
                hasApproval = approval.hasApproval;
            }

            const required =
                household &&
                !otherPerson &&
                !standaloneThanks &&
                (followup || message.addressedToAssistant || hasPrimaryGroupTrigger(text)) &&
                (!!question || !/^(?:ok|okay|понял[аи]?|ладно|хорошо|ок)[.!\s]*$/iu.test(text.trim()));
            const reaction = hasApproval ? undefined : incomingReaction(message, space.id);
            if (required && reaction && (followup || hasGroupRequest(text))) reaction.requiresText = true;
            const outcome = await handleButlerMessage({
                ...(required
                    ? { household: { messageId: message.id, threadId: message.threadId, followup, question } }
                    : {}),
                channel: message.transport,
                channelRef: message.endpoint.id,
                senderId: participant.participantId,
                text: content,
                spaceId: space.id,
                correlationId: message.correlationId,
                ...(message.replyTo ? { requestText: text } : {}),
                quietOnModelFailure: standaloneThanks && !hasApproval && message.addressedToAssistant === true,
                reaction,
                ...(participation.groupMode === 'external' ? { suppressNoSend: true } : {}),
            });
            if (!required || !outcome || (outcome.status === 'no_send' && outcome.acknowledged)) return;
            if (outcome.status === 'queued') {
                if (outcome.outboxId) rememberDialogue(key, outcome.outboxId, !!outcome.question);
                return;
            }
            if (
                outcome.status === 'suppressed' &&
                !['empty-response', 'unsolicited_tail_or_topic', 'generation-error'].includes(outcome.reason)
            )
                return;
            // Do not retry the action or repeat a possibly delivered answer.
            const notice = /\p{Script=Cyrillic}/u.test(text)
                ? 'Не удалось подготовить ответ. Если просили что-то изменить, сначала проверьте результат.'
                : 'I could not prepare an answer. If you requested a change, check the result before retrying.';
            if (options?.respond) return options.respond(notice);
            const result = await sendChannelMessage(message.transport, message.endpoint.id, notice, {
                threadId: message.threadId,
                correlationId: message.correlationId,
                idempotencyKey: 'household-answer:' + space.id + ':' + message.id,
            });
            logEvent('household_answer_fallback', { spaceId: space.id, messageId: message.id, queued: result.success });
        }
    ).finally(() => finishTurn?.());
}
