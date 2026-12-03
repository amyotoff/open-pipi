import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { processWithLLM } from './llm';
import type { OutboxEntry } from '../gateway/outbox';

const model = vi.hoisted(() => vi.fn<typeof processWithLLM>());
vi.mock('./llm', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./llm')>()),
    processWithLLM: model,
}));

let directory: string;

beforeEach(() => {
    vi.resetModules();
    model.mockReset();
    model.mockResolvedValue({ text: '[NO_SEND]' });
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-pipi-initiative-'));
    vi.stubEnv('DATA_DIR', directory);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
});

afterEach(async () => {
    const db = await import('../db');
    db.closeDatabase();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
});

async function loadRuntime() {
    const db = await import('../db');
    db.initDatabase();
    const tasks = await import('./tasks');
    for (const chat of ['work', 'family']) {
        const space = db.ensureTelegramSpace(chat, 'group', chat);
        tasks.ensureDefaultAssistantTasksForSpace(space.id);
    }

    return {
        db,
        tasks,
        outbox() {
            return db.getDb().prepare('SELECT * FROM outbox ORDER BY rowid').all() as OutboxEntry[];
        },
        history(chat = 'work') {
            return db.getTaskRuns(tasks.buildSeededTaskId(`telegram:${chat}`, 'daily_initiative'));
        },
        async wake(iso: string, chat = 'work', schedule?: { rule: string; timeZone: string }) {
            const slot = new Date(iso);
            vi.setSystemTime(slot);
            await tasks.runAssistantTask(
                tasks.buildSeededTaskId(`telegram:${chat}`, 'daily_initiative'),
                slot,
                schedule
            );
        },
        message(id: string, content: string, chat = 'work') {
            db.storeMessage({
                id,
                space_id: `telegram:${chat}`,
                channel_ref: chat,
                sender_id: 'operator',
                content,
                timestamp: new Date().toISOString(),
                is_bot: 0,
            });
        },
    };
}

it('keeps quiet slots cheap and delivers one scoped change with a factual follow-up receipt', async () => {
    const app = await loadRuntime();
    for (let hour = 9; hour <= 20; hour++) {
        await app.wake(`2026-12-03T${String(hour).padStart(2, '0')}:00:00Z`);
    }
    expect(model).not.toHaveBeenCalled();
    expect(app.outbox()).toHaveLength(0);
    expect(app.history()).toHaveLength(12);

    app.message('budget', 'Current estimate €1,300; approved limit €1,000.');
    app.message('private', 'Family-only detail', 'family');
    model.mockResolvedValueOnce({ text: 'The current estimate exceeds the approved limit by €300.' });
    const schedule = { rule: 'Temporary weekday override through Friday', timeZone: 'Europe/Rome' };
    await app.wake('2026-12-04T09:00:00Z', 'work', schedule);
    await app.wake('2026-12-04T09:00:00Z', 'work', schedule);
    await app.wake('2026-12-04T10:00:00Z', 'work', schedule);

    expect(model).toHaveBeenCalledTimes(1);
    const [context] = model.mock.calls[0];
    expect(context.at(-1)?.content).toContain('SCHEDULED HEARTBEAT');
    expect(context.at(-1)?.content).toContain('message:budget');
    expect(JSON.stringify(context)).not.toContain('Family-only detail');
    const [entry] = app.outbox();
    expect(app.outbox()).toHaveLength(1);
    expect(entry.status).toBe('queued');
    expect(entry.idempotency_key).toMatch(/^heartbeat:telegram:work:.*#0$/);
    expect(app.history().some((run) => run.result === 'queued')).toBe(true);
    expect(app.db.getRecentMessagesForSpace('telegram:work', 25)).toHaveLength(1);

    app.message('why', 'Почему ты сейчас написал?');
    app.message('why-family', 'Почему ты сейчас написал?', 'family');
    const { markDeliverySent } = await import('../gateway/outbox');
    markDeliverySent(entry.id);
    const { composeConversationContext } = await import('./context-composer');
    const work = composeConversationContext({ spaceId: 'telegram:work', senderId: 'operator' });
    const family = composeConversationContext({ spaceId: 'telegram:family', senderId: 'operator' });
    expect(work.systemPrompt).toContain('[LAST_SCHEDULED_INITIATIVE]');
    expect(work.systemPrompt).toContain('Recorded review trigger: message:budget');
    expect(work.systemPrompt).toContain('Trigger source: "Current estimate €1,300; approved limit €1,000."');
    expect(work.systemPrompt).toContain('Scheduling rule: "Temporary weekday override through Friday"');
    expect(work.systemPrompt).toContain('(Europe/Rome)');
    expect(work.systemPrompt).toContain('Outbox status: sent');
    expect(family.systemPrompt).not.toContain('[LAST_SCHEDULED_INITIATIVE]');
    expect(family.systemPrompt).not.toContain('€300');
});

it('wakes on a nearing deadline without an inbound message and records a distinct NO_SEND', async () => {
    const app = await loadRuntime();
    app.tasks.createAssistantTaskForSpace(
        'telegram:work',
        'Confirm speakers',
        'Check the plan',
        '0 12 * * *',
        'operator',
        {
            deadline_at: '2026-12-05T10:00:00Z',
        }
    );
    await app.wake('2026-12-03T09:00:00Z'); // A new task gives the first review a reason.
    await app.wake('2026-12-04T08:00:00Z'); // Unchanged.
    model.mockResolvedValueOnce({ text: 'I can draft a fallback agenda for the unconfirmed speaker.' });
    await app.wake('2026-12-04T10:00:00Z'); // Now inside the 24-hour horizon.

    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0].at(-1)?.content).toContain('UPCOMING Confirm speakers');
    expect(app.outbox()).toHaveLength(1);
    expect(app.history().map((entry) => entry.result)).toEqual(['queued', 'skipped:unchanged', 'no_send']);
});

it('skips busy slots and keeps failed or explicitly suppressed reviews out of the outbox', async () => {
    const app = await loadRuntime();
    const { beginForegroundTurn } = await import('./space-turns');
    app.message('busy', 'First work item.');
    const finish = beginForegroundTurn('telegram:work');
    await app.wake('2026-12-03T09:00:00Z');
    finish();
    expect(model).not.toHaveBeenCalled();
    model.mockResolvedValueOnce({ text: 'Provider fallback phrase', failure: 'upstream unavailable' });
    await app.wake('2026-12-03T10:00:00Z');
    app.message('suppressed', 'Second work item.');
    model.mockResolvedValueOnce({ text: 'Let me know if you need anything!' });
    await app.wake('2026-12-03T11:00:00Z');
    expect(app.outbox()).toHaveLength(0);
    expect(app.history().map(({ status, result }) => [status, result])).toEqual([
        ['success', 'suppressed:unsolicited_tail_or_topic'],
        ['failed', 'failed:upstream unavailable'],
        ['success', 'skipped:busy'],
    ]);
});

it('stops the real model loop after an active tool when a foreground turn begins', async () => {
    const { beginForegroundTurn } = await import('./space-turns');
    let finishForeground: (() => void) | undefined;
    const toolCalls = [
        { id: 'todo', name: 'todos_add', args: { task: 'Confirm the estimate' } },
        { id: 'search', name: 'web', args: { operation: 'search', query: 'second tool must not run' } },
    ];
    const generateLLM = vi.fn(async () => ({
        text: '',
        toolCalls,
        message: { role: 'assistant', content: '', toolCalls },
        usage: { inputTokens: 10, outputTokens: 5 },
        sources: [],
    }));
    const sendContextTyping = vi.fn(async () => undefined);
    const started: string[] = [];
    vi.doMock('./llm-gateway', () => ({ generateLLM }));
    vi.doMock('../channels/runtime', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../channels/runtime')>()),
        sendContextTyping,
    }));
    vi.doMock('./tool-executor', async (importOriginal) => {
        const executor = await importOriginal<typeof import('./tool-executor')>();
        return {
            ...executor,
            async executeToolCall(args: Parameters<typeof executor.executeToolCall>[0]) {
                started.push(args.toolName);
                if (args.toolName === 'web') throw new Error('Second tool should not be called.');
                const result = await executor.executeToolCall(args);
                finishForeground = beginForegroundTurn('telegram:work');
                return result;
            },
        };
    });
    try {
        const app = await loadRuntime();
        const llm = await vi.importActual<typeof import('./llm')>('./llm');
        model.mockImplementation(llm.processWithLLM);
        app.message('pending', 'We still need the estimate.');
        await app.wake('2026-12-03T09:00:00Z');

        expect(started).toEqual(['todos_add']);
        expect(app.db.getDb().prepare('SELECT task FROM todos').all()).toEqual([{ task: 'Confirm the estimate' }]);
        expect(generateLLM).toHaveBeenCalledTimes(1);
        expect(sendContextTyping).not.toHaveBeenCalled();
        expect(app.outbox()).toHaveLength(0);
        expect(app.history().map(({ status, result }) => [status, result])).toEqual([
            ['success', 'suppressed:foreground-turn'],
        ]);
    } finally {
        finishForeground?.();
        vi.doUnmock('./llm-gateway');
        vi.doUnmock('../channels/runtime');
        vi.doUnmock('./tool-executor');
    }
});

it('retries an unreviewed signal after a provider failure with no further inbound messages', async () => {
    const app = await loadRuntime();
    app.message('pending', 'An issue worth reviewing.');
    model.mockResolvedValueOnce({ text: 'Provider fallback phrase', failure: 'upstream unavailable' });
    await app.wake('2026-12-03T09:00:00Z');
    expect(app.outbox()).toHaveLength(0);

    model.mockResolvedValueOnce({ text: 'I verified the issue and documented a workaround.' });
    await app.wake('2026-12-03T10:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0].at(-1)?.content).toContain('message:pending');
    expect(app.outbox()).toHaveLength(1);
});

it('deduplicates the two UTC instants of the same local fall-back slot', async () => {
    const app = await loadRuntime();
    const schedule = { rule: 'Base cadence at 02:30', timeZone: 'Europe/Rome' };
    vi.setSystemTime(new Date('2026-10-25T00:00:00Z'));
    app.message('before', 'One material update.');
    model.mockResolvedValueOnce({ text: 'I reviewed the material update.' });
    await app.wake('2026-10-25T00:30:00Z', 'work', schedule);
    app.message('between', 'Another update after the first 02:30.');
    await app.wake('2026-10-25T01:30:00Z', 'work', schedule);
    expect(model).toHaveBeenCalledTimes(1);
    expect(app.outbox()).toHaveLength(1);
    expect(app.outbox()[0].idempotency_key).toContain('Europe/Rome:2026-10-25 02:30');
});

it('recovers a heartbeat receipt and reminder after interruption without adding duplicate deliveries', async () => {
    const app = await loadRuntime();
    app.message('outcome', 'Prepare a fallback.');
    model.mockResolvedValueOnce({ text: 'The fallback is ready.' });
    await app.wake('2026-12-03T09:00:00Z');
    const [initiative] = app.outbox();
    app.db
        .getDb()
        .prepare(
            `
        UPDATE timeline_events SET details_json = json_set(details_json, '$.outcome', 'reviewing')
        WHERE id = ?
    `
        )
        .run(initiative.correlation_id);
    app.db.closeDatabase();
    vi.resetModules();
    const restarted = await loadRuntime();
    await restarted.wake('2026-12-03T09:00:00Z');
    expect(model).toHaveBeenCalledTimes(1);
    expect(restarted.outbox()).toHaveLength(1);
    expect(restarted.history().some((run) => run.result === 'queued:recovered')).toBe(true);

    const remindAt = '2026-12-03T15:00:00.000Z';
    restarted.db
        .getDb()
        .prepare(
            `
        INSERT INTO reminders (space_id, chat_jid, content, remind_at, status, created_at)
        VALUES ('telegram:work', 'work', 'Send the budget', ?, 'processing', ?)
    `
        )
        .run(remindAt, new Date().toISOString());
    vi.setSystemTime(new Date(remindAt));
    const { sendSpaceMessage } = await import('../channels/runtime');
    const occurrence = `reminder:1:${remindAt}`;
    await sendSpaceMessage('telegram:work', 'Reminder: Send the budget', {
        idempotencyKey: occurrence,
        correlationId: occurrence,
    });
    const { checkReminders } = await import('../agents/reminders');
    await checkReminders();
    await restarted.wake(remindAt);
    expect(model).toHaveBeenCalledTimes(1);
    expect(restarted.outbox()).toHaveLength(2);
    expect(restarted.outbox().filter((entry) => entry.correlation_id === occurrence)).toHaveLength(1);
    expect(restarted.db.getDb().prepare('SELECT status FROM reminders').get()).toEqual({ status: 'done' });
});

it('coalesces overlapping callbacks and drops its output when a human turn takes priority', async () => {
    const app = await loadRuntime();
    const { beginForegroundTurn } = await import('./space-turns');
    app.message('pending', 'An open question for this space.');
    let reply: (value: { text: string }) => void = () => undefined;
    model.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                reply = resolve;
            })
    );

    const running = app.wake('2026-12-03T09:00:00Z');
    await app.wake('2026-12-03T09:00:00Z');
    await app.wake('2026-12-03T10:00:00Z');
    const finish = beginForegroundTurn('telegram:work');
    reply({ text: 'I can help with that open question.' });
    await running;
    finish();

    expect(model).toHaveBeenCalledTimes(1);
    expect(app.outbox()).toHaveLength(0);
    expect(app.history().map((entry) => entry.result)).toEqual(['skipped:busy', 'suppressed:foreground-turn']);
    await app.wake('2026-12-03T11:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
});
