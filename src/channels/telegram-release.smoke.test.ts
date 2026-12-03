import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('dotenv', async (importOriginal) => {
    const original = await importOriginal<typeof import('dotenv')>();
    const config = () => ({});
    return { ...original, config, default: { ...original, config } };
});

const ownerId = 700001;
const actor = { id: ownerId, is_bot: false, first_name: 'Offline Owner', username: 'offline_owner' };
const chat = { id: ownerId, type: 'private' as const, first_name: actor.first_name };
const botInfo = {
    id: 700002,
    is_bot: true,
    first_name: 'Offline PiPi',
    username: 'offline_pipi_bot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
};

type Reply = {
    chat_id: number | string;
    text: string;
    reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
};

it('answers /start, /setup, /today and /tasks through the Telegram command adapter offline', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-pipi-telegram-release-'));
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('TELEGRAM_BOT_TOKEN', '700002:offline-release-smoke');
    vi.stubEnv('OWNER_TG_IDS', String(ownerId));
    vi.stubEnv('OWNER_IDENTITIES', '');
    vi.stubEnv('BOOTSTRAP_OWNER_MODE', 'false');
    vi.stubEnv('BOOTSTRAP_PACK', 'jeeves');
    vi.stubEnv('BOT_DISPLAY_NAME', 'Offline PiPi');
    vi.stubEnv('HOUSEHOLD_CHAT_ID', '');
    vi.stubEnv('TZ', 'UTC');

    const forbidNetwork = vi.fn(() => {
        throw new Error('Network access is not allowed in the Telegram release smoke.');
    });
    vi.stubGlobal('fetch', forbidNetwork);
    vi.spyOn(http, 'request').mockImplementation(forbidNetwork);
    vi.spyOn(https, 'request').mockImplementation(forbidNetwork);

    const replies: Reply[] = [];

    try {
        const db = await import('../db');
        db.initDatabase();
        const { appendTimelineEvent } = await import('../core/timeline');
        const { bot, registerTelegramFallbackHandlers } = await import('./telegram');
        // Telegraf creates a fresh API client for each update. Stub the client class's
        // transport method through the adapter instance so every reply is observed.
        const apiClient = Object.getPrototypeOf(bot.telegram) as typeof bot.telegram;
        const callApi = vi.spyOn(apiClient, 'callApi').mockImplementation(async (method, payload) => {
            if (method === 'getMe') return botInfo as never;
            if (method !== 'sendMessage') throw new Error(`Unexpected Bot API method: ${method}`);
            const reply = payload as Reply;
            replies.push(reply);
            return {
                message_id: 100 + replies.length,
                date: 1796299200,
                chat,
                from: botInfo,
                text: reply.text,
            } as never;
        });
        const fallback = vi.fn(async () => undefined);
        registerTelegramFallbackHandlers({ onMessage: fallback });

        let updateId = 0;
        const command = async (text: string): Promise<Reply> => {
            const previousReplies = replies.length;
            await bot.handleUpdate({
                update_id: ++updateId,
                message: {
                    message_id: updateId,
                    date: Math.floor(Date.now() / 1000),
                    from: actor,
                    chat,
                    text,
                    entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }],
                },
            });
            expect(replies, `${text} should send one reply`).toHaveLength(previousReplies + 1);
            const reply = replies[previousReplies];
            expect(String(reply.chat_id)).toBe(String(ownerId));
            return reply;
        };

        const start = await command('/start');
        expect(start.text).toMatch(/Offline PiPi/);
        expect(start.text).toMatch(/(?:Jeeves|Дживс)/i);
        const spaceId = db.buildTelegramSpaceId(String(ownerId));
        expect(db.getSpace(spaceId)?.kind).toBe('direct_chat');

        const setup = await command('/setup');
        expect(setup.text).toContain('Set up this chat');
        expect(setup.reply_markup?.inline_keyboard.flat().map((button) => button.callback_data)).toEqual([
            'setup:apply',
            'setup:status',
        ]);

        appendTimelineEvent({ spaceId, type: 'test.release', summary: 'Offline timeline item for this chat' });
        db.upsertTask({
            id: 'release-smoke:tasks',
            space_id: spaceId,
            title: 'Offline weekly digest',
            prompt: 'Summarize the week.',
            schedule_type: 'cron',
            schedule_value: '0 8 * * 1',
            created_by: String(ownerId),
        });

        const today = await command('/today');
        expect(today.text).toMatch(/^Today \([\d-]+\) timeline/);
        expect(today.text).toContain('Offline timeline item for this chat');
        expect(today.reply_markup?.inline_keyboard.flat().map((button) => button.callback_data)).toEqual([
            'daily:brief',
            'daily:focus',
            'daily:review',
        ]);

        const tasks = await command('/tasks');
        expect(tasks.text).toContain('Active scheduled tasks:');
        expect(tasks.text).toContain('Offline weekly digest');
        expect(tasks.reply_markup?.inline_keyboard.flat().map((button) => button.callback_data)).toEqual([
            expect.stringMatching(/^tasks:view:/),
            'tasks:all',
            'tasks:add',
        ]);

        expect(callApi.mock.calls.map(([method]) => method)).toEqual([
            'getMe',
            'sendMessage',
            'sendMessage',
            'sendMessage',
            'sendMessage',
        ]);
        expect(fallback).not.toHaveBeenCalled();
        expect(forbidNetwork).not.toHaveBeenCalled();
    } finally {
        (await import('../db')).closeDatabase();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
