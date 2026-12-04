import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeChannelRuntimeMock } from '../test-helpers/channel-runtime-mock';
import type { ReviewDetails } from './initiative-receipt';

const ORIGINAL_ENV = { ...process.env };

async function loadTasksModule(timeZone?: string) {
    vi.resetModules();
    process.env = {
        ...ORIGINAL_ENV,
        ...(timeZone ? { TZ: timeZone } : {}),
        DATA_DIR: `/tmp/open-pipi-tasks-${Date.now()}`,
    };

    const handleButlerMessage = vi
        .fn<typeof import('../agents/butler').handleButlerMessage>()
        .mockResolvedValue({ status: 'no_send' });
    const sendMessageToChat = vi.fn(async () => undefined);

    vi.doMock('../agents/butler', () => ({ handleButlerMessage }));
    vi.doMock('../channels/telegram', () => ({ sendMessageToChat }));
    vi.doMock('../channels/runtime', () =>
        makeChannelRuntimeMock({
            sendMessageToChat,
            getSpace: (spaceId: string) => db.getSpace(spaceId) as any,
        })
    );

    const db = await import('../db');
    db.initDatabase();
    const tasks = await import('./tasks');

    return { db, tasks, mocks: { handleButlerMessage, sendMessageToChat } };
}

function getInitiativeReviews(db: typeof import('../db'), spaceId: string): ReviewDetails[] {
    const rows = db
        .getDb()
        .prepare(
            "SELECT details_json FROM timeline_events WHERE space_id = ? AND type = 'heartbeat.review' ORDER BY happened_at"
        )
        .all(spaceId) as { details_json: string }[];
    return rows.map(({ details_json }) => JSON.parse(details_json) as ReviewDetails);
}

beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
});

afterEach(async () => {
    vi.useRealTimers();
    try {
        const db = await import('../db');
        db.closeDatabase();
    } catch {}
    process.env = { ...ORIGINAL_ENV };
    vi.doUnmock('./llm-gateway');
    vi.restoreAllMocks();
    vi.resetModules();
});

describe('core/tasks', () => {
    it('schedules twelve temporary reviews and resumes the local ordinary rhythm after a restart', async () => {
        const model = vi.fn<typeof import('./llm-gateway').generateLLM>();
        model.mockResolvedValue({
            text: '',
            toolCalls: [
                {
                    id: 'monday-choice',
                    name: 'propose_heartbeat_step',
                    args: { type: 'FINISH', signalRef: 'message:monday-estimate', reason: 'The review is complete.' },
                },
            ],
            message: { role: 'assistant', content: '' },
            sources: [],
            usage: { inputTokens: 0, outputTokens: 0 },
        });
        vi.doMock('./llm-gateway', () => ({ generateLLM: model }));
        const { db, tasks, mocks } = await loadTasksModule();
        const { configureRitualForSpace, listRitualsForSpace } = await import('./rituals');
        process.env.LLM_HEARTBEAT_PROVIDER = 'openrouter';
        process.env.LLM_HEARTBEAT_MODEL = 'google/gemini-2.5-flash';
        process.env.LLM_HEARTBEAT_PROTOCOL = 'chat';
        process.env.OPENROUTER_API_KEY = 'fixture-key';
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-04T07:55:00Z'));
        const work = db.ensureTelegramSpace('rhythm-work', 'group', 'Work');
        const family = db.ensureTelegramSpace('rhythm-family', 'group', 'Family');
        db.updateSpaceAssistantPack(work.id, 'office');
        db.updateSpacePolicy(work.id, { timezone: 'Europe/Rome' });
        db.updateSpacePolicy(family.id, { timezone: 'America/New_York' });
        tasks.ensureDefaultAssistantTasksForActiveSpaces();
        tasks.registerScheduledTasks();

        const ordinary = configureRitualForSpace(work.id, 'initiative', { base_times_local: ['09:00', '17:00'] });
        expect(ordinary.initiative_schedule).toContain('09:00, 17:00 on mon, tue, wed, thu, fri');
        const temporary = configureRitualForSpace(work.id, 'initiative', {
            override: { hourly_start_local: '09:00', hourly_end_local: '20:00', until_date: '2026-12-04' },
        });
        expect(temporary.initiative_schedule).toContain('through 2026-12-04 (inclusive)');
        expect(temporary.initiative_schedule).toMatch(/First review back on the ordinary rhythm: .*7 Dec 2026.*09:00/);
        await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000);
        const workReviews = getInitiativeReviews(db, work.id);
        const familyReviews = getInitiativeReviews(db, family.id);
        const hourlySlots = Array.from({ length: 12 }, (_, index) => index + 8);
        expect(workReviews.map(({ slot, outcome, rule, timeZone }) => ({ slot, outcome, rule, timeZone }))).toEqual(
            hourlySlots.map((hour) => ({
                slot: `2026-12-04T${String(hour).padStart(2, '0')}:00:00.000Z`,
                outcome: 'skipped:unchanged',
                rule: expect.stringMatching(
                    /^Temporary rhythm: 09:00, .*20:00 on .* through 2026-12-04 \(inclusive\)\.$/
                ),
                timeZone: 'Europe/Rome',
            }))
        );
        expect(familyReviews).toEqual([
            expect.objectContaining({
                slot: '2026-12-04T15:30:00.000Z',
                outcome: 'skipped:unchanged',
                rule: 'Ordinary rhythm: 10:30 on mon, tue, wed, thu, fri.',
                timeZone: 'America/New_York',
            }),
        ]);
        expect(model).not.toHaveBeenCalled();

        vi.setSystemTime(new Date('2026-12-07T07:59:00Z'));
        db.storeMessage({
            id: 'monday-estimate',
            space_id: work.id,
            channel_ref: work.external_ref,
            sender_id: 'operator',
            content: 'The new estimate exceeds the approved budget.',
            timestamp: new Date().toISOString(),
            is_bot: 0,
        });
        tasks.ensureDefaultAssistantTasksForActiveSpaces();
        tasks.registerScheduledTasks();
        const schedule = listRitualsForSpace(work.id).find(({ key }) => key === 'initiative')?.initiative_schedule;
        expect(schedule).toMatch(/Next review: .*7 Dec 2026.*09:00.*ordinary rhythm/);
        expect(schedule).not.toContain('Temporary rhythm:');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(model).toHaveBeenCalledTimes(1);
        const request = model.mock.calls[0][0];
        expect(request.tools?.[0].name).toBe('propose_heartbeat_step');
        expect(request.messages.at(-1)?.content).toContain('message:monday-estimate');
        expect(
            mocks.handleButlerMessage.mock.calls.some(([input]) => input.taskId?.endsWith(':daily_initiative'))
        ).toBe(false);
        expect(getInitiativeReviews(db, work.id)).toEqual([
            ...workReviews,
            expect.objectContaining({
                slot: '2026-12-07T08:00:00.000Z',
                outcome: 'finished',
                reasonRef: 'message:monday-estimate',
                rule: 'Ordinary rhythm: 09:00, 17:00 on mon, tue, wed, thu, fri.',
                timeZone: 'Europe/Rome',
            }),
        ]);
        expect(getInitiativeReviews(db, family.id)).toEqual(familyReviews);
    });

    it('replaces and cancels overrides while preserving initiative and space policy gates', async () => {
        const { db, tasks, mocks } = await loadTasksModule();
        const { configureRitualForSpace, listRitualsForSpace } = await import('./rituals');
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-03T07:55:00Z'));
        const room = db.ensureTelegramSpace('rhythm-replace', 'group', 'Work');
        db.updateSpacePolicy(room.id, { timezone: 'Europe/Rome' });
        const taskId = tasks.buildSeededTaskId(room.id, 'daily_initiative');

        configureRitualForSpace(room.id, 'initiative', {
            override: { times_local: ['09:00'], until_date: '2026-12-04' },
        });
        const replacement = configureRitualForSpace(room.id, 'initiative', {
            override: { times_local: ['11:00'], until_date: '2026-12-04' },
        });
        expect(replacement.initiative_schedule).toMatch(/Next review: .*11:00.*temporary rhythm/);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(getInitiativeReviews(db, room.id)).toHaveLength(0);

        const ordinary = configureRitualForSpace(room.id, 'initiative', { clear_override: true });
        expect(ordinary.initiative_schedule).toMatch(/Next review: .*10:30.*ordinary rhythm/);
        db.updateSpacePolicy(room.id, { channel_mode: 'off' });
        await vi.advanceTimersByTimeAsync(90 * 60_000);
        expect(getInitiativeReviews(db, room.id)).toHaveLength(0);

        db.updateSpacePolicy(room.id, { channel_mode: 'full' });
        configureRitualForSpace(room.id, 'initiative', { enabled: false });
        db.updateSpacePolicy(room.id, { tasks: false });
        tasks.ensureDefaultAssistantTasksForSpace(room.id);
        expect(listRitualsForSpace(room.id)).toHaveLength(0);
        expect(() => configureRitualForSpace(room.id, 'initiative', { enabled: true })).toThrow('tasks are off');
        db.updateSpacePolicy(room.id, { tasks: true });
        tasks.ensureDefaultAssistantTasksForSpace(room.id);
        expect(db.getTask(taskId)?.status).toBe('paused');
        tasks.resumeAssistantTask(taskId);
        const resumed = listRitualsForSpace(room.id).find(({ key }) => key === 'initiative');
        expect(resumed?.initiative_schedule).toMatch(/Next review: .*4 Dec 2026.*10:30/);

        db.updateSpacePolicy(room.id, { timezone: 'Asia/Tokyo' });
        tasks.rescheduleInitiativeForSpace(room.id);
        const relocated = listRitualsForSpace(room.id).find(({ key }) => key === 'initiative');
        expect(relocated?.initiative_schedule).toMatch(/Next review: .*4 Dec 2026.*10:30.*Asia\/Tokyo/);
        await vi.advanceTimersByTimeAsync(16 * 60 * 60_000);
        expect(getInitiativeReviews(db, room.id)).toEqual([
            expect.objectContaining({
                slot: '2026-12-04T01:30:00.000Z',
                outcome: 'skipped:unchanged',
                timeZone: 'Asia/Tokyo',
            }),
        ]);
        expect(mocks.handleButlerMessage.mock.calls.some(([input]) => input.taskId === taskId)).toBe(false);
    });

    it('leaves packs without initiative on their existing schedules', async () => {
        const { db, tasks } = await loadTasksModule();
        const { configureRitualForSpace, listRitualsForSpace } = await import('./rituals');
        const room = db.ensureTelegramSpace('rhythm-reporter', 'group', 'Reporter');
        db.updateSpaceAssistantPack(room.id, 'reporter');
        tasks.ensureDefaultAssistantTasksForSpace(room.id);

        expect(tasks.registerScheduledTasks()).toBeGreaterThan(0);
        expect(listRitualsForSpace(room.id).map(({ key }) => key)).not.toContain('initiative');
        expect(() => configureRitualForSpace(room.id, 'initiative', { base_times_local: ['09:00'] })).toThrow(
            'Initiative is not available'
        );
        expect(db.getTask(tasks.buildSeededTaskId(room.id, 'daily_initiative'))).toBeUndefined();
    });

    it('uses the real tool executor with only the requested ritual arguments', async () => {
        const { db, tasks, mocks } = await loadTasksModule();
        const { runChannelTelegramCommand } = await import('../channels/operator-commands');
        const { getRegisteredHandlers } = await import('../skills/_registry');
        const { executeToolCall } = await import('./tool-executor');
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
        const room = db.ensureTelegramSpace('rhythm-tool', 'group', 'Tool test');
        db.updateSpacePolicy(room.id, { timezone: 'Europe/Rome' });
        db.ensureSpaceMembership(room.id, '9001', 'owner');
        const context = {
            channel: 'telegram',
            channelRef: room.external_ref,
            chatId: room.external_ref,
            spaceId: room.id,
            userId: '9001',
        };
        const run = (toolArgs: Record<string, unknown>, toolName = 'ritual_configure') =>
            executeToolCall({ toolName, toolArgs, context, handlers: getRegisteredHandlers() });

        expect(await run({ ritual_key: 'morning', time_local: '08:30' })).toContain('08:30');
        expect(await run({ ritual_key: 'initiative', base_times_local: ['09:00', '17:00'] })).toContain(
            '09:00, 17:00 on mon, tue, wed, thu, fri'
        );
        expect(
            await run({
                ritual_key: 'initiative',
                override: {
                    hourly_start_local: '09:00',
                    hourly_end_local: '20:00',
                    until_date: '2026-12-04',
                },
            })
        ).toContain('19:00, 20:00');
        expect(
            await run({
                ritual_key: 'initiative',
                override: { times_local: ['18:00'], until_date: '2026-12-04' },
            })
        ).toContain('Temporary rhythm: 18:00 on mon, tue, wed, thu, fri, sat, sun');
        expect(await run({ ritual_key: 'initiative', clear_override: true })).not.toContain('Temporary rhythm:');
        expect(await run({ ritual_key: 'initiative', enabled: false })).toContain('Status: paused');
        expect(await run({ ritual_key: 'initiative', enabled: true })).toContain('Status: active');
        const listed = await run({}, 'ritual_list');
        expect(listed).toContain('09:00, 17:00');
        expect(listed).not.toContain('Temporary rhythm:');

        const setMode = (mode: string) =>
            runChannelTelegramCommand({
                chatId: context.chatId,
                chatType: 'group',
                userId: context.userId,
                text: `/channel mode ${mode}`,
            });
        const taskId = tasks.buildSeededTaskId(room.id, 'daily_initiative');
        for (const mode of ['inbox', 'notify_only', 'off']) {
            expect(await setMode(mode)).toContain(`now "${mode}"`);
            const unavailable = await run({}, 'ritual_list');
            expect(unavailable).toContain(`Next review: none in ${mode} mode`);
            expect(unavailable).toContain('Status: unavailable');
            expect(await run({ ritual_key: 'initiative' }, 'ritual_run_now')).toContain('requires full mode');
            expect(await run({ task_id: taskId }, 'task_run_now')).toContain('requires full mode');
        }
        await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
        expect(db.getTaskRuns(taskId)).toHaveLength(0);
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();

        vi.setSystemTime(new Date('2026-12-04T07:59:00Z'));
        expect(await setMode('full')).toContain('now "full"');
        expect(await run({}, 'ritual_list')).toMatch(/Next review: .*4 Dec 2026.*09:00/);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(db.getTaskRuns(taskId).map((run) => run.result)).toEqual(['skipped:unchanged']);
    });

    it('extends initiative, skips selected routines for the space day, and keeps a digest topic scoped', async () => {
        const { db, tasks, mocks } = await loadTasksModule('UTC');
        const { getRegisteredHandlers } = await import('../skills/_registry');
        const { executeToolCall } = await import('./tool-executor');
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-03T23:59:00Z'));
        const room = db.ensureTelegramSpace('ritual-preferences', 'group', 'Routines');
        db.updateSpacePolicy(room.id, { timezone: 'Europe/Rome' });
        db.ensureSpaceMembership(room.id, '9001', 'owner');
        db.ensureSpaceMembership(room.id, '9002', 'member');
        const context = { channel: 'telegram', channelRef: room.external_ref, spaceId: room.id, userId: '9001' };
        const run = (toolName: string, toolArgs: Record<string, unknown> = {}, userId = context.userId) =>
            executeToolCall({ toolName, toolArgs, context: { ...context, userId }, handlers: getRegisteredHandlers() });
        const configure = (ritual_key: string, args: Record<string, unknown>, userId?: string) =>
            run('ritual_configure', { ritual_key, ...args }, userId);

        await configure('morning', { time_local: '00:01' });
        await configure('evening', { time_local: '00:01' });
        expect(await configure('initiative', { extend_override_days: 7 })).toContain('no active temporary rhythm');
        await configure('initiative', {
            override: { times_local: ['01:01'], weekdays: ['fri', 'sat'], until_date: '2026-12-04' },
        });
        const extended = await configure('initiative', { extend_override_days: 7 });
        expect(extended).toContain('Temporary rhythm: 01:01 on fri, sat (Europe/Rome) through 2026-12-11');
        expect(extended).toContain('Ordinary rhythm: 10:30 on mon, tue, wed, thu, fri');
        expect(await configure('initiative', { skip_today: true })).toMatch(/Next review: .*5 Dec 2026.*01:01/);
        expect(await configure('morning', { skip_today: true })).toContain('skipped on 2026-12-04 (Europe/Rome)');
        expect(await configure('morning', { only_topic: 'финансы' }, '9002')).toContain('permission');
        expect(await configure('morning', { only_topic: 'транспорт' })).toContain(
            'Only topic for this digest: транспорт'
        );

        const listed = await run('ritual_list');
        expect(listed).toMatch(/1\. Morning briefing \(morning\)/);
        expect(listed).toMatch(/2\. Evening wrap-up \(evening\)/);
        expect(listed).toMatch(/3\. Weekly reset \(weekly\)/);
        expect(listed).toMatch(/4\. Daily self-directed work \(initiative\)/);
        expect(listed).toContain('Schedule: daily at 00:01 (UTC)');
        expect(listed).toContain('Sends a note when there is concrete, useful material');
        expect(listed.match(/Only topic for this digest: транспорт/g)).toHaveLength(1);

        tasks.ensureDefaultAssistantTasksForActiveSpaces();
        tasks.registerScheduledTasks();
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        const promptsFor = (id: string) =>
            mocks.handleButlerMessage.mock.calls.map(([input]) => input).filter(({ taskId }) => taskId?.endsWith(id));
        expect(promptsFor(':briefing_morning')).toHaveLength(0);
        expect(promptsFor(':wrapup_evening').map(({ text }) => text)).toHaveLength(1);
        expect(getInitiativeReviews(db, room.id)).toHaveLength(0);

        vi.setSystemTime(new Date('2026-12-04T23:59:00Z'));
        tasks.ensureDefaultAssistantTasksForActiveSpaces();
        tasks.registerScheduledTasks();
        expect(await run('ritual_list')).not.toContain('Scheduled runs skipped');
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(promptsFor(':briefing_morning').map(({ text }) => text)).toEqual([
            expect.stringContaining('report exclusively on this topic: "транспорт"'),
        ]);
        expect(promptsFor(':wrapup_evening').every(({ text }) => !text.includes('транспорт'))).toBe(true);
        expect(getInitiativeReviews(db, room.id)).toEqual([
            expect.objectContaining({ slot: '2026-12-05T00:01:00.000Z', rule: expect.stringContaining('2026-12-11') }),
        ]);
        expect(await configure('morning', { clear_only_topic: true })).not.toContain('Only topic');
        expect(await run('ritual_list')).not.toContain('транспорт');
    });

    it('keeps the previous scheduler timezone for inherited hours until a space timezone or ordinary rhythm is set', async () => {
        const { db, tasks } = await loadTasksModule('Europe/Rome');
        const { configureRitualForSpace, listRitualsForSpace } = await import('./rituals');
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-03T08:00:00Z'));
        const room = db.ensureTelegramSpace('rhythm-tz', 'group', 'Work');
        tasks.ensureDefaultAssistantTasksForSpace(room.id);
        const taskId = tasks.buildSeededTaskId(room.id, 'daily_initiative');

        const inherited = listRitualsForSpace(room.id).find(({ key }) => key === 'initiative');
        expect(inherited?.initiative_schedule).toMatch(/Next review: .*10:30.*Europe\/Rome/);
        expect(inherited?.initiative_schedule).toContain('Setting ordinary hours or days will use UTC.');
        expect(tasks.resolveInitiativeTaskSchedule(db.getTask(taskId)!).ordinaryTimeZone).toBe('Europe/Rome');

        const temporary = configureRitualForSpace(room.id, 'initiative', {
            override: { times_local: ['09:00'], until_date: '2026-12-03' },
        });
        expect(temporary.initiative_schedule).toMatch(/Next review: .*09:00.*UTC.*temporary rhythm/);
        expect(temporary.initiative_schedule).toMatch(/First review back.*10:30.*Europe\/Rome/);
        const restored = configureRitualForSpace(room.id, 'initiative', { clear_override: true });
        expect(restored.initiative_schedule).toMatch(/Next review: .*10:30.*Europe\/Rome/);

        db.updateSpacePolicy(room.id, { timezone: 'Asia/Tokyo' });
        expect(tasks.resolveInitiativeTaskSchedule(db.getTask(taskId)!).ordinaryTimeZone).toBe('Asia/Tokyo');
        db.updateSpacePolicy(room.id, { timezone: null });
        const configured = configureRitualForSpace(room.id, 'initiative', { base_times_local: ['10:30'] });
        expect(configured.initiative_schedule).toMatch(/Next review: .*10:30.*UTC/);
        expect(configured.initiative_schedule).not.toContain('inherited schedule');
    });

    it('seeds default assistant tasks for a telegram space', async () => {
        const { db, tasks } = await loadTasksModule();

        tasks.ensureDefaultAssistantTasks('chat-1');

        const seeded = db.listTasks(db.buildTelegramSpaceId('chat-1'), 'active');
        expect(seeded.length).toBeGreaterThanOrEqual(5);
        expect(seeded.map((task) => task.id)).toContain('task:telegram:chat-1:briefing_morning');
        expect(seeded.map((task) => task.id)).toContain('task:telegram:chat-1:weekly_reset');
        expect(seeded.map((task) => task.kind)).toContain('atelier_summary');
    });

    it('seeds tasks from the current assistant pack and removes stale system seeds after a pack switch', async () => {
        const { db, tasks } = await loadTasksModule();

        tasks.ensureDefaultAssistantTasks('chat-1');
        db.updateSpaceAssistantPack(db.buildTelegramSpaceId('chat-1'), 'office');

        tasks.ensureDefaultAssistantTasksForSpace(db.buildTelegramSpaceId('chat-1'));

        const seeded = db.listTasks(db.buildTelegramSpaceId('chat-1'));
        expect(seeded.map((task) => task.id)).toContain('task:telegram:chat-1:followup_digest');
        expect(seeded.map((task) => task.id)).not.toContain('task:telegram:chat-1:consideration_afternoon');
        expect(seeded.map((task) => task.id)).not.toContain('task:telegram:chat-1:wrapup_evening');
    });

    it('does not keep seeded system tasks when task policy is disabled for the space', async () => {
        const { db, tasks } = await loadTasksModule();

        tasks.ensureDefaultAssistantTasks('chat-1');
        db.updateSpacePolicy(db.buildTelegramSpaceId('chat-1'), { tasks: false });

        tasks.ensureDefaultAssistantTasksForSpace(db.buildTelegramSpaceId('chat-1'));

        expect(db.listTasks(db.buildTelegramSpaceId('chat-1'))).toHaveLength(0);
    });

    it('reseeds only active spaces with task policy enabled', async () => {
        const { db, tasks } = await loadTasksModule();

        db.ensureTelegramSpace('chat-1', 'group', 'chat-1');
        db.ensureTelegramSpace('chat-2', 'group', 'chat-2');
        db.upsertSpace({
            id: 'telegram:chat-3',
            kind: 'group_chat',
            title: 'Paused',
            channel: 'telegram',
            external_ref: 'chat-3',
            status: 'PAUSED',
            assistant_pack_id: 'reporter',
            policy_json: JSON.stringify({ tasks: true }),
        });
        db.updateSpaceAssistantPack(db.buildTelegramSpaceId('chat-1'), 'office');
        db.updateSpacePolicy(db.buildTelegramSpaceId('chat-1'), { tasks: true });
        db.updateSpacePolicy(db.buildTelegramSpaceId('chat-2'), { tasks: false });

        const reseeded = tasks.ensureDefaultAssistantTasksForActiveSpaces();

        expect(reseeded).toBe(1);
        expect(db.listTasks(db.buildTelegramSpaceId('chat-1')).map((task) => task.id)).toContain(
            'task:telegram:chat-1:followup_digest'
        );
        expect(db.listTasks(db.buildTelegramSpaceId('chat-2'))).toHaveLength(0);
        expect(db.listTasks('telegram:chat-3')).toHaveLength(0);
    });

    it('runs assistant prompt tasks through Butler and records task runs', async () => {
        const { db, tasks, mocks } = await loadTasksModule();

        db.ensureTelegramSpace('chat-1', 'group', 'chat-1');
        db.updateSpaceAssistantPack(db.buildTelegramSpaceId('chat-1'), 'office');
        tasks.ensureDefaultAssistantTasks('chat-1');
        await tasks.runAssistantTask('task:telegram:chat-1:briefing_morning');

        expect(mocks.handleButlerMessage).toHaveBeenCalledTimes(1);
        const [request] = mocks.handleButlerMessage.mock.calls[0] as unknown as [Record<string, string>];

        expect(request.channel).toBe('telegram');
        expect(request.channelRef).toBe('chat-1');
        expect(request.senderId).toBe('system_cron');
        expect(request.text).toContain('[SYSTEM TASK] Morning team briefing.');

        const messages = db.getRecentMessages('chat-1', 10);
        const taskRuns = db.getTaskRuns('task:telegram:chat-1:briefing_morning');
        const workMemory = db.getMemoryEntries('work', db.buildTelegramSpaceId('chat-1'), 'task_outcome', 10);

        expect(messages.some((message) => message.sender_tg_id === 'system_cron')).toBe(true);
        expect(taskRuns).toHaveLength(1);
        expect(taskRuns[0].status).toBe('success');
        expect(workMemory.some((entry) => entry.content.includes('Morning team briefing'))).toBe(true);
    });

    it('skips assistant prompt delivery when the space channel mode is off', async () => {
        const { db, tasks, mocks } = await loadTasksModule();

        const created = tasks.createAssistantTask(
            'chat-off',
            'Quiet digest',
            'Write a short digest for the quiet room.',
            '0 8 * * 1',
            '111'
        );
        db.updateSpacePolicy(db.buildTelegramSpaceId('chat-off'), { channel_mode: 'off' });

        await tasks.runAssistantTask(created.id);

        const taskRuns = db.getTaskRuns(created.id);
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        expect(taskRuns).toHaveLength(1);
        expect(taskRuns[0].status).toBe('success');
        expect(taskRuns[0].result).toBe('skipped:channel-off');
    });

    it('skips assistant prompt delivery for an inactive space', async () => {
        const { db, tasks, mocks } = await loadTasksModule();

        const created = tasks.createAssistantTask(
            'chat-inactive',
            'Quiet digest',
            'Write a short digest for the archived room.',
            '0 8 * * 1',
            '111'
        );
        db.updateSpaceStatus(db.buildTelegramSpaceId('chat-inactive'), 'ARCHIVED');

        await tasks.runAssistantTask(created.id);

        const taskRuns = db.getTaskRuns(created.id);
        expect(mocks.handleButlerMessage).not.toHaveBeenCalled();
        expect(taskRuns).toHaveLength(1);
        expect(taskRuns[0].status).toBe('success');
        expect(taskRuns[0].result).toBe('skipped:space-inactive');
    });

    it('runs atelier summary tasks as direct operational notices', async () => {
        const { db, tasks, mocks } = await loadTasksModule();

        tasks.ensureDefaultAssistantTasks('chat-1');
        db.getDb()
            .prepare(
                `
            INSERT INTO skill_requests (space_id, skill_name, description, requested_by, user_request, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `
            )
            .run(
                db.buildTelegramSpaceId('chat-1'),
                'group_digest',
                'Build a group digest skill',
                '111',
                'Need a digest for the team',
                'pending',
                '2026-03-20T10:00:00.000Z'
            );

        await tasks.runAssistantTask('task:telegram:chat-1:atelier_review');

        expect(mocks.sendMessageToChat).toHaveBeenCalledWith(
            'chat-1',
            expect.stringContaining('Atelier has 1 open request(s)')
        );

        const runs = db.getTaskRuns('task:telegram:chat-1:atelier_review');
        expect(runs).toHaveLength(1);
        expect(runs[0].status).toBe('success');
    });

    it('creates, pauses, resumes, and cancels assistant tasks', async () => {
        const { db, tasks } = await loadTasksModule();

        const created = tasks.createAssistantTask(
            'chat-1',
            'Weekly digest',
            'Write a short digest for the team.',
            '0 8 * * 1',
            '111'
        );

        expect(created.title).toBe('Weekly digest');
        expect(db.getTask(created.id)?.status).toBe('active');

        tasks.pauseAssistantTask(created.id);
        expect(db.getTask(created.id)?.status).toBe('paused');

        tasks.resumeAssistantTask(created.id);
        expect(db.getTask(created.id)?.status).toBe('active');

        expect(tasks.cancelAssistantTask(created.id)).toBe(true);
        expect(db.getTask(created.id)).toBeUndefined();
    });

    it('preserves ritual schedule overrides across seeded task reseeds', async () => {
        const { db, tasks } = await loadTasksModule();

        tasks.ensureDefaultAssistantTasks('chat-1');

        const original = db.getTask('task:telegram:chat-1:briefing_morning');
        expect(original).toBeDefined();

        db.upsertTask({
            ...original!,
            schedule_value: '30 8 * * *',
            config_json: JSON.stringify({
                ritual: {
                    custom_schedule: true,
                },
            }),
            created_at: original!.created_at,
        });

        tasks.ensureDefaultAssistantTasksForSpace(db.buildTelegramSpaceId('chat-1'));

        expect(db.getTask('task:telegram:chat-1:briefing_morning')?.schedule_value).toBe('30 8 * * *');
    });

    it('preserves weekday-based office ritual schedules when only the time changes', async () => {
        const { db, tasks } = await loadTasksModule();
        const rituals = await import('./rituals');

        tasks.ensureDefaultAssistantTasks('chat-1');
        db.updateSpaceAssistantPack(db.buildTelegramSpaceId('chat-1'), 'office');
        tasks.ensureDefaultAssistantTasksForSpace(db.buildTelegramSpaceId('chat-1'));

        rituals.configureRitualForSpace(db.buildTelegramSpaceId('chat-1'), 'morning', {
            time_local: '08:30',
        });

        expect(db.getTask('task:telegram:chat-1:briefing_morning')?.schedule_value).toBe('30 8 * * 1-5');
    });

    it('stores normalized audit config for custom assistant tasks', async () => {
        const { db, tasks } = await loadTasksModule();

        const created = tasks.createAssistantTask(
            'chat-1',
            'Weekly digest',
            'Write a short digest for the team.',
            '0 8 * * 1',
            '111',
            { audit_trail: 'all' }
        );

        expect(db.getTask(created.id)?.config_json).toBe('{"audit_trail":"all"}');
    });

    it('checks task deadlines and notifies only once per phase', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-03-30T12:00:00.000Z'));

        try {
            const { db, tasks, mocks } = await loadTasksModule();

            const created = tasks.createAssistantTask(
                'chat-1',
                'Board packet',
                'Prepare the board packet.',
                '0 8 * * 1',
                '111',
                { deadline_at: '2026-03-31T08:00:00.000Z' }
            );

            await tasks.checkTaskDeadlines();
            // The alert carries a key naming its task, deadline, and phase, so
            // the outbox refuses a duplicate outright rather than relying on
            // the config flag alone.
            expect(mocks.sendMessageToChat).toHaveBeenCalledWith(
                'chat-1',
                expect.stringContaining('is due by 2026-03-31 08:00'),
                { idempotencyKey: expect.stringContaining(':2026-03-31T08:00:00.000Z:upcoming') }
            );

            await tasks.checkTaskDeadlines();
            expect(mocks.sendMessageToChat).toHaveBeenCalledTimes(1);

            vi.setSystemTime(new Date('2026-03-31T08:05:00.000Z'));
            await tasks.checkTaskDeadlines();
            expect(mocks.sendMessageToChat).toHaveBeenCalledWith(
                'chat-1',
                expect.stringContaining('was due by 2026-03-31 08:00'),
                { idempotencyKey: expect.stringContaining(':2026-03-31T08:00:00.000Z:overdue') }
            );
            expect(mocks.sendMessageToChat).toHaveBeenCalledTimes(2);

            const config = JSON.parse(db.getTask(created.id)?.config_json || '{}');
            expect(config.deadline.at).toBe('2026-03-31T08:00:00.000Z');
            expect(config.deadline.last_alert_kind).toBe('overdue');
        } finally {
            vi.useRealTimers();
        }
    });

    it('runs a custom assistant task immediately when requested', async () => {
        const { db, tasks, mocks } = await loadTasksModule();

        const created = tasks.createAssistantTask(
            'chat-1',
            'Custom digest',
            'Write a custom digest for the team.',
            '0 8 * * 1',
            '111'
        );

        await tasks.runAssistantTask(created.id);

        expect(mocks.handleButlerMessage).toHaveBeenCalledTimes(1);
        const [request] = mocks.handleButlerMessage.mock.calls[0] as unknown as [Record<string, string>];
        expect(request.text).toContain('Write a custom digest for the team.');
        expect(db.getTaskRuns(created.id)).toHaveLength(1);
        expect(
            db
                .getMemoryEntries('work', db.buildTelegramSpaceId('chat-1'), 'task_outcome', 10)
                .some((entry) => entry.content.includes('Custom digest'))
        ).toBe(true);
    });

    it('seeds the daily_initiative task for jeeves pack', async () => {
        const { db, tasks } = await loadTasksModule();

        db.ensureTelegramSpace('chat-init', 'group', 'chat-init');
        db.updateSpaceAssistantPack(db.buildTelegramSpaceId('chat-init'), 'jeeves');
        tasks.ensureDefaultAssistantTasksForSpace(db.buildTelegramSpaceId('chat-init'));

        const task = db.getTask('task:telegram:chat-init:daily_initiative');
        expect(task).toBeDefined();
        expect(task!.title).toBe('Daily self-directed work');
        expect(task!.schedule_value).toBe('30 10 * * 1-5');
        expect(task!.kind).toBe('assistant_prompt');
    });

    it('seeds the daily_initiative task for office pack', async () => {
        const { db, tasks } = await loadTasksModule();

        db.ensureTelegramSpace('chat-office-init', 'group', 'chat-office-init');
        db.updateSpaceAssistantPack(db.buildTelegramSpaceId('chat-office-init'), 'office');
        tasks.ensureDefaultAssistantTasksForSpace(db.buildTelegramSpaceId('chat-office-init'));

        const task = db.getTask('task:telegram:chat-office-init:daily_initiative');
        expect(task).toBeDefined();
        expect(task!.title).toBe('Daily self-directed work');
        expect(task!.schedule_value).toBe('30 10 * * 1-5');
        expect(task!.prompt).toContain('self-directed office coordination session');
    });

    it('collectInitiativeSignals returns empty array for a clean space', async () => {
        const { db, tasks } = await loadTasksModule();

        db.ensureTelegramSpace('chat-sig', 'group', 'chat-sig');
        // Insert a recent human message so the "quiet" signal does not fire
        db.storeMessage({
            id: 'msg-human-recent',
            space_id: db.buildTelegramSpaceId('chat-sig'),
            channel_ref: 'chat-sig',
            sender_id: '111',
            content: 'hello',
            timestamp: new Date().toISOString(),
            is_bot: 0,
        });

        const signals = tasks.collectInitiativeSignals(db.buildTelegramSpaceId('chat-sig'));
        expect(signals).toEqual([]);
    });

    it('collectInitiativeSignals detects pending todos', async () => {
        const { db, tasks } = await loadTasksModule();

        db.ensureTelegramSpace('chat-sig2', 'group', 'chat-sig2');
        const spaceId = db.buildTelegramSpaceId('chat-sig2');

        // Insert a recent message to suppress the "quiet" signal
        db.storeMessage({
            id: 'msg-human-recent-2',
            space_id: spaceId,
            channel_ref: 'chat-sig2',
            sender_id: '111',
            content: 'working',
            timestamp: new Date().toISOString(),
            is_bot: 0,
        });

        // Insert a pending todo (column is 'task', not 'content')
        db.getDb()
            .prepare(
                `INSERT INTO todos (space_id, task, status, added_at)
                 VALUES (?, ?, 'pending', datetime('now'))`
            )
            .run(spaceId, 'Buy groceries');

        const signals = tasks.collectInitiativeSignals(spaceId);
        expect(signals.some((s) => s.includes('pending todo'))).toBe(true);
    });

    it('collectInitiativeSignals detects quiet space', async () => {
        const { db, tasks } = await loadTasksModule();

        db.ensureTelegramSpace('chat-sig3', 'group', 'chat-sig3');
        const spaceId = db.buildTelegramSpaceId('chat-sig3');

        // No messages at all → should detect silence
        const signals = tasks.collectInitiativeSignals(spaceId);
        expect(signals.some((s) => s.includes('quiet'))).toBe(true);
    });

    it('initiative task prompt includes CURRENT SIGNALS block', async () => {
        const { db, tasks, mocks } = await loadTasksModule();

        db.ensureTelegramSpace('chat-init2', 'group', 'chat-init2');
        db.updateSpaceAssistantPack(db.buildTelegramSpaceId('chat-init2'), 'jeeves');
        tasks.ensureDefaultAssistantTasksForSpace(db.buildTelegramSpaceId('chat-init2'));
        await tasks.runAssistantTask('task:telegram:chat-init2:daily_initiative');

        expect(mocks.handleButlerMessage).toHaveBeenCalledTimes(1);
        const [request] = mocks.handleButlerMessage.mock.calls[0] as unknown as [Record<string, string>];
        expect(request.text).toContain('[SYSTEM TASK] Proactive initiative session.');
        expect(request.text).toContain('CURRENT SIGNALS:');
    });
});
