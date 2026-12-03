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
        const { checkReminders } = await import('../agents/reminders');
        await checkReminders();
        await checkReminders();
        expect(queued('telegram:101').slice(beforeDue.length)).toEqual([expect.stringContaining('Проверить смету')]);
        expect(queued('telegram:202')).toEqual([]);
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
