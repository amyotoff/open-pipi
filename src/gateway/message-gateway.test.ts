/**
 * Routing behavior, ported from the router tests this replaces.
 *
 * Telegram cases are driven through the real normalizer so the
 * update -> IncomingMessage -> gateway seam is covered end to end, and the
 * other channels go through the compatibility bridge in router.ts. The
 * resolvers are faked here because they have their own tests against real
 * SQLite; what this file asserts is who gets answered and who does not.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

type LoadOptions = {
    isOwner?: boolean;
    isHouseholdChat?: boolean;
    approval?: { granted: string[]; denied: string[]; continuations?: any[] };
    authorityGuard?: { allow: boolean; reason?: string };
    spacePolicyJson?: string | null;
    channelMode?: string;
    groupRelevant?: boolean;
    duplicate?: boolean;
    transcript?: string | null;
    resolvedImage?: { base64: string; mimeType: string } | null;
    unknownEndpoint?: boolean;
    dialogueEvidenceThrows?: boolean;
    spaceStatus?: string;
};

async function loadGateway(options: LoadOptions = {}) {
    vi.resetModules();

    const storeMessage = vi.fn(() => ({ inserted: !options.duplicate }));
    const updateVoiceTranscript = vi.fn();
    const transcribeVoice = vi.fn(async () => options.transcript ?? null);
    const getSpace = vi.fn((spaceId: string) => ({
        id: spaceId,
        policy_json: options.spacePolicyJson ?? null,
    }));
    const getParticipantIdentity = vi.fn(() => undefined);
    const logEvent = vi.fn();
    const handleButlerMessage = vi.fn();
    const handleButlerPhoto = vi.fn();
    const sendChannelMessage = vi.fn();
    const buildChannelPersonId = vi.fn((channel: string, id: string) =>
        channel === 'telegram' ? id : `${channel}:${id}`
    );
    const evaluateAuthorityGuard = vi.fn(() => options.authorityGuard || { allow: true });
    const shouldJoinGroupConversation = vi.fn(async () => options.groupRelevant ?? false);
    const resolveAttachment = vi.fn(async () =>
        options.resolvedImage === undefined ? { base64: 'AAA', mimeType: 'image/jpeg' } : options.resolvedImage
    );
    const recordApprovalResponse = vi.fn(() => options.approval || { granted: [], denied: [] });
    const listPendingApprovalDetails = vi.fn(() =>
        (options.approval?.continuations || []).map((item) => ({
            actionClass: item.actionClass,
            toolName: item.toolName,
        }))
    );
    const executeApprovedToolContinuations = vi.fn(async () => [
        { actionClass: 'home_assistant_control_test', toolName: 'home_assistant_control', result: 'executed' },
    ]);
    const markDialogueAccepted = options.dialogueEvidenceThrows
        ? vi.fn(() => {
              throw new Error('evidence disk unavailable');
          })
        : vi.fn();

    const upsertSpace = vi.fn();
    const ensureDefaultAssistantTasksForSpace = vi.fn();
    const registerScheduledTasks = vi.fn();
    vi.doMock('../db', () => ({
        storeMessage,
        updateVoiceTranscript,
        getSpace,
        getParticipantIdentity,
        logEvent,
        upsertSpace,
        DENIED_SPACE_STATUS: 'DENIED',
    }));
    vi.doMock('../core/tasks', () => ({ ensureDefaultAssistantTasksForSpace, registerScheduledTasks }));
    vi.doMock('../core/voice-transcription', () => ({ transcribeVoice }));
    vi.doMock('../agents/butler', () => ({ handleButlerMessage, handleButlerPhoto }));
    vi.doMock('../channels/runtime', () => ({
        buildChannelPersonId,
        sendChannelMessageNow: sendChannelMessage,
        sendChannelMessage,
    }));
    vi.doMock('../config', () => ({
        BOT_NAME_ALIASES: ['pipi', 'пипи', 'jeeves', 'jivs', 'дживс'],
        isHouseholdChat: vi.fn(() => options.isHouseholdChat ?? false),
        isOwner: vi.fn(() => options.isOwner ?? true),
    }));
    vi.doMock('../utils/approvals', () => ({ recordApprovalResponse, listPendingApprovalDetails }));
    vi.doMock('../core/approval-continuation', () => ({
        executeApprovedToolContinuations,
        formatApprovedToolContinuationReply: vi.fn(() => 'Approved Home Assistant action executed.'),
    }));
    vi.doMock('../core/authority-guard', () => ({ evaluateAuthorityGuard }));
    vi.doMock('../core/local-triage', () => ({ shouldJoinGroupConversation }));
    vi.doMock('../core/space-preferences', () => ({
        resolveSpaceOperationalSettings: vi.fn(() => ({ channel_mode: options.channelMode ?? 'full' })),
        parseSpacePolicyRecord: vi.fn((raw: string | null) => (raw ? JSON.parse(raw) : {})),
    }));
    const resolveTransportBinding = vi.fn((message: any, resolveOptions?: { allowBootstrap?: boolean }) => {
        // Mirrors the real resolver: an unknown endpoint yields a space only
        // when the caller permits bootstrapping.
        if (options.unknownEndpoint && resolveOptions?.allowBootstrap === false) {
            return { binding: null, space: null, source: 'none' };
        }
        return {
            binding: null,
            space: {
                id: `${message.transport}:${message.endpoint.id}`,
                policy_json: options.spacePolicyJson ?? null,
                status: options.spaceStatus ?? 'ACTIVE',
            },
            source: options.unknownEndpoint ? 'bootstrapped' : 'binding',
        };
    });
    vi.doMock('./binding-resolver', () => ({ resolveTransportBinding }));
    vi.doMock('./participant-resolver', () => ({
        resolveParticipant: vi.fn((message: any) => ({
            participantId: buildChannelPersonId(message.transport, message.sender.transportUserId),
            participant: undefined,
            identity: {},
            membership: { role: 'owner' },
            created: false,
        })),
    }));
    vi.doMock('../transports/registry', () => ({
        getTransport: vi.fn(() => ({ resolveAttachment })),
    }));
    vi.doMock('../setup/dialogue-evidence', () => ({ markDialogueAccepted }));

    vi.doMock('./outbox', () => ({
        getOutboxEntry: (key: string) => ({
            status: key === 'pending' ? 'queued' : 'sent',
            endpoint_id: '123',
            thread_id: '3',
            transport: 'telegram',
            space_id: 'telegram:123',
            sent_at: '2025-01-01T10:00:00Z',
        }),
        readOutboxPayload: () => ({ content: { text: 'What time?' } }),
    }));
    const gateway = await import('./message-gateway');
    const participation = await import('./participation');
    const { normalizeTelegramMessage } = await import('../transports/telegram/normalizer');
    const router = await import('../router');
    participation.resetPassiveGroupCooldowns();

    return {
        handleIncoming: gateway.handleIncoming,
        handleIncomingChannelMessage: router.handleIncomingChannelMessage,
        normalizeTelegramMessage,
        mocks: {
            storeMessage,
            updateVoiceTranscript,
            transcribeVoice,
            getSpace,
            handleButlerMessage,
            handleButlerPhoto,
            sendChannelMessage,
            evaluateAuthorityGuard,
            shouldJoinGroupConversation,
            resolveAttachment,
            resolveTransportBinding,
            recordApprovalResponse,
            executeApprovedToolContinuations,
            logEvent,
            markDialogueAccepted,
            upsertSpace,
            ensureDefaultAssistantTasksForSpace,
            registerScheduledTasks,
        },
    };
}

/**
 * Overrides replace their part wholesale. Merging would leave the default
 * `text` on a photo-only fixture, and the caption path would never be tested.
 */
function telegramUpdate(overrides: Record<string, any> = {}) {
    return {
        message: overrides.message ?? { message_id: 1, date: 1_760_000_000, text: 'Привет' },
        chat: overrides.chat ?? { id: 123, type: 'private' },
        from: overrides.from ?? { id: 111, username: 'alice', first_name: 'Alice' },
        bot: { username: 'jeeves_bot', id: 42 },
    };
}

afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
});

describe('gateway: Telegram voice', () => {
    const voice = { file_id: 'audio-1', duration: 12 };

    it.each(['private', 'supergroup'])('routes a transcript once in a %s chat', async (type) => {
        vi.stubEnv('PIPI_TELEGRAM_VOICE_MODEL', 'test-model');
        vi.stubEnv('GEMINI_API_KEY', 'test-key');
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            transcript: 'PiPi, help me plan.',
        });
        const message = normalizeTelegramMessage(
            telegramUpdate({
                chat: { id: 123, type },
                message: { message_id: 1, voice },
            })
        )!;
        mocks.storeMessage.mockReturnValueOnce({ inserted: true }).mockReturnValueOnce({ inserted: false });

        await handleIncoming(message);
        await handleIncoming(message);

        expect(mocks.resolveAttachment).toHaveBeenCalledTimes(1);
        expect(mocks.transcribeVoice).toHaveBeenCalledTimes(1);
        expect(mocks.updateVoiceTranscript).toHaveBeenCalledWith(message.id, 'PiPi, help me plan.');
        expect(mocks.handleButlerMessage).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ text: 'PiPi, help me plan.' })
        );
    });

    it('never sends a failed transcription to the assistant', async () => {
        vi.stubEnv('PIPI_TELEGRAM_VOICE_MODEL', 'test-model');
        vi.stubEnv('GEMINI_API_KEY', 'test-key');
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway();
        await handleIncoming(normalizeTelegramMessage(telegramUpdate({ message: { message_id: 1, voice } }))!);
        expect(mocks.transcribeVoice).toHaveBeenCalledTimes(1);
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        expect(mocks.sendChannelMessage).toHaveBeenCalledWith('telegram', '123', expect.stringContaining('No action'));
    });

    it('does not download voice from an unapproved sender', async () => {
        vi.stubEnv('PIPI_TELEGRAM_VOICE_MODEL', 'test-model');
        vi.stubEnv('GEMINI_API_KEY', 'test-key');
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isOwner: false });
        await handleIncoming(normalizeTelegramMessage(telegramUpdate({ message: { message_id: 1, voice } }))!);
        expect(mocks.resolveAttachment).not.toHaveBeenCalled();
    });
});

describe('gateway: direct chats', () => {
    it('rejects non-owners in private chat', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isOwner: false });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        expect(mocks.sendChannelMessage).toHaveBeenCalledWith(
            'telegram',
            '123',
            'Sorry. I only work with approved users.'
        );
        expect(mocks.storeMessage).toHaveBeenCalledWith(
            expect.objectContaining({ content: '[ACCESS_DENIED_DIRECT_CONTACT]' })
        );
    });

    it('routes private owner messages to the assistant', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway();

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.handleButlerMessage).toHaveBeenCalledWith(
            expect.objectContaining({ channel: 'telegram', channelRef: '123', senderId: '111', text: 'Привет' })
        );
        expect(mocks.markDialogueAccepted).not.toHaveBeenCalled();
    });

    it('records proof when a normal owner DM reaches Butler', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway();

        await handleIncoming(
            normalizeTelegramMessage(
                telegramUpdate({
                    message: { message_id: 4, date: 1_760_000_000, text: 'Help me plan' },
                    chat: { id: 111, type: 'private' },
                })
            )!
        );

        expect(mocks.markDialogueAccepted).toHaveBeenCalledWith(
            expect.objectContaining({
                transport: 'telegram',
                endpointType: 'direct',
                endpointId: '111',
                ownerTelegramId: '111',
            })
        );
    });

    it('does not count commands as a conversation turn', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway();

        await handleIncoming(
            normalizeTelegramMessage(
                telegramUpdate({
                    message: { message_id: 5, date: 1_760_000_000, text: '/help' },
                    chat: { id: 111, type: 'private' },
                })
            )!
        );

        expect(mocks.markDialogueAccepted).not.toHaveBeenCalled();
    });

    it('still routes the owner message when evidence storage fails', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ dialogueEvidenceThrows: true });

        await expect(
            handleIncoming(
                normalizeTelegramMessage(
                    telegramUpdate({
                        message: { message_id: 6, date: 1_760_000_000, text: 'Help me plan' },
                        chat: { id: 111, type: 'private' },
                    })
                )!
            )
        ).resolves.toBeUndefined();

        expect(mocks.handleButlerMessage).toHaveBeenCalledTimes(1);
    });

    it('stores the message against the space it resolved to', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway();

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.storeMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                id: 'telegram:123:1',
                space_id: 'telegram:123',
                transport: 'telegram',
                transport_message_id: '1',
                is_bot: 0,
            })
        );
    });

    it('injects approval results into the routed text', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            approval: { granted: ['shell'], denied: [] },
        });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.handleButlerMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                text: expect.stringContaining('[SYSTEM] User approved sensitive actions: shell'),
            })
        );
    });

    it('injects reply context into the routed text', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway();

        await handleIncoming(
            normalizeTelegramMessage(
                telegramUpdate({
                    message: {
                        message_id: 1,
                        date: 1_760_000_000,
                        text: 'agreed',
                        reply_to_message: { message_id: 0, text: 'the plan', from: { id: 555, first_name: 'Sam' } },
                    },
                })
            )!
        );

        expect(mocks.handleButlerMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                text: expect.stringContaining('[Replying to Sam: "the plan"]'),
                requestText: 'agreed',
            })
        );
    });

    it('resumes an exact approved call from raw reply text and does not invoke Butler again', async () => {
        const continuation = {
            actionClass: 'home_assistant_control_test',
            toolName: 'home_assistant_control',
            toolArgs: { entity_id: 'light.kitchen', action: 'turn_off' },
        };
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            approval: { granted: [continuation.actionClass], denied: [], continuations: [continuation] },
        });

        await handleIncoming(
            normalizeTelegramMessage(
                telegramUpdate({
                    message: {
                        message_id: 2,
                        date: 1_760_000_001,
                        text: 'да',
                        reply_to_message: {
                            message_id: 1,
                            text: 'Ответь "да"/"нет" для подтверждения',
                            from: { id: 42, is_bot: true, first_name: 'Jeeves' },
                        },
                    },
                })
            )!
        );

        expect(mocks.recordApprovalResponse).toHaveBeenCalledWith(
            expect.objectContaining({ spaceId: 'telegram:123', userId: '111' }),
            'да'
        );
        expect(mocks.executeApprovedToolContinuations).toHaveBeenCalledTimes(1);
        expect(mocks.logEvent).toHaveBeenCalledWith(
            'approval_decision',
            expect.objectContaining({
                user_id: '111',
                action_class: continuation.actionClass,
                tool_name: 'home_assistant_control',
                decision: 'approved',
                source: 'message',
            })
        );
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        expect(mocks.sendChannelMessage).toHaveBeenCalledWith(
            'telegram',
            '123',
            'Approved Home Assistant action executed.'
        );
        expect(mocks.markDialogueAccepted).not.toHaveBeenCalled();
    });
});

describe('gateway: space creation', () => {
    it('does not let a stranger in an unknown group create a space', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isOwner: false,
            unknownEndpoint: true,
        });

        await handleIncoming(
            normalizeTelegramMessage(
                telegramUpdate({
                    message: { message_id: 1, date: 1_760_000_000, text: 'привет' },
                    chat: { id: 700, type: 'supergroup' },
                })
            )!
        );

        // Bootstrapping is a write. Looking up costs nothing; creating rows on
        // behalf of anyone who talks to the bot does.
        expect(mocks.resolveTransportBinding).toHaveBeenCalledTimes(1);
        expect(mocks.resolveTransportBinding).toHaveBeenCalledWith(expect.anything(), { allowBootstrap: false });
        expect(mocks.storeMessage).not.toHaveBeenCalled();
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        expect(mocks.markDialogueAccepted).not.toHaveBeenCalled();
    });

    it('connects an unknown group when an owner speaks in it', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            unknownEndpoint: true,
        });

        await handleIncoming(
            normalizeTelegramMessage(
                telegramUpdate({
                    message: { message_id: 1, date: 1_760_000_000, text: 'Помоги найти документ' },
                    chat: { id: 700, type: 'supergroup' },
                })
            )!
        );

        expect(mocks.resolveTransportBinding).toHaveBeenCalledTimes(2);
        expect(mocks.handleButlerMessage).toHaveBeenCalled();
    });

    it('still registers a direct chat so a refusal can be recorded', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isOwner: false,
            unknownEndpoint: true,
        });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.storeMessage).toHaveBeenCalledWith(
            expect.objectContaining({ content: '[ACCESS_DENIED_DIRECT_CONTACT]' })
        );
    });

    it("keeps a refused stranger's direct chat out of the active spaces, so no tasks are seeded there", async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isOwner: false,
            unknownEndpoint: true,
        });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.upsertSpace).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'telegram:123', status: 'DENIED' })
        );
        expect(mocks.ensureDefaultAssistantTasksForSpace).not.toHaveBeenCalled();
    });

    it('brings a refused chat back to work once its sender is allowed', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ spaceStatus: 'DENIED' });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.upsertSpace).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'telegram:123', status: 'ACTIVE' })
        );
        expect(mocks.ensureDefaultAssistantTasksForSpace).toHaveBeenCalledWith('telegram:123');
        expect(mocks.registerScheduledTasks).toHaveBeenCalled();
        expect(mocks.handleButlerMessage).toHaveBeenCalled();
    });

    it("leaves an owner's active chat alone", async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway();

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.upsertSpace).not.toHaveBeenCalled();
    });
});

describe('gateway: deduplication', () => {
    it('runs the assistant once when a transport redelivers the same update', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ duplicate: true });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        // The insert reported the id was already stored, so this is a replay:
        // answering again would say the same thing twice.
        expect(mocks.storeMessage).toHaveBeenCalledTimes(1);
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
    });

    it('does not consume or execute an approval for a duplicate message', async () => {
        const continuation = {
            actionClass: 'home_assistant_control_test',
            toolName: 'home_assistant_control',
            toolArgs: { entity_id: 'light.kitchen', action: 'turn_off' },
        };
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            duplicate: true,
            approval: { granted: [continuation.actionClass], denied: [], continuations: [continuation] },
        });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate({ message: { message_id: 9, text: 'да' } }))!);

        expect(mocks.recordApprovalResponse).not.toHaveBeenCalled();
        expect(mocks.executeApprovedToolContinuations).not.toHaveBeenCalled();
    });
});

describe('gateway: household groups', () => {
    const householdUpdate = (text: string) =>
        telegramUpdate({
            message: { message_id: 1, date: 1_760_000_000, text },
            chat: { id: 123, type: 'supergroup' },
        });

    it.each(['pending', 'delivered'])(
        'links one answer to a %s question only for the same person and topic',
        async (status) => {
            const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isHouseholdChat: true });
            let id = 0;
            const send = (text: string, sender = 111, topic = 3, reply = false) =>
                handleIncoming(
                    normalizeTelegramMessage(
                        telegramUpdate({
                            message: {
                                message_id: ++id,
                                date: 1760000000,
                                text,
                                message_thread_id: topic,
                                ...(reply
                                    ? { reply_to_message: { message_id: 42, from: { id: 222 }, text: 'When?' } }
                                    : {}),
                            },
                            from: { id: sender },
                            chat: { id: 123, type: 'supergroup' },
                        })
                    )!
                );
            mocks.handleButlerMessage.mockResolvedValueOnce({ status: 'queued', question: true, outboxId: status });
            await send('PiPi, help me');
            await send('10:30', 222);
            await send('10:30', 111, 4);
            await send('10:30', 111, 3, true);
            await send('10:30');
            await send('10:35');
            expect(mocks.handleButlerMessage).toHaveBeenCalledTimes(status === 'pending' ? 1 : 2);
            if (status === 'delivered')
                expect(mocks.handleButlerMessage.mock.calls[1][0].household).toMatchObject({
                    followup: true,
                    question: 'What time?',
                });
            expect(mocks.recordApprovalResponse).not.toHaveBeenCalled();
        }
    );

    it('expires the follow-up window after five minutes', async () => {
        vi.useFakeTimers();
        try {
            const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isHouseholdChat: true });
            const send = (text: string) =>
                handleIncoming(
                    normalizeTelegramMessage(
                        telegramUpdate({
                            message: { message_id: 1, date: 1760000000, text, message_thread_id: 3 },
                            chat: { id: 123, type: 'supergroup' },
                        })
                    )!
                );
            mocks.handleButlerMessage.mockResolvedValueOnce({
                status: 'queued',
                question: true,
                outboxId: 'delivered',
            });
            await send('PiPi, help');
            vi.advanceTimersByTime(300000);
            await send('10:30');
            expect(mocks.handleButlerMessage).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        { status: 'no_send' },
        { status: 'suppressed', reason: 'empty-response' },
        { status: 'failed', reason: 'unavailable' },
    ])('queues one notice for %o without retrying the agent', async (outcome) => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isHouseholdChat: true });
        mocks.handleButlerMessage.mockResolvedValueOnce(outcome);
        mocks.sendChannelMessage.mockResolvedValueOnce({ success: true });
        await handleIncoming(normalizeTelegramMessage(householdUpdate('PiPi, help me'))!);
        expect(mocks.handleButlerMessage).toHaveBeenCalledOnce();
        expect(mocks.sendChannelMessage).toHaveBeenCalledExactlyOnceWith(
            'telegram',
            '123',
            expect.stringContaining('check the result'),
            expect.objectContaining({ idempotencyKey: expect.stringMatching(/^household-answer:/) })
        );
    });

    it('keeps passive turns and policy suppression quiet', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            groupRelevant: true,
        });
        mocks.handleButlerMessage
            .mockResolvedValueOnce({ status: 'no_send' })
            .mockResolvedValueOnce({ status: 'suppressed', reason: 'channel-policy' });
        await handleIncoming(normalizeTelegramMessage(householdUpdate('Nice day'))!);
        await handleIncoming(normalizeTelegramMessage(householdUpdate('PiPi, help'))!);
        expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
    });

    it('routes trigger messages to the assistant', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isHouseholdChat: true });

        await handleIncoming(normalizeTelegramMessage(householdUpdate('Помоги найти документ'))!);

        expect(mocks.handleButlerMessage).toHaveBeenCalled();
    });

    it('stays passive when the local relevance gate says no', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            groupRelevant: false,
        });

        await handleIncoming(normalizeTelegramMessage(householdUpdate('обычная болтовня'))!);

        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        // It still remembers what was said, it just does not speak.
        expect(mocks.storeMessage).toHaveBeenCalled();
    });

    it('joins when the local relevance gate finds concrete value', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            groupRelevant: true,
        });

        await handleIncoming(normalizeTelegramMessage(householdUpdate('обычная болтовня'))!);

        expect(mocks.handleButlerMessage).toHaveBeenCalled();
    });

    it('does not treat an unaddressed group yes as approval for a physical action', async () => {
        const continuation = {
            actionClass: 'home_assistant_control_test',
            toolName: 'home_assistant_control',
            toolArgs: { entity_id: 'light.kitchen', action: 'turn_off' },
        };
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            groupRelevant: true,
            approval: { granted: [continuation.actionClass], denied: [], continuations: [continuation] },
        });

        await handleIncoming(normalizeTelegramMessage(householdUpdate('да'))!);

        expect(mocks.recordApprovalResponse).not.toHaveBeenCalled();
        expect(mocks.executeApprovedToolContinuations).not.toHaveBeenCalled();
    });

    it('applies a cooldown after a passive relevance-based reply', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            groupRelevant: true,
        });

        await handleIncoming(normalizeTelegramMessage(householdUpdate('первая болтовня'))!);
        await handleIncoming(
            normalizeTelegramMessage(
                telegramUpdate({
                    message: { message_id: 2, date: 1_760_000_000, text: 'вторая болтовня' },
                    chat: { id: 123, type: 'supergroup' },
                })
            )!
        );

        expect(mocks.handleButlerMessage).toHaveBeenCalledTimes(1);
    });

    it('answers when addressed even while the relevance gate is cold', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            groupRelevant: false,
        });

        await handleIncoming(normalizeTelegramMessage(householdUpdate('@jeeves_bot что там'))!);

        expect(mocks.handleButlerMessage).toHaveBeenCalled();
    });

    it('blocks a message the authority guard rejects', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isHouseholdChat: true,
            authorityGuard: { allow: false, reason: 'Not your call.' },
        });

        await handleIncoming(normalizeTelegramMessage(householdUpdate('Помоги'))!);

        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        expect(mocks.sendChannelMessage).toHaveBeenCalledWith('telegram', '123', 'Not your call.');
    });
});

describe('gateway: external groups', () => {
    const externalPolicy = JSON.stringify({ external_group_enabled: true, external_group_mode: 'mention_only' });
    const autoPolicy = JSON.stringify({ external_group_enabled: true, external_group_mode: 'auto' });

    const externalUpdate = (text: string) =>
        telegramUpdate({
            message: { message_id: 1, date: 1_760_000_000, text },
            chat: { id: 500, type: 'supergroup' },
        });

    it('answers a mention from a non-owner', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isOwner: false,
            spacePolicyJson: externalPolicy,
        });

        await handleIncoming(normalizeTelegramMessage(externalUpdate('@jeeves_bot помоги'))!);

        expect(mocks.handleButlerMessage).toHaveBeenCalledWith(expect.objectContaining({ suppressNoSend: true }));
    });

    it('stays quiet in mention-only mode without a mention', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isOwner: false,
            spacePolicyJson: externalPolicy,
            groupRelevant: true,
        });

        await handleIncoming(normalizeTelegramMessage(externalUpdate('помоги найти документ'))!);

        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
    });

    it('handles request triggers in auto mode', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isOwner: false,
            spacePolicyJson: autoPolicy,
        });

        await handleIncoming(normalizeTelegramMessage(externalUpdate('помоги найти документ'))!);

        expect(mocks.handleButlerMessage).toHaveBeenCalled();
    });

    it('still refuses a non-owner in a group that was never attached', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isOwner: false });

        await handleIncoming(normalizeTelegramMessage(externalUpdate('@jeeves_bot помоги'))!);

        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
    });
});

describe('gateway: photos', () => {
    const photoUpdate = (chat: Record<string, unknown> = { id: 123, type: 'private' }) =>
        telegramUpdate({
            message: {
                message_id: 1,
                date: 1_760_000_000,
                caption: 'What is this?',
                photo: [
                    { file_id: 'small', file_unique_id: 'u1' },
                    { file_id: 'large', file_unique_id: 'u2' },
                ],
            },
            chat,
        });

    it('routes a photo to the vision path with bytes the transport resolved', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway();

        await handleIncoming(normalizeTelegramMessage(photoUpdate())!);

        expect(mocks.handleButlerPhoto).toHaveBeenCalledWith(
            expect.objectContaining({
                channel: 'telegram',
                channelRef: '123',
                caption: 'What is this?',
                image: { base64: 'AAA', mimeType: 'image/jpeg' },
            })
        );
        expect(mocks.storeMessage).toHaveBeenCalledWith(expect.objectContaining({ content: '[PHOTO] What is this?' }));
    });

    it('does not download an attachment for a sender it refuses', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isOwner: false });

        await handleIncoming(normalizeTelegramMessage(photoUpdate())!);

        // Fetching first would let anyone make the assistant pull files.
        expect(mocks.resolveAttachment).not.toHaveBeenCalled();
        expect(mocks.handleButlerPhoto).not.toHaveBeenCalled();
    });

    it('gives up quietly when the transport cannot resolve the attachment', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ resolvedImage: null });

        await handleIncoming(normalizeTelegramMessage(photoUpdate())!);

        expect(mocks.handleButlerPhoto).not.toHaveBeenCalled();
    });

    it('refuses a photo from a non-owner even in an attached external group', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({
            isOwner: false,
            spacePolicyJson: JSON.stringify({ external_group_enabled: true, external_group_mode: 'auto' }),
        });

        await handleIncoming(normalizeTelegramMessage(photoUpdate({ id: 500, type: 'supergroup' }))!);

        // Text from strangers is fine in a group the operator attached on
        // purpose. Vision is the priciest call the assistant makes, and has
        // always needed an owner on every surface.
        expect(mocks.resolveAttachment).not.toHaveBeenCalled();
        expect(mocks.handleButlerPhoto).not.toHaveBeenCalled();
    });

    it('ignores a photo in a group the assistant does not take part in', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ isHouseholdChat: false });

        await handleIncoming(normalizeTelegramMessage(photoUpdate({ id: 500, type: 'supergroup' }))!);

        expect(mocks.handleButlerPhoto).not.toHaveBeenCalled();
    });
});

describe('gateway: channel modes', () => {
    it('stores inbox-mode messages without answering them', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ channelMode: 'inbox' });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.storeMessage).toHaveBeenCalled();
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
    });

    it('stores inbox-mode photos without running vision', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ channelMode: 'inbox' });

        await handleIncoming(
            normalizeTelegramMessage(
                telegramUpdate({
                    message: {
                        message_id: 1,
                        date: 1_760_000_000,
                        caption: 'look',
                        photo: [{ file_id: 'large', file_unique_id: 'u2' }],
                    },
                })
            )!
        );

        expect(mocks.storeMessage).toHaveBeenCalled();
        expect(mocks.handleButlerPhoto).not.toHaveBeenCalled();
    });

    it('stores notify-only messages without answering them', async () => {
        const { handleIncoming, normalizeTelegramMessage, mocks } = await loadGateway({ channelMode: 'notify_only' });

        await handleIncoming(normalizeTelegramMessage(telegramUpdate())!);

        expect(mocks.storeMessage).toHaveBeenCalled();
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
    });
});

describe('gateway: other channels through the compatibility bridge', () => {
    const whatsappMessage = (overrides: Record<string, unknown> = {}) => ({
        channel: 'whatsapp',
        channelRef: '3931234@s.whatsapp.net',
        senderId: '3931234',
        senderUsername: null,
        senderDisplayName: 'Alex',
        messageId: 'wa-1',
        text: 'Привет',
        isDirect: true,
        ...overrides,
    });

    it('routes direct owner messages to the assistant', async () => {
        const { handleIncomingChannelMessage, mocks } = await loadGateway();

        await handleIncomingChannelMessage(whatsappMessage() as any);

        expect(mocks.handleButlerMessage).toHaveBeenCalledWith(
            expect.objectContaining({ channel: 'whatsapp', senderId: 'whatsapp:3931234' })
        );
    });

    it('refuses a non-owner through the shared sender', async () => {
        const { handleIncomingChannelMessage, mocks } = await loadGateway({ isOwner: false });

        await handleIncomingChannelMessage(whatsappMessage() as any);

        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        expect(mocks.sendChannelMessage).toHaveBeenCalledWith(
            'whatsapp',
            '3931234@s.whatsapp.net',
            'Sorry. I only work with approved users.'
        );
    });

    it('answers a trigger in the channel it declares as its primary group', async () => {
        const { handleIncomingChannelMessage, mocks } = await loadGateway();

        await handleIncomingChannelMessage(
            whatsappMessage({
                channelRef: '12036@g.us',
                isDirect: false,
                isPrimaryGroup: true,
                text: 'Помоги найти документ',
            }) as any
        );

        expect(mocks.handleButlerMessage).toHaveBeenCalled();
    });

    it('does not approve a physical action when replying to a different bot', async () => {
        const continuation = {
            actionClass: 'home_assistant_control_test',
            toolName: 'home_assistant_control',
            toolArgs: { entity_id: 'light.kitchen', action: 'turn_off' },
        };
        const { handleIncomingChannelMessage, mocks } = await loadGateway({
            groupRelevant: true,
            approval: { granted: [continuation.actionClass], denied: [], continuations: [continuation] },
        });

        await handleIncomingChannelMessage(
            whatsappMessage({
                channelRef: '12036@g.us',
                isDirect: false,
                isPrimaryGroup: true,
                text: 'yes',
                botUsername: 'pipi_bot',
                botUserId: 'bot-1',
                replyTo: { senderId: 'other-bot', senderUsername: 'other_bot', isBot: true, text: 'confirm?' },
            }) as any
        );

        expect(mocks.recordApprovalResponse).not.toHaveBeenCalled();
        expect(mocks.executeApprovedToolContinuations).not.toHaveBeenCalled();
    });

    it('resumes once when a primary-group reply targets the exact assistant bot', async () => {
        const continuation = {
            actionClass: 'home_assistant_control_test',
            toolName: 'home_assistant_control',
            toolArgs: { entity_id: 'light.kitchen', action: 'turn_off' },
        };
        const { handleIncomingChannelMessage, mocks } = await loadGateway({
            approval: { granted: [continuation.actionClass], denied: [], continuations: [continuation] },
        });

        await handleIncomingChannelMessage(
            whatsappMessage({
                channelRef: '12036@g.us',
                isDirect: false,
                isPrimaryGroup: true,
                text: 'yes',
                botUsername: 'pipi_bot',
                botUserId: 'bot-1',
                replyTo: { senderId: 'bot-1', senderUsername: 'pipi_bot', isBot: true, text: 'confirm?' },
            }) as any
        );

        expect(mocks.recordApprovalResponse).toHaveBeenCalledWith(expect.anything(), 'yes');
        expect(mocks.executeApprovedToolContinuations).toHaveBeenCalledTimes(1);
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
    });

    it('ignores a group the channel does not declare as primary', async () => {
        const { handleIncomingChannelMessage, mocks } = await loadGateway();

        await handleIncomingChannelMessage(
            whatsappMessage({
                channelRef: '999@g.us',
                isDirect: false,
                isPrimaryGroup: false,
                text: 'Помоги найти документ',
            }) as any
        );

        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
    });

    it('prefers an in-place reply for a refusal when the channel offers one', async () => {
        const { handleIncomingChannelMessage, mocks } = await loadGateway({ isOwner: false });
        const respond = vi.fn();

        await handleIncomingChannelMessage(whatsappMessage({ respond }) as any);

        expect(respond).toHaveBeenCalledWith('Sorry. I only work with approved users.');
        expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
    });
});
