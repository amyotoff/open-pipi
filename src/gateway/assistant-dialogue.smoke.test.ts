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

function heartbeatAct(signalRef: string, reason: string, text: string) {
    model.mockImplementationOnce(async (request) => {
        const [tool] = request.tools ?? [];
        expect(request.tools?.map(({ name }) => name)).toEqual(['propose_heartbeat_step']);
        expect(tool?.parameters?.properties?.signalRef?.enum).toContain(signalRef);
        return response('', [
            {
                id: 'heartbeat-choice',
                name: 'propose_heartbeat_step',
                args: { type: 'ACT', signalRef, reason, text },
            },
        ]);
    });
}

function nativeHeartbeatChoice(modelId: string, criterionPrefix: string) {
    vi.stubEnv('LLM_HEARTBEAT_MODEL', modelId);
    vi.stubEnv('LLM_HEARTBEAT_PROTOCOL', 'decisions');
    const fetchDecision = vi.fn(async (url: string, init: RequestInit) => {
        const request = new Request(url, init);
        const body = await request.json();
        expect(request.url).toBe('https://openrouter.ai/api/alpha/decisions');
        expect(body.model).toBe(modelId);
        const { type, criteria } = body.questions.next_step as { type: string; criteria: Record<string, string> };
        expect(type).toBe('choice');
        expect(Object.values(criteria).some((entry) => entry.startsWith('ACT for signal [reminder:'))).toBe(false);
        const choice = Object.keys(criteria).find((key) => criteria[key].startsWith(criterionPrefix));
        expect(choice).toBeDefined();
        return Response.json({
            model: modelId,
            answers: { next_step: { type: 'choice', choice } },
            usage: { input_tokens: 300, output_tokens: 0, cost: 0.0000126 },
        });
    });
    vi.stubGlobal('fetch', fetchDecision);
    return fetchDecision;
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
    vi.stubEnv('LLM_HEARTBEAT_PROVIDER', 'openrouter');
    vi.stubEnv('LLM_HEARTBEAT_MODEL', 'google/gemini-2.5-flash');
    vi.stubEnv('LLM_HEARTBEAT_PROTOCOL', 'chat');
    vi.stubEnv('OPENROUTER_API_KEY', 'fixture-key');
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
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
});

describe('Telegram assistant dialogue replay', () => {
    it.each([true, false])('limits immediate device control before delegation (deferred: %s)', async (deferred) => {
        const network = vi.fn();
        vi.stubGlobal('fetch', network);
        const text = deferred ? 'Turn off the desk light in five minutes' : 'Turn off the desk light now';
        model.mockResolvedValueOnce(
            response('', [
                {
                    id: 'delegate',
                    name: 'family_delegate',
                    args: { member_id: 'home_operator', goal: 'Check the desk light' },
                },
            ])
        );
        model.mockResolvedValueOnce(
            response(
                JSON.stringify({
                    status: 'completed',
                    summary: 'Checked options',
                    facts: {},
                    blockers: [],
                    next_step: 'Wait',
                    confidence: 1,
                })
            )
        );
        model.mockResolvedValueOnce(response('Checked options.'));
        await say(101, text);
        const tools = model.mock.calls[1][0].tools?.map(({ name }) => name);
        expect(tools).toContain('home_assistant_get_state');
        expect(tools?.includes('home_assistant_control')).toBe(!deferred);
        expect(network).not.toHaveBeenCalled();
    });

    it.each([1, 2, 12])('replays a quiet day with %i scheduled reviews', async (slots) => {
        const tasks = await import('../core/tasks');
        db.ensureTelegramSpace('101', 'private', 'Test');
        tasks.ensureDefaultAssistantTasks('101');
        const taskId = tasks.buildSeededTaskId('telegram:101', 'daily_initiative');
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

    it('delivers the explicit estimate reminder in its own chat while a native Decisions review stays quiet', async () => {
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
        const fetchDecision = nativeHeartbeatChoice('liquid/d1.3-ultra', 'FINISH for signal [reminder:');
        const chatRequests = model.mock.calls.length;
        const slot = new Date(Date.parse(at) - 60_000);
        vi.setSystemTime(slot);
        await runAssistantTask('task:telegram:101:daily_initiative', slot);
        expect(fetchDecision).toHaveBeenCalledTimes(1);
        expect(model).toHaveBeenCalledTimes(chatRequests);
        expect(queued('telegram:101')).toEqual(beforeDue);
        expect(db.getTaskRuns('task:telegram:101:daily_initiative')[0].result).toBe('finished');
        const { checkReminders } = await import('../agents/reminders');
        vi.setSystemTime(new Date(at));
        await checkReminders();
        await checkReminders();
        expect(queued('telegram:101').slice(beforeDue.length)).toEqual([expect.stringContaining('Проверить смету')]);
        expect(queued('telegram:202')).toEqual([]);
    });

    it('writes and queues one message from the signal selected by native Bison Decisions', async () => {
        const { ensureDefaultAssistantTasks, runAssistantTask } = await import('../core/tasks');
        const work = db.ensureTelegramSpace('101', 'private', 'Test');
        ensureDefaultAssistantTasks('101');
        const slot = new Date(friday + 'T13:00:00Z');
        for (const [id, content] of [
            ['estimate-source', 'The estimate is 1,300 EUR against a 1,000 EUR budget.'],
            ['unrelated-message', 'The travel pickup is at 6 pm.'],
        ]) {
            db.storeMessage({
                id,
                space_id: work.id,
                channel_ref: work.external_ref,
                sender_id: '101',
                content,
                timestamp: new Date(slot.getTime() - 1000).toISOString(),
                is_bot: 0,
            });
        }
        const fetchDecision = nativeHeartbeatChoice('baseten/bison-1', 'ACT for signal [message:estimate-source]');
        const update = 'The estimate is 300 EUR over the agreed budget.';
        model.mockImplementationOnce(async (request) => {
            expect(request.tools ?? []).toHaveLength(0);
            const prompt = request.messages.map(({ content }) => content).join('\n');
            expect(prompt).toContain('1,300 EUR against a 1,000 EUR budget');
            expect(prompt).not.toContain('The travel pickup');
            return response(update);
        });

        const taskId = 'task:telegram:101:daily_initiative';
        await runAssistantTask(taskId, slot);
        await runAssistantTask(taskId, slot);
        expect(fetchDecision).toHaveBeenCalledTimes(1);
        expect(model).toHaveBeenCalledTimes(1);
        expect(queued(work.id)).toEqual([update]);
        const recorded = db
            .getDb()
            .prepare('SELECT model, input_tokens, output_tokens, cost_usd FROM token_usage')
            .all();
        expect(recorded).toContainEqual({
            model: 'baseten/bison-1',
            input_tokens: 300,
            output_tokens: 0,
            cost_usd: 0.0000126,
        });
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
        heartbeatAct(
            'message:estimate',
            'В сообщении появилась новая сумма сметы выше лимита.',
            'Смета выше согласованного лимита на 300 EUR.'
        );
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
