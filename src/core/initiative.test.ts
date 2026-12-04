import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { chooseHeartbeatStep, HeartbeatStep } from './heartbeat-step';
import type { ReviewDetails } from './initiative-receipt';
import type { generateOneShotText } from './llm';
import type { OutboxEntry } from '../gateway/outbox';

const model = vi.hoisted(() => vi.fn<typeof chooseHeartbeatStep>());
const writer = vi.hoisted(() => vi.fn<typeof generateOneShotText>());
vi.mock('./heartbeat-step', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./heartbeat-step')>()),
    chooseHeartbeatStep: model,
}));
vi.mock('./llm', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./llm')>()),
    generateOneShotText: writer,
}));

let directory: string;

function stepFor(signalRef: string, type: 'ACT', text: string): HeartbeatStep;
function stepFor(signalRef: string, type: 'FINISH' | 'INVESTIGATE'): HeartbeatStep;
function stepFor(signalRef: string, type: 'ACT' | 'FINISH' | 'INVESTIGATE', text?: string): HeartbeatStep {
    const context = { signalRef, reason: 'Evaluate the scoped signal.' };
    return type === 'ACT' ? { ...context, type, text } : { ...context, type };
}

beforeEach(() => {
    vi.resetModules();
    model.mockReset();
    writer.mockReset();
    model.mockImplementation(async ({ candidates }) => stepFor(candidates[0].ref, 'FINISH'));
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-pipi-initiative-'));
    vi.stubEnv('DATA_DIR', directory);
    vi.stubEnv('LLM_HEARTBEAT_PROVIDER', 'openrouter');
    vi.stubEnv('LLM_HEARTBEAT_MODEL', 'heartbeat/test');
    vi.stubEnv('LLM_HEARTBEAT_PROTOCOL', 'chat');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-placeholder');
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
        receipt(chat = 'work'): ReviewDetails {
            const row = db
                .getDb()
                .prepare(
                    `SELECT details_json FROM timeline_events WHERE space_id = ? AND type = 'heartbeat.review'
                    ORDER BY happened_at DESC LIMIT 1`
                )
                .get(`telegram:${chat}`) as { details_json: string };
            return JSON.parse(row.details_json) as ReviewDetails;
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

it('picks the heartbeat language from recent human speech in this chat and follows a language switch', async () => {
    const app = await loadRuntime();
    const { heartbeatAim } = await import('./heartbeat-review');
    const task = app.db.getTask(app.tasks.buildSeededTaskId('telegram:work', 'daily_initiative'))!;
    app.db.updateSpacePolicy(task.space_id, { default_language: 'en' });
    app.message('sibling', '¿Cómo va la entrega del proyecto?', 'family');
    app.message('command', '/help@pipi');
    expect(heartbeatAim(task)).toContain('conversation language: en.');

    app.message('owner', 'По запуску получили окончательную смету подрядчика. Что с бюджетом?');
    for (const [sender, isBot] of [
        ['assistant', 1],
        ['system_cron', 0],
    ] as const) {
        app.db.storeMessage({
            id: sender,
            space_id: task.space_id,
            channel_ref: 'work',
            sender_id: sender,
            is_bot: isBot,
            timestamp: new Date().toISOString(),
            content: 'The latest automated update is now available.',
        });
    }
    app.message('short', '👍 OK');
    expect(heartbeatAim(task)).toContain('conversation language: ru.');

    app.message(
        'switch',
        '[Replying to Alex: "По запуску получили окончательную смету подрядчика. Что с бюджетом?"]\nVenerdì dobbiamo approvare il preventivo del fornitore.'
    );
    expect(heartbeatAim(task)).toContain('conversation language: it.');
});

it('remembers recent outbound updates in this space and drops a repeat from another signal', async () => {
    const app = await loadRuntime();
    const update = 'The evening train is cancelled. The earlier departure still serves the workshop.';
    const changed = 'A replacement bus will now leave at 18:15.';
    const wake = async (id: string, hour: number, text: string, chat = 'work') => {
        app.message(id, text, chat);
        model.mockResolvedValueOnce(stepFor(`message:${id}`, 'ACT', text));
        await app.wake(`2026-12-03T${hour}:00:00Z`, chat);
    };
    await wake('first', 10, update);
    await wake('repost', 11, update);
    expect(model.mock.calls.at(-1)?.[0].previous?.updates).toEqual([update]);
    expect(app.receipt().outcome).toBe('suppressed:repeated-update');
    await wake('bus', 12, changed);
    expect(app.outbox()).toHaveLength(2);
    await wake('another-space', 13, update, 'family');
    expect(model.mock.calls.at(-1)?.[0].previous?.updates).toEqual([]);
    expect(app.receipt('family').outcome).toBe('queued');
});

it('leaves a promised return to its own handler, even when the general review wakes first', async () => {
    const app = await loadRuntime();
    const { createFollowup } = await import('./followups');
    app.db.ensureSpaceMembership('telegram:work', '9001', 'owner');
    createFollowup('telegram:work', '9001', {
        title: 'Workshop options',
        prompt: 'Compare the two options when the room is ready.',
        message_contains: 'room is ready',
    });
    app.message('workshop', 'The room is ready. The north room is available.');
    await app.wake('2026-12-03T09:00:00Z');
    expect(model).not.toHaveBeenCalled();
    expect(app.outbox()).toHaveLength(0);
    app.message('other-change', 'A separate delivery now needs a decision.');
    await app.wake('2026-12-03T10:00:00Z');
    expect(model.mock.calls[0][0].candidates.map(({ ref }) => ref)).toEqual(['message:other-change']);
});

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
    model.mockResolvedValueOnce(
        stepFor('message:budget', 'ACT', 'The current estimate exceeds the approved limit by €300.')
    );
    const schedule = { rule: 'Temporary weekday override through Friday', timeZone: 'Europe/Rome' };
    await app.wake('2026-12-04T09:00:00Z', 'work', schedule);
    await app.wake('2026-12-04T09:00:00Z', 'work', schedule);
    await app.wake('2026-12-04T10:00:00Z', 'work', schedule);

    expect(model).toHaveBeenCalledTimes(1);
    const [decision] = model.mock.calls[0];
    expect(decision).toMatchObject({
        model: 'heartbeat/test',
        provider: 'openrouter',
        slot: new Date('2026-12-04T09:00:00Z'),
        candidates: [expect.objectContaining({ ref: 'message:budget' })],
    });
    expect(JSON.stringify(decision)).not.toContain('Family-only detail');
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

it('wakes on a nearing deadline without an inbound message and records a distinct FINISH', async () => {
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
    model.mockImplementationOnce(async ({ candidates }) =>
        stepFor(candidates[0].ref, 'ACT', 'I can draft a fallback agenda for the unconfirmed speaker.')
    );
    await app.wake('2026-12-04T10:00:00Z'); // Now inside the 24-hour horizon.

    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0].candidates).toContainEqual(
        expect.objectContaining({ description: expect.stringContaining('UPCOMING Confirm speakers') })
    );
    expect(app.outbox()).toHaveLength(1);
    expect(app.history().map((entry) => entry.result)).toEqual(['queued', 'skipped:unchanged', 'finished']);
    expect(app.db.listTasks('telegram:work', 'active').some(({ title }) => title === 'Confirm speakers')).toBe(true);
});

it('skips busy slots and keeps failed or explicitly suppressed reviews out of the outbox', async () => {
    const app = await loadRuntime();
    const { beginForegroundTurn } = await import('./space-turns');
    app.message('busy', 'First work item.');
    const finish = beginForegroundTurn('telegram:work');
    await app.wake('2026-12-03T09:00:00Z');
    finish();
    expect(model).not.toHaveBeenCalled();
    model.mockRejectedValueOnce(new Error('upstream unavailable'));
    await app.wake('2026-12-03T10:00:00Z');
    app.message('suppressed', 'Second work item.');
    model.mockResolvedValueOnce(stepFor('message:suppressed', 'ACT', 'Let me know if you need anything!'));
    await app.wake('2026-12-03T11:00:00Z');
    expect(app.outbox()).toHaveLength(0);
    expect(app.history().map(({ status, result }) => [status, result])).toEqual([
        ['success', 'suppressed:unsolicited_tail_or_topic'],
        ['failed', 'failed:review'],
        ['success', 'skipped:busy'],
    ]);
});

it('rereads only the selected evidence and carries the bounded observation to the next decision', async () => {
    const app = await loadRuntime();
    app.message('pending', 'An open question for this space.');
    app.message('private', 'Family-only detail', 'family');
    model.mockImplementationOnce(async ({ candidates }) => {
        expect(candidates[0]).toEqual({
            ref: 'message:pending',
            description: 'An open question for this space.',
        });
        app.db
            .getDb()
            .prepare('UPDATE messages SET content = ? WHERE id = ? AND space_id = ?')
            .run('Fresh observation. ' + 'x'.repeat(300), 'pending', 'telegram:work');
        return stepFor('message:pending', 'INVESTIGATE');
    });

    await app.wake('2026-12-03T09:00:00Z');

    expect(model).toHaveBeenCalledTimes(1);
    expect(app.outbox()).toHaveLength(0);
    expect(app.receipt()).toMatchObject({
        outcome: 'investigated',
        step: 'INVESTIGATE',
        reasonRef: 'message:pending',
    });
    const observed = app.receipt().evidence;
    expect(observed).toEqual({ ref: 'message:pending', description: expect.stringContaining('Fresh observation.') });
    expect(observed?.description).not.toContain('x'.repeat(251));
    app.db
        .getDb()
        .prepare('UPDATE messages SET content = ? WHERE id = ? AND space_id = ?')
        .run('Edited after investigation.', 'pending', 'telegram:work');

    await app.wake('2026-12-03T10:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0].previous?.investigation).toEqual(observed);
    expect(JSON.stringify(model.mock.calls[1][0])).not.toContain('Family-only detail');
    expect(app.outbox()).toHaveLength(0);

    await app.wake('2026-12-03T11:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
    expect(app.history().map((entry) => entry.result)).toEqual(['skipped:unchanged', 'finished', 'investigated']);
});

it('retains every observed message in a burst larger than a single slot can collect', async () => {
    const app = await loadRuntime();
    const numbers = Array.from({ length: 10 }, (_, index) => index + 1);
    for (const number of numbers) app.message(`burst-${number}`, `Update ${number} for this space.`);
    const reviewed: string[] = [];

    for (let hour = 9; hour < 19; hour++) {
        await app.wake(`2026-12-03T${String(hour).padStart(2, '0')}:00:00Z`);
        const receipt = app.receipt();
        expect(receipt.outcome).toBe('finished');
        reviewed.push(receipt.reasonRef ?? '');
    }

    expect(reviewed.sort()).toEqual(numbers.map((number) => `message:burst-${number}`).sort());
    await app.wake('2026-12-03T19:00:00Z');
    expect(model).toHaveBeenCalledTimes(numbers.length);
    expect(app.receipt().outcome).toBe('skipped:unchanged');
    expect(app.outbox()).toHaveLength(0);
});

it('keeps recent chat changes visible and expires ordinary backlog on the next day', async () => {
    const app = await loadRuntime();
    for (let hour = 9; hour < 16; hour++) {
        for (let index = 0; index < 8; index++) {
            app.message(`batch-${hour}-${index}`, `Observation ${hour}-${index}`);
        }
        await app.wake(`2026-12-03T${String(hour).padStart(2, '0')}:00:00Z`);
        const { candidates } = model.mock.lastCall![0];
        expect(candidates.length).toBeLessThanOrEqual(12);
        expect(candidates.some(({ ref }) => ref.startsWith(`message:batch-${hour}-`))).toBe(true);
        expect(app.receipt().state?.pending?.length).toBeLessThanOrEqual(32);
    }
    await app.wake('2026-12-04T17:00:00Z');
    expect(model).toHaveBeenCalledTimes(7);
    expect(app.receipt()).toMatchObject({ outcome: 'skipped:unchanged', state: { pending: [] } });
});

it('offers a finished todo again only when that todo itself changes', async () => {
    const app = await loadRuntime();
    const db = app.db.getDb();
    const insertTodo = db.prepare("INSERT INTO todos (space_id, task, status) VALUES ('telegram:work', ?, 'pending')");
    const first = insertTodo.run('Draft a workshop plan.').lastInsertRowid;
    await app.wake('2026-12-03T09:00:00Z');
    expect(app.receipt()).toMatchObject({ outcome: 'finished', reasonRef: `todo:${first}` });

    const second = insertTodo.run('Check the projector.').lastInsertRowid;
    await app.wake('2026-12-03T10:00:00Z');
    expect(model.mock.calls[1][0].candidates.map(({ ref }) => ref)).toEqual([`todo:${second}`]);
    expect(app.receipt()).toMatchObject({ outcome: 'finished', reasonRef: `todo:${second}` });

    db.prepare('UPDATE todos SET task = ? WHERE id = ?').run('Draft the revised workshop plan.', first);
    await app.wake('2026-12-03T11:00:00Z');
    expect(model.mock.calls[2][0].candidates).toEqual([
        { ref: `todo:${first}`, description: 'Open todo: Draft the revised workshop plan.' },
    ]);
    expect(app.receipt()).toMatchObject({ outcome: 'finished', reasonRef: `todo:${first}` });
    await app.wake('2026-12-03T12:00:00Z');
    expect(model).toHaveBeenCalledTimes(3);
    expect(app.outbox()).toHaveLength(0);
});

it('retries an unreviewed signal after a provider failure with no further inbound messages', async () => {
    const app = await loadRuntime();
    app.message('pending', 'An issue worth reviewing.');
    model.mockRejectedValueOnce(new Error('upstream unavailable'));
    await app.wake('2026-12-03T09:00:00Z');
    expect(app.outbox()).toHaveLength(0);

    model.mockResolvedValueOnce(stepFor('message:pending', 'ACT', 'The workaround is ready for review.'));
    await app.wake('2026-12-03T10:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0].candidates).toContainEqual(expect.objectContaining({ ref: 'message:pending' }));
    expect(app.outbox()).toHaveLength(1);
});

it('retains a timed WAIT through restart, quiet slots, and a decision on unrelated work', async () => {
    const app = await loadRuntime();
    const at = '2026-12-04T11:00:00.000Z';
    const note = { sourceRef: 'message:pending', text: 'Read the decision at the next review.' };
    app.message('pending', 'The decision is due tomorrow.');
    model.mockResolvedValueOnce({
        type: 'WAIT',
        signalRef: 'message:pending',
        reason: 'Give the owner time to decide.',
        until: { at },
        notepad: note,
    });
    await app.wake('2026-12-03T09:00:00Z');

    expect(app.receipt()).toMatchObject({
        outcome: 'waiting',
        step: 'WAIT',
        reasonRef: 'message:pending',
        state: { notepad: note, pending: [expect.objectContaining({ ref: 'message:pending', until: { at } })] },
    });
    app.db.closeDatabase();
    vi.resetModules();

    const restarted = await loadRuntime();
    await restarted.wake('2026-12-03T10:00:00Z');
    expect(model).toHaveBeenCalledTimes(1);
    expect(restarted.receipt().outcome).toBe('skipped:unchanged');

    restarted.message('other', 'An independent issue.');
    await restarted.wake('2026-12-03T11:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0].candidates.map(({ ref }) => ref)).toEqual(['message:other']);
    expect(restarted.receipt()).toMatchObject({
        step: 'FINISH',
        reasonRef: 'message:other',
        state: { pending: [expect.objectContaining({ ref: 'message:pending', until: { at } })] },
    });

    await restarted.wake('2026-12-04T10:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
    await restarted.wake(at);
    expect(model).toHaveBeenCalledTimes(3);
    expect(model.mock.calls[2][0].candidates).toContainEqual(
        expect.objectContaining({ ref: 'message:pending', description: 'The decision is due tomorrow.' })
    );
    expect(restarted.receipt()).toMatchObject({ outcome: 'finished', reasonRef: 'message:pending' });
    expect(restarted.outbox()).toHaveLength(0);
});

it('resumes an event WAIT on scoped evidence and accounts for the actually selected signal', async () => {
    const app = await loadRuntime();
    app.message('pending', 'Await an update in this space.');
    model.mockResolvedValueOnce({
        type: 'WAIT',
        signalRef: 'message:pending',
        reason: 'Wait for more evidence.',
        until: { event: 'scoped-signal-changed' },
    });
    await app.wake('2026-12-03T09:00:00Z');
    app.db.closeDatabase();
    vi.resetModules();

    const restarted = await loadRuntime();
    restarted.message('other-space', 'An update for family only.', 'family');
    await restarted.wake('2026-12-03T10:00:00Z');
    expect(model).toHaveBeenCalledTimes(1);
    restarted.message('new', 'The update for work arrived.');
    model.mockResolvedValueOnce(stepFor('message:pending', 'ACT', 'The update has arrived. The review can proceed.'));
    await restarted.wake('2026-12-03T11:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0].candidates.map(({ ref }) => ref)).toEqual(
        expect.arrayContaining(['message:new', 'message:pending'])
    );
    expect(restarted.receipt()).toMatchObject({ outcome: 'queued', step: 'ACT', reasonRef: 'message:pending' });
    expect(restarted.outbox()).toHaveLength(1);

    await restarted.wake('2026-12-03T12:00:00Z');
    expect(model.mock.calls[2][0].candidates.map(({ ref }) => ref)).toEqual(['message:new']);
    expect(restarted.receipt()).toMatchObject({ outcome: 'finished', reasonRef: 'message:new' });
    await restarted.wake('2026-12-03T13:00:00Z');
    expect(model).toHaveBeenCalledTimes(3);
    expect(restarted.outbox()).toHaveLength(1);
});

it('formats a decision-only ASK once, with the selected signal as evidence', async () => {
    vi.stubEnv('LLM_HEARTBEAT_MODEL', 'liquid/d1.3-ultra');
    vi.stubEnv('LLM_HEARTBEAT_PROTOCOL', 'decisions');
    const app = await loadRuntime();
    app.message('pending', 'Choose Friday or Monday for the workshop.');
    app.message('unrelated', 'По другому вопросу нужны документы для следующей встречи.');
    const plan = app.db.getDb().prepare("INSERT INTO todos (space_id, task, status) VALUES (?, ?, 'pending')");
    plan.run('telegram:work', 'Book the hall once we have a workshop date.');
    plan.run('telegram:family', 'Book a surprise holiday.');
    model.mockResolvedValueOnce({
        type: 'ASK',
        signalRef: 'message:pending',
        reason: 'Only the owner can pick a day.',
    });
    writer.mockResolvedValueOnce({
        text: 'Когда провести семинар, в пятницу или в понедельник?',
        model: 'writer-test',
    });

    await app.wake('2026-12-03T09:00:00Z');
    expect(model).toHaveBeenCalledTimes(1);
    expect(model.mock.calls[0][0]).toMatchObject({ model: 'liquid/d1.3-ultra', protocol: 'decisions' });
    expect(writer).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ mode: 'executor', spaceId: 'telegram:work' })
    );
    expect(JSON.parse(writer.mock.calls[0][0].prompt).evidence).toMatchObject({
        ref: 'message:pending',
        description: 'Choose Friday or Monday for the workshop.',
    });
    expect(JSON.parse(writer.mock.calls[0][0].prompt).aim).toContain('conversation language: ru.');
    expect(JSON.parse(writer.mock.calls[0][0].prompt).plans).toEqual([
        expect.objectContaining({ description: 'Open todo: Book the hall once we have a workshop date.' }),
    ]);
    expect(writer.mock.calls[0][0].prompt).not.toContain('По другому вопросу');
    expect(writer.mock.calls[0][0].prompt).not.toContain('surprise holiday');
    expect(app.outbox()).toHaveLength(1);
    expect(app.receipt()).toMatchObject({ outcome: 'queued', step: 'ASK', reasonRef: 'message:pending' });

    await app.wake('2026-12-03T10:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
    expect(writer).toHaveBeenCalledTimes(1);
});

it.each(['foreground-turn', 'space-policy'] as const)(
    'drops a decision-only message when %s blocks delivery during formatting',
    async (blockedBy) => {
        vi.stubEnv('LLM_HEARTBEAT_MODEL', 'liquid/d1.3-ultra');
        vi.stubEnv('LLM_HEARTBEAT_PROTOCOL', 'decisions');
        const app = await loadRuntime();
        const { beginForegroundTurn } = await import('./space-turns');
        app.message('pending', 'An issue worth reviewing.');
        model.mockResolvedValueOnce({ type: 'ACT', signalRef: 'message:pending', reason: 'Share a scoped update.' });
        const writing = Promise.withResolvers<void>();
        const draft = Promise.withResolvers<Awaited<ReturnType<typeof generateOneShotText>>>();
        writer.mockImplementationOnce(() => {
            writing.resolve();
            return draft.promise;
        });

        const review = app.wake('2026-12-03T09:00:00Z');
        await writing.promise;
        let finish: (() => void) | undefined;
        if (blockedBy === 'foreground-turn') {
            finish = beginForegroundTurn('telegram:work');
        } else {
            app.db.updateSpacePolicy('telegram:work', { tasks: false });
        }
        try {
            draft.resolve({ text: 'Here is the concrete update for the issue.', model: 'writer-test' });
            await review;
        } finally {
            finish?.();
        }

        expect(model).toHaveBeenCalledTimes(1);
        expect(writer).toHaveBeenCalledTimes(1);
        expect(app.outbox()).toHaveLength(0);
        expect(app.receipt()).toMatchObject({
            outcome: `suppressed:${blockedBy}`,
            step: 'ACT',
            reasonRef: 'message:pending',
        });
    }
);

it('suppresses an unsupported task mutation claim from the heartbeat model', async () => {
    const app = await loadRuntime();
    app.message('pending', 'The workshop task may need a new date.');
    model.mockResolvedValueOnce(stepFor('message:pending', 'ACT', 'I updated the task with the new date.'));
    await app.wake('2026-12-03T09:00:00Z');

    expect(model).toHaveBeenCalledTimes(1);
    expect(writer).not.toHaveBeenCalled();
    expect(app.outbox()).toHaveLength(0);
    expect(app.receipt()).toMatchObject({
        outcome: 'suppressed:unsupported-action-claim',
        step: 'ACT',
        reasonRef: 'message:pending',
    });
});

it('deduplicates the two UTC instants of the same local fall-back slot', async () => {
    const app = await loadRuntime();
    const schedule = { rule: 'Base cadence at 02:30', timeZone: 'Europe/Rome' };
    vi.setSystemTime(new Date('2026-10-25T00:00:00Z'));
    app.message('before', 'One material update.');
    model.mockResolvedValueOnce(stepFor('message:before', 'ACT', 'The update is ready for review.'));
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
    model.mockResolvedValueOnce(stepFor('message:outcome', 'ACT', 'The fallback is ready.'));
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
    let reply: (value: HeartbeatStep) => void = () => undefined;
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
    reply(stepFor('message:pending', 'ACT', 'Here is the decision needed on the open question.'));
    await running;
    finish();

    expect(model).toHaveBeenCalledTimes(1);
    expect(app.outbox()).toHaveLength(0);
    expect(app.history().map((entry) => entry.result)).toEqual(['skipped:busy', 'suppressed:foreground-turn']);
    await app.wake('2026-12-03T11:00:00Z');
    expect(model).toHaveBeenCalledTimes(2);
});
