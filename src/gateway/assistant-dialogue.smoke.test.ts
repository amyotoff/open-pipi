import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LLMRequest, LLMResponse, LLMToolCall } from '../core/llm-types';

// Replay model decisions, while routing real Telegram updates through the gateway,
// tool registry, executor, SQLite and outbox. No worker contacts Telegram.
const model = vi.hoisted(() => vi.fn<(request: LLMRequest) => Promise<LLMResponse>>());
vi.mock('../core/llm-gateway', () => ({ generateLLM: model }));
vi.mock('../core/local-triage', async (load) => ({
    ...(await load<typeof import('../core/local-triage')>()),
    classifyMessageRoute: async () => ({ route: 'complex', source: 'replay' }),
}));
vi.mock('../channels/telegram', () => ({ sendTypingAction: async () => {} }));

let directory: string;
let sequence: number;
let db: typeof import('../db');
const friday = '2026-12-04';

function response(text: string, toolCalls: LLMToolCall[] = []): LLMResponse {
    return {
        text,
        toolCalls,
        message: { role: 'assistant', content: text, toolCalls },
        sources: [],
        usage: { inputTokens: 0, outputTokens: 0 },
    };
}

function decision(name: string, args: Record<string, unknown>, reply: string) {
    model.mockImplementationOnce(async (request) => {
        expect(request.tools?.map((tool) => tool.name)).toContain(name);
        return response('', [{ id: 'replay-call', name, args }]);
    });
    model.mockImplementationOnce(async (request) => {
        expect(request.messages.at(-1)?.role).toBe('tool');
        return response(reply);
    });
}

async function say(owner: number, text: string) {
    // Ensure a stable order for independent turns on the synthetic clock.
    vi.setSystemTime(Date.now() + 1000);
    const { normalizeTelegramMessage } = await import('../transports/telegram/normalizer');
    const { handleIncoming } = await import('./message-gateway');
    const update = normalizeTelegramMessage({
        chat: { id: owner, type: 'private' },
        from: { id: owner, first_name: 'Test' },
        message: { message_id: ++sequence, date: Math.floor(Date.now() / 1000), text },
    });
    await handleIncoming(update!);
}

function queued(space: string): string[] {
    const rows = db
        .getDb()
        .prepare('SELECT payload_json FROM outbox WHERE space_id = ? ORDER BY rowid')
        .all(space) as Array<{ payload_json: string }>;
    return rows.map(({ payload_json }) => JSON.parse(payload_json).content.text);
}

beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'open-pipi-dialogue-'));
    vi.stubEnv('DATA_DIR', directory);
    vi.stubEnv('OWNER_TG_IDS', '101,202');
    vi.stubEnv('TZ', 'UTC');
    vi.stubEnv('BOOTSTRAP_GROUNDING', 'jeeves_starter');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(friday + 'T13:00:00Z'));
    vi.resetModules();
    model.mockReset();
    sequence = 0;
    db = await import('../db');
    db.initDatabase();
});

afterEach(() => {
    db.closeDatabase();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
});

describe('Telegram assistant dialogue replay', () => {
    it.each([1, 2, 12])('replays a quiet day with %i scheduled reviews', async (slots) => {
        const tasks = await import('../core/tasks');
        db.ensureTelegramSpace('101', 'private', 'Test');
        tasks.ensureDefaultAssistantTasks('101');
        const taskId = tasks.buildSeededTaskId('telegram:101', 'daily_initiative');
        model.mockResolvedValue(response('[NO_SEND]'));
        for (let i = 0; i < slots; i++) {
            const slot = new Date(friday + 'T09:00:00Z');
            slot.setUTCHours(9 + i);
            vi.setSystemTime(slot);
            await tasks.runAssistantTask(taskId, slot);
        }
        const results = db.getTaskRuns(taskId);
        const requests = model.mock.calls.length;
        const notifications = queued('telegram:101').length;
        console.info(
            '[quiet-day]',
            JSON.stringify({ slots, requests, notifications, outcomes: results.map((row) => row.result) })
        );
        expect(results).toHaveLength(slots);
        expect(notifications).toBe(0);
        expect(requests).toBe(0);
    });

    it('delivers the explicit estimate reminder in its own chat while an initiative review stays quiet', async () => {
        const at = friday + 'T14:00:00Z';
        decision('automations', { operation: 'set_reminder', content: 'Проверить смету', remind_at: at }, 'Записал.');
        await say(101, 'Напомни сегодня в 14:00 UTC проверить смету.');
        expect(db.getDb().prepare('SELECT space_id, content, status FROM reminders').all()).toEqual([
            { space_id: 'telegram:101', content: 'Проверить смету', status: 'pending' },
        ]);
        const beforeDue = queued('telegram:101');
        expect(beforeDue).toHaveLength(1);

        const { ensureDefaultAssistantTasks, runAssistantTask } = await import('../core/tasks');
        ensureDefaultAssistantTasks('101');
        model.mockResolvedValueOnce(response('[NO_SEND]'));
        vi.setSystemTime(new Date(at));
        await runAssistantTask('task:telegram:101:daily_initiative');
        expect(queued('telegram:101')).toEqual(beforeDue);
        expect(db.getTaskRuns('task:telegram:101:daily_initiative')[0].result).toBe('no_send');
        const { checkReminders } = await import('../agents/reminders');
        await checkReminders();
        await checkReminders();
        expect(queued('telegram:101').slice(beforeDue.length)).toEqual([expect.stringContaining('Проверить смету')]);
        expect(queued('telegram:202')).toEqual([]);
    });

    it('uses a temporary rhythm set in chat, explains the timer, and restores the base after restart', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(new Date(friday + 'T08:59:00Z'));
        // Chat setup and the timer use the same virtual clock. The other chat
        // gets a separate schedule and never receives this review.
        const work = 'telegram:101';
        const family = 'telegram:202';
        decision('ritual_configure', { ritual_key: 'initiative', base_times_local: ['11:00'] }, 'Загляну в 11.');
        await say(202, 'Заглядывай в 11 утра по будням.');
        decision(
            'ritual_configure',
            { ritual_key: 'initiative', base_times_local: ['09:00', '17:00'] },
            'Загляну в 9 и в 17.'
        );
        await say(101, 'Заглядывай в девять утра и пять вечера.');
        expect(model.mock.calls.at(-1)![0].messages.at(-1)!.content).toMatch(/09:00.*17:00/);
        decision(
            'ritual_configure',
            {
                ritual_key: 'initiative',
                override: { until_date: friday, hourly_start_local: '09:00', hourly_end_local: '20:00' },
            },
            'До конца пятницы буду проверять каждый час, с 9 до 20.'
        );
        await say(101, 'До пятницы включительно проверяй каждый час с 9 до 20.');
        const readback = model.mock.calls.at(-1)![0].messages.at(-1)!.content;
        expect(readback).toContain(friday);
        expect(readback).toMatch(/09:00.*10:00.*20:00/);
        const familyBefore = queued(family);
        db.storeMessage({
            id: 'estimate',
            space_id: work,
            chat_jid: '101',
            sender_id: '101',
            content: 'Смета 1300 EUR, согласованный лимит 1000 EUR.',
            timestamp: new Date().toISOString(),
            is_bot: 0,
        });
        const beforeWake = model.mock.calls.length;
        model.mockResolvedValueOnce(response('Смета выше согласованного лимита на 300 EUR.'));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(model).toHaveBeenCalledTimes(beforeWake + 1);
        expect(queued(work).at(-1)).toContain('300 EUR');
        expect(queued(family)).toEqual(familyBefore);
        model.mockResolvedValueOnce(response('Сработало временное почасовое расписание. В смете появился перерасход.'));
        await say(101, 'Почему ты сейчас написал?');
        const evidence = model.mock.calls.at(-1)![0].messages.find((message) => message.role === 'system')!.content;
        expect(evidence).toContain('message:estimate');
        expect(evidence).toContain('300 EUR');
        expect(evidence).toContain(friday);
        expect(evidence).toMatch(/temporary|override/i);

        vi.clearAllTimers();
        db.closeDatabase();
        vi.resetModules();
        vi.setSystemTime(new Date('2026-12-07T08:00:00Z'));
        db = await import('../db');
        db.initDatabase();
        const tasks = await import('../core/tasks');
        tasks.registerScheduledTasks();
        for (const [chat, expected] of [
            [101, /09:00.*17:00/],
            [202, /11:00/],
        ] as const) {
            decision('ritual_list', {}, 'Проверил обычное расписание.');
            await say(chat, 'Когда в следующий раз заглянешь?');
            const rules = model.mock.calls.at(-1)![0].messages.at(-1)!.content;
            expect(rules).toMatch(expected);
            expect(rules).not.toContain('Temporary rhythm:');
        }
        vi.clearAllTimers();
    });

    it('reads the conversation around a search hit only in the current chat', async () => {
        for (const id of ['1', '2', '3', '4', '5', '6', '7', 'foreign']) {
            db.storeMessage({
                id,
                chat_jid: id === 'foreign' ? '202' : '101',
                timestamp: friday + 'T08:00:00Z',
                content: id === '4' ? 'estimate-limit agreed' : `note-${id}`,
                is_bot: 0,
            });
        }
        // Messages stored before spaces were introduced only have chat_jid.
        db.getDb().prepare("UPDATE messages SET space_id = NULL WHERE id = '4'").run();
        decision('personal_context', { operation: 'history', query: 'estimate-limit' }, 'Нашёл решение.');
        await say(101, 'Когда мы согласовали лимит?');
        expect(model.mock.calls.at(-1)![0].messages.at(-1)!.content).toContain('[id=4]');

        decision('personal_context', { operation: 'history', message_id: '4' }, 'Вижу контекст.');
        await say(101, 'А что было до и после?');
        const context = String(model.mock.calls.at(-1)![0].messages.at(-1)!.content);
        expect(Array.from(context.matchAll(/\[id=(.*?)\]/g), (match) => match[1])).toEqual(['2', '3', '4', '5', '6']);

        for (const [chat, id] of [
            [101, 'foreign'],
            [202, '4'],
        ] as const) {
            decision(
                'personal_context',
                { operation: 'history', message_id: id, scope: 'all_spaces' },
                'В этом чате такого сообщения нет.'
            );
            await say(chat, 'Покажи соседние реплики.');
            expect(model.mock.calls.at(-1)![0].messages.at(-1)!.content).toContain(
                'No matching message in the current space'
            );
        }
    });

    it('keeps opposite standing rules separate and lets an owner inspect and retract one after restart', async () => {
        const short = 'Отвечай одним предложением.';
        const long = 'Давай подробный разбор.';
        for (const [owner, rule] of [
            [101, short],
            [202, long],
        ] as const) {
            decision('grounding_add_override', { kind: 'rule', subject: 'reply style', content: rule }, 'Запомнил.');
            await say(owner, rule);
        }
        db.closeDatabase();
        vi.resetModules();
        db = await import('../db');
        db.initDatabase();
        const office = db.listGroundingOverrides('telegram:101');
        const family = db.listGroundingOverrides('telegram:202');
        expect(office.map((item) => item.content)).toEqual([short]);
        expect(family.map((item) => item.content)).toEqual([long]);

        for (const [owner, applies, foreign] of [
            [101, short, long],
            [202, long, short],
        ] as const) {
            model.mockResolvedValueOnce(response('Прогноз готов.'));
            await say(owner, 'Расскажи, как идёт работа.');
            const prompt = model.mock.calls.at(-1)![0].messages.find((message) => message.role === 'system')!.content;
            expect(prompt).toContain(applies);
            expect(prompt).not.toContain(foreign);
        }

        decision('grounding_list_overrides', {}, short);
        await say(101, 'Что я просил делать иначе?');
        const readback = model.mock.calls.at(-1)![0].messages.at(-1)!.content;
        expect(readback).toContain(short);
        expect(readback).not.toContain(long);
        decision('grounding_disable_override', { override_id: office[0].id }, 'Снял правило.');
        await say(101, 'Отмени правило про длину ответа.');
        expect(db.listGroundingOverrides('telegram:101')).toEqual([]);
        expect(db.listGroundingOverrides('telegram:202').map((item) => item.content)).toEqual([long]);
    });
});
