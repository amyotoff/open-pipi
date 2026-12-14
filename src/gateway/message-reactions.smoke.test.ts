import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LLMRequest, LLMResponse, LLMToolCall } from '../core/llm-types';

const model = vi.hoisted(() => vi.fn<(request: LLMRequest) => Promise<LLMResponse>>());
const localModel = vi.hoisted(() => vi.fn());
const openPage = vi.hoisted(() => vi.fn());
const telegram = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<true | { message_id: number }>>());
vi.mock('../core/llm-gateway', () => ({ generateLLM: model }));
vi.mock('../core/ollama', () => ({ processWithOllama: localModel }));
vi.mock('../utils/browser', async (load) => ({
    ...(await load<typeof import('../utils/browser')>()),
    assertSafeBrowserUrl: async (url: string) => url,
    withBrowserContext: (task: (context: unknown) => Promise<string>) =>
        task({
            newPage: async () => ({
                setDefaultNavigationTimeout() {},
                goto: openPage,
                evaluate: async () => 'Found two relevant reports.',
                close: async () => {},
            }),
        }),
}));

let directory: string;
let db: typeof import('../db');
let route: typeof import('./message-gateway').handleIncoming;
let normalize: typeof import('../transports/telegram/normalizer').normalizeTelegramMessage;

function response(text: string, toolCalls: LLMToolCall[] = []): LLMResponse {
    return {
        text,
        toolCalls,
        message: { role: 'assistant', content: text, toolCalls },
        sources: [],
        usage: { inputTokens: 0, outputTokens: 0 },
    };
}

function incoming(text: string, { chat = 101, thread, id = 17 }: { chat?: number; thread?: number; id?: number } = {}) {
    return normalize({
        message: { message_id: id, message_thread_id: thread, text },
        chat: { id: chat, type: chat < 0 ? 'supergroup' : 'private' },
        from: { id: 101, first_name: 'Owner' },
        bot: { id: 42, username: 'pipi_bot' },
    })!;
}

function reactionPayload(chat: string, emoji: string, id = 17) {
    return {
        chat_id: chat,
        message_id: id,
        reaction: [{ type: 'emoji', emoji }],
    };
}

function queuedText(): string[] {
    const rows = db.getDb().prepare('SELECT payload_json FROM outbox ORDER BY rowid').all() as {
        payload_json: string;
    }[];
    return rows.map(({ payload_json }) => JSON.parse(payload_json).content.text);
}

beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'open-pipi-reactions-'));
    vi.stubEnv('DATA_DIR', directory);
    vi.stubEnv('OWNER_TG_IDS', '101');
    vi.stubEnv('HOUSEHOLD_CHAT_ID', '-1000099');
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'test:telegram-token');
    vi.stubEnv('OPENROUTER_API_KEY', 'fixture-key');
    vi.stubEnv('PIPI_LOCAL_ROUTING_ENABLED', 'false');
    vi.resetModules();
    model.mockReset();
    localModel.mockReset();
    openPage.mockReset();
    telegram.mockReset().mockResolvedValue(true);
    db = await import('../db');
    db.initDatabase();
    const { bot } = await import('../channels/telegram');
    vi.spyOn(bot.telegram, 'callApi').mockImplementation((...args) => telegram(...args));
    const { TelegramTransportAdapter } = await import('../transports/telegram/adapter');
    const { registerTransport } = await import('../transports/registry');
    registerTransport(new TelegramTransportAdapter());
    ({ handleIncoming: route } = await import('./message-gateway'));
    ({ normalizeTelegramMessage: normalize } = await import('../transports/telegram/normalizer'));
});

afterEach(() => {
    db.closeDatabase();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
});

describe('Telegram model outages', () => {
    async function failLocalModel() {
        const ollama = await vi.importActual<typeof import('../core/ollama')>('../core/ollama');
        localModel.mockImplementation(ollama.processWithOllama);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(null, { status: 503 }))
        );
        model.mockRejectedValue(Object.assign(new Error('Service unavailable.'), { status: 503 }));
    }

    it('stays quiet on a 429 after reactions were turned off', async () => {
        const chat = -1000099;
        const space = db.ensureTelegramSpace(String(chat), 'supergroup');
        db.upsertGroundingOverride({
            space_id: space.id,
            kind: 'rule',
            subject: 'Message reactions',
            content: 'off',
        });
        model.mockRejectedValue(Object.assign(new Error('Too many requests.'), { status: 429 }));

        await route(incoming('@pipi_bot, Спасибо!', { chat, thread: 324 }));

        expect(model).toHaveBeenCalledTimes(2);
        expect(telegram).not.toHaveBeenCalled();
        expect(queuedText()).toEqual([]);
    });

    it('gives a brief temporary error for a question during a confirmed 429', async () => {
        model.mockRejectedValue(new Error('exceeded retry limit, last status: 429 Too Many Requests'));

        await route(incoming('Когда подали отчёт?'));

        expect(queuedText()).toEqual(['Сейчас модель перегружена. Попробуй чуть позже.']);
    });

    it.each([
        { text: 'Спасибо!', pending: false, sendsError: false },
        { text: 'Спасибо!', pending: true, sendsError: true },
        { text: 'Спасибо, проверь смету.', pending: false, sendsError: true },
        { text: 'Спасибо?', pending: false, sendsError: true },
    ])(
        'handles failed local fallback for "$text" (pending approval: $pending)',
        async ({ text, pending, sendsError }) => {
            await failLocalModel();
            if (pending) {
                const approvals = await import('../utils/approvals');
                approvals.requireToolApproval(
                    'browse_web',
                    { chatId: '101', spaceId: 'telegram:101', userId: '101' },
                    'Read an external report'
                );
            }

            await route(incoming(text));

            expect(localModel).toHaveBeenCalledOnce();
            expect(queuedText()).toEqual(
                sendsError ? ['Сейчас не удалось получить ответ от модели. Проверь LLM/Ollama и попробуй ещё раз.'] : []
            );
        }
    );
});

describe('Telegram household follow-ups', () => {
    it('tracks the last part in the originating topic when mirroring the answer', async () => {
        const { sendSpaceMessage } = await import('../channels/runtime');
        const space = db.ensureTelegramSpace('-1000099', 'supergroup');
        db.ensureTransportBinding({
            transport: 'telegram',
            endpointId: '-1000100',
            endpointType: 'group',
            spaceId: space.id,
        });
        const receipt = await sendSpaceMessage(space.id, 'word '.repeat(1300) + 'Which day?', {
            replyOrigin: { transport: 'telegram', endpointId: '-1000100', threadId: '123' },
        });
        const rows = db
            .getDb()
            .prepare('SELECT id,endpoint_id,thread_id,payload_json FROM outbox ORDER BY rowid')
            .all() as Array<{ id: string; endpoint_id: string; thread_id: string | null; payload_json: string }>;
        const local = rows.filter((r) => r.endpoint_id === '-1000100');
        expect(local.length).toBeGreaterThan(1);
        expect(local.every((r) => r.thread_id === '123')).toBe(true);
        expect(rows.filter((r) => r.endpoint_id === '-1000099').map((r) => r.thread_id)).toEqual(local.map(() => null));
        expect(receipt.messageId).toBe('outbox:' + local.at(-1)?.id);
        expect(local.at(-1)?.payload_json).toContain('Which day?');
    });

    it('uses the delivered question once in its topic and deduplicates replay', async () => {
        const { processNextDelivery } = await import('./delivery-worker');
        const chat = -1000099,
            thread = 324;
        model.mockResolvedValueOnce(response('Which day?')).mockResolvedValueOnce(response('I will check Saturday.'));
        await route(incoming('@pipi_bot, help plan a trip?', { chat, thread }));
        const row = db.getDb().prepare('SELECT id, thread_id FROM outbox').get() as { id: string; thread_id: string };
        expect(row.thread_id).toBe('324');
        telegram.mockResolvedValueOnce({ message_id: 123 });
        expect(await processNextDelivery()).toBe(true);
        expect(telegram).toHaveBeenCalledWith(
            'sendMessage',
            expect.objectContaining({ message_thread_id: thread, text: 'Which day?' })
        );
        const answer = incoming('Saturday', { chat, thread, id: 18 });
        // The next Telegram update can be stamped earlier than the previous bot write.
        answer.timestamp = new Date(Date.now() - 500).toISOString();
        await route(answer);
        await route(answer);
        expect(model).toHaveBeenCalledTimes(2);
        expect(model.mock.calls[1][0].messages.at(-1)?.content).toContain(
            '[Replying to assistant: "Which day?"]\nSaturday'
        );
        expect(queuedText()).toEqual(['Which day?', 'I will check Saturday.']);
    });
});

describe('Telegram native message reactions', () => {
    it('sends a native heart for thanks, deduplicates replay and leaves other bindings alone', async () => {
        localModel.mockResolvedValueOnce({ text: '[[REACT:❤️]]\nВсегда пожалуйста!', fromOllama: true });
        db.ensureTelegramSpace('101');
        db.ensureTransportBinding({
            transport: 'telegram',
            endpointId: '202',
            endpointType: 'direct',
            spaceId: 'telegram:101',
        });
        const message = incoming('Спасибо большое! 🙏');
        await route(message);
        await route(message);

        expect(localModel).toHaveBeenCalledOnce();
        expect(localModel.mock.calls[0][1]).toContain('remembered preferences');
        expect(telegram).toHaveBeenCalledExactlyOnceWith(
            'setMessageReaction',
            reactionPayload('101', '❤'),
            expect.objectContaining({ signal: expect.anything() })
        );
        expect(queuedText()).toEqual([]);
    });

    it('reacts to a funny Italian anecdote on the triggering message inside its group topic', async () => {
        model.mockResolvedValueOnce(response('[[REACT:😁]]\nAlmeno ora è puntuale.'));
        const message = incoming('@pipi_bot, ho comprato una sveglia al gatto. Ora mi sveglia lui alle cinque.', {
            chat: -1000099,
            thread: 324,
        });
        await route(message);

        expect(model.mock.calls[0][0].messages[0].content).toContain('genuine joke');
        expect(telegram).toHaveBeenCalledExactlyOnceWith(
            'setMessageReaction',
            reactionPayload('-1000099', '😁'),
            expect.objectContaining({ signal: expect.anything() })
        );
        expect(queuedText()).toEqual([]);
    });

    it('retries the same set once on a transient error and gives up when reactions are disabled', async () => {
        telegram
            .mockRejectedValueOnce(new Error('socket closed'))
            .mockResolvedValueOnce(true)
            .mockRejectedValueOnce(Object.assign(new Error('REACTION_INVALID'), { code: 400 }));
        localModel.mockResolvedValue({ text: '[[REACT:🙏]]\nРад помочь.', fromOllama: true });

        await route(incoming('Спасибо!'));
        await route(incoming('Спасибо!', { id: 18 }));
        expect(telegram.mock.calls.map(([method, payload]) => [method, payload])).toEqual([
            ['setMessageReaction', reactionPayload('101', '🙏')],
            ['setMessageReaction', reactionPayload('101', '🙏')],
            ['setMessageReaction', reactionPayload('101', '🙏', 18)],
        ]);
        expect(queuedText()).toEqual(['Рад помочь.']);
    });

    it('does not make the owner’s suggestion acceptance into a reaction or an approval', async () => {
        const approvals = await import('../utils/approvals');
        const scope = { chatId: '101', spaceId: 'telegram:101', userId: '101' };
        approvals.requireToolApproval('web', scope, 'Open external research');
        model.mockResolvedValueOnce(
            response(
                '[[REACT:👍]]\nПонял, берём этот вариант. Когда захочешь запустить внешнее исследование, подтверди его отдельно.'
            )
        );

        await route(incoming('берём'));
        expect(approvals.listPendingApprovalActions(scope)).toEqual(['web']);
        expect(telegram).not.toHaveBeenCalled();
        expect(queuedText()).toEqual([
            'Понял, берём этот вариант. Когда захочешь запустить внешнее исследование, подтверди его отдельно.',
        ]);
    });

    it('never runs a mutating tool packaged with a social reaction', async () => {
        model
            .mockResolvedValueOnce(
                response('[[REACT:👍]]\nПонял, берём этот вариант.', [
                    {
                        id: 'unrequested-reminder',
                        name: 'automations',
                        args: {
                            operation: 'set_reminder',
                            content: 'Проверить смету',
                            remind_at: new Date(Date.now() + 3_600_000).toISOString(),
                        },
                    },
                ])
            )
            .mockResolvedValueOnce(response('Понял, берём этот вариант.'));

        await route(incoming('берём'));
        expect(model.mock.calls[1][0].toolChoice).toBe('none');
        expect(db.getDb().prepare('SELECT id FROM reminders').all()).toEqual([]);
        expect(telegram).not.toHaveBeenCalled();
        expect(queuedText()).toEqual(['Понял, берём этот вариант.']);
    });

    it('keeps a substantive answer when the model also proposes a reaction', async () => {
        model.mockResolvedValueOnce(response('[[REACT:👍]]\nОтчёт подан в пятницу.'));
        await route(incoming('Когда подали отчёт?'));

        expect(model.mock.calls[0][0].messages[0].content).not.toContain('genuine joke');
        expect(telegram).not.toHaveBeenCalled();
        expect(queuedText()).toEqual(['Отчёт подан в пятницу.']);
    });

    it('honors no reactions now and persists a standing preference with the existing grounding tool', async () => {
        const { MESSAGE_REACTION_RULE } = await import('../core/message-reactions');
        model
            .mockResolvedValueOnce(response('[[REACT:❤]]\nХорошо, в этом ответе без эмоджи.'))
            .mockResolvedValueOnce(
                response('[[REACT:👀]]', [
                    {
                        id: 'preferences',
                        name: 'grounding_add_override',
                        args: { kind: 'rule', subject: MESSAGE_REACTION_RULE, content: 'off' },
                    },
                ])
            )
            .mockResolvedValueOnce(response('Запомнил: в этом чате больше не буду ставить реакции.'))
            .mockResolvedValueOnce(response('[[REACT:😁]]\nКот обошёл будильник.'));

        await route(incoming('Только этот ответ без эмоджи.'));
        await route(incoming('Дальше без эмоджи.', { id: 18 }));
        await route(incoming('Поставил коту будильник. Теперь кот будит меня ровно в пять.', { id: 19 }));

        expect(db.listGroundingOverrides('telegram:101', { subject: MESSAGE_REACTION_RULE })).toEqual([
            expect.objectContaining({ kind: 'rule', content: 'off' }),
        ]);
        expect(telegram).not.toHaveBeenCalled();
        expect(queuedText()).toEqual([
            'Хорошо, в этом ответе без эмоджи.',
            'Запомнил: в этом чате больше не буду ставить реакции.',
            'Кот обошёл будильник.',
        ]);
    });

    it.each([true, false])('sets 👀 only for admitted research (approval granted: %s)', async (approved) => {
        const approvals = await import('../utils/approvals');
        const scope = { chatId: '101', spaceId: 'telegram:101', userId: '101' };
        db.ensureTelegramSpace('101');
        db.updateSpacePolicy('telegram:101', { browser: true });
        if (approved) {
            approvals.requireToolApproval('browse_web', scope, 'Open external research');
            approvals.approvePendingAction(scope, 'browse_web');
        }
        telegram.mockImplementation(async () => {
            throw new Error('socket closed');
        });
        openPage.mockImplementation(async () => {
            expect(telegram.mock.calls[0].slice(0, 2)).toEqual(['setMessageReaction', reactionPayload('101', '👀')]);
            expect(queuedText()).toEqual([]);
        });
        model
            .mockResolvedValueOnce(
                response('[[REACT:👀]]', [
                    { id: 'research', name: 'web', args: { operation: 'read_page', url: 'https://example.com/rail' } },
                ])
            )
            .mockResolvedValueOnce(
                response(approved ? 'Нашёл два отчёта о железных дорогах.' : 'Нужно подтверждение.')
            );
        await route(incoming('Исследуй состояние железных дорог.'));

        expect(openPage).toHaveBeenCalledTimes(approved ? 1 : 0);
        expect(telegram).toHaveBeenCalledTimes(approved ? 2 : 0);
        expect(model).toHaveBeenCalledTimes(2);
        expect(queuedText()).toEqual([approved ? 'Нашёл два отчёта о железных дорогах.' : 'Нужно подтверждение.']);
    });

    it('recovers the required text when a tool result is followed by reaction plus NO_SEND', async () => {
        const approvals = await import('../utils/approvals');
        const scope = { chatId: '101', spaceId: 'telegram:101', userId: '101' };
        db.ensureTelegramSpace('101');
        db.updateSpacePolicy('telegram:101', { browser: true });
        approvals.requireToolApproval('browse_web', scope, 'Open external research');
        approvals.approvePendingAction(scope, 'browse_web');
        model
            .mockResolvedValueOnce(
                response('[[REACT:👀]]', [
                    { id: 'browser', name: 'web', args: { operation: 'read_page', url: 'https://example.com/rail' } },
                ])
            )
            .mockResolvedValueOnce(response('[[REACT:👀]]\n[NO_SEND]'))
            .mockResolvedValueOnce(response('Нашёл два отчёта о железных дорогах.'));

        await route(incoming('Исследуй состояние железных дорог.'));
        expect(model.mock.calls[2][0].toolChoice).toBe('none');
        expect(telegram.mock.calls.map(([method]) => method)).toEqual(['setMessageReaction']);
        expect(queuedText()).toEqual(['Нашёл два отчёта о железных дорогах.']);
    });

    it('honors a standing sparse preference even if the model asks to send 👀', async () => {
        const approvals = await import('../utils/approvals');
        const scope = { chatId: '101', spaceId: 'telegram:101', userId: '101' };
        db.ensureTelegramSpace('101');
        db.updateSpacePolicy('telegram:101', { browser: true });
        db.upsertGroundingOverride({
            space_id: scope.spaceId,
            kind: 'rule',
            subject: 'Message reactions',
            content: 'sparse',
        });
        approvals.requireToolApproval('browse_web', scope, 'Open external research');
        approvals.approvePendingAction(scope, 'browse_web');
        model
            .mockResolvedValueOnce(
                response('[[REACT:👀]]', [
                    { id: 'browser', name: 'web', args: { operation: 'read_page', url: 'https://example.com/rail' } },
                ])
            )
            .mockResolvedValueOnce(response('Нашёл два отчёта о железных дорогах.'));

        await route(incoming('Исследуй состояние железных дорог.'));
        expect(model.mock.calls[0][0].messages[0].content).not.toContain('[[REACT:👀]]');
        expect(openPage).toHaveBeenCalledOnce();
        expect(telegram.mock.calls.some(([method]) => method === 'setMessageReaction')).toBe(false);
        expect(queuedText()).toEqual(['Нашёл два отчёта о железных дорогах.']);
    });
});
