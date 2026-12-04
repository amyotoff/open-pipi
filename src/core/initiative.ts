import { createHash } from 'node:crypto';
import { getDb, getSpace, listTasks, recordTaskRun, updateTaskLastRun, type Task } from '../db';
import { resolveHeartbeatModel } from './heartbeat-model';
import { isFollowupTask, listFollowupOwnedSignals } from './followups';
import { applyHeartbeatStep, chooseHeartbeatStep } from './heartbeat-step';
import {
    heartbeatAim,
    investigateHeartbeatSignal,
    prepareHeartbeatState,
    queueHeartbeatMessage,
    allowsHeartbeatReview,
    rememberHeartbeatStep,
} from './heartbeat-review';
import { resolveSpacePreferences } from './space-preferences';
import { startSpaceReview } from './space-turns';

import {
    formatSignal,
    getInitiativeDeliveries,
    recentHeartbeatUpdates,
    reviewType,
    type ReviewDetails,
    type ReviewRow,
} from './initiative-receipt';

const hourMs = 60 * 60 * 1000;

export type ScheduledInitiativeRule = { rule: string; timeZone: string };

type Signal = { ref: string; description: string };
type ReviewState = NonNullable<ReviewDetails['state']>;

function localSlotKey(slot: Date, timeZone: string): string {
    return new Intl.DateTimeFormat('sv-SE', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).format(slot);
}

function getReview(spaceId: string, key: string): ReviewRow | undefined {
    return getDb()
        .prepare('SELECT id, details_json FROM timeline_events WHERE space_id = ? AND id = ?')
        .get(spaceId, key) as ReviewRow | undefined;
}

function readPreviousState(spaceId: string): ReviewDetails | undefined {
    const row = getDb()
        .prepare(
            `
            SELECT details_json FROM timeline_events
            WHERE space_id = ? AND type = ? AND json_type(details_json, '$.state') = 'object'
            ORDER BY happened_at DESC LIMIT 1
        `
        )
        .get(spaceId, reviewType) as Pick<ReviewRow, 'details_json'> | undefined;
    return row && (JSON.parse(row.details_json) as ReviewDetails);
}

function collectReviewSignals(
    task: Task,
    slot: Date,
    previousReview: ReviewDetails | undefined,
    getDeadline: (task: Task) => string | null
): { state: ReviewState; candidates: Signal[]; context: Signal[] } {
    const db = getDb();
    const slotIso = slot.toISOString();
    const previous = previousReview?.state;
    const nextDay = new Date(slot.getTime() + 24 * hourMs).toISOString();
    const recent = db
        .prepare(
            `
        SELECT rowid, id, content FROM messages
        WHERE space_id = ? AND rowid > ? AND timestamp BETWEEN ? AND ?
            AND is_bot = 0 AND COALESCE(sender_tg_id, '') != 'system_cron'
        ORDER BY rowid ASC LIMIT 8
    `
        )
        .all(
            task.space_id,
            previous?.messageRow ?? 0,
            new Date(slot.getTime() - 24 * hourMs).toISOString(),
            slotIso
        ) as { rowid: number; id: string; content: string }[];
    const newMessages = recent.map((row) => ({
        ref: `message:${row.id}`,
        description: formatSignal(row.content),
    }));
    const todos = db
        .prepare(
            `
        SELECT id, task FROM todos WHERE space_id = ? AND status = 'pending'
        ORDER BY id DESC LIMIT 12
    `
        )
        .all(task.space_id) as { id: number; task: string }[];
    const reminders = db
        .prepare(
            `
        SELECT id, content, remind_at, created_at FROM reminders
        WHERE (space_id = ? OR (COALESCE(space_id, '') = '' AND chat_jid = (
            SELECT external_ref FROM spaces WHERE id = ? AND channel = 'telegram'
        ))) AND status IN ('pending', 'processing', 'done') AND remind_at >= ? AND remind_at <= ?
        ORDER BY remind_at, id LIMIT 12
    `
        )
        .all(task.space_id, task.space_id, new Date(slot.getTime() - hourMs).toISOString(), nextDay) as {
        id: number;
        content: string;
        remind_at: string;
        created_at: string | null;
    }[];
    const openTasks = listTasks(task.space_id, 'active')
        .filter((entry) => entry.created_by !== 'system' && !isFollowupTask(entry))
        .map((entry) => {
            const deadline = getDeadline(entry);
            const phase = deadline && deadline <= nextDay ? (deadline <= slotIso ? 'due' : 'upcoming') : 'open';
            return { id: entry.id, title: entry.title, deadline, phase };
        })
        .sort((left, right) => left.id.localeCompare(right.id));
    const memories = db
        .prepare(
            `
        SELECT id, content, updated_at FROM memory_entries
        WHERE scope_type = 'space' AND scope_id = ? AND (space_bound_id IS NULL OR space_bound_id = ?)
        ORDER BY updated_at DESC, id LIMIT 8
    `
        )
        .all(task.space_id, task.space_id) as { id: string; content: string; updated_at: string }[];
    const requests = db
        .prepare(
            `
        SELECT id, user_request, status FROM skill_requests
        WHERE space_id = ? AND status IN ('pending', 'in_progress')
        ORDER BY id DESC LIMIT 8
    `
        )
        .all(task.space_id) as { id: number; user_request: string | null; status: string }[];
    const workHash = createHash('sha256')
        .update(JSON.stringify([todos, openTasks, memories, requests]))
        .digest('hex');
    const work = [
        ...openTasks.map((entry) => ({
            ref: `task:${entry.id}`,
            description: `${entry.phase.toUpperCase()} ${formatSignal(entry.title)}${entry.deadline ? ` (deadline ${entry.deadline})` : ''}`,
        })),
        ...todos.map((row) => ({ ref: `todo:${row.id}`, description: `Open todo: ${formatSignal(row.task)}` })),
        ...requests.map((row) => ({
            ref: `atelier:${row.id}`,
            description: `Open Atelier request (${row.status}): ${formatSignal(row.user_request ?? '')}`,
        })),
        ...memories.map((row) => ({
            ref: `memory:${row.id}`,
            description: `Space memory: ${formatSignal(row.content)}`,
        })),
    ];
    const workVersions = Object.fromEntries(
        work.map(({ ref, description }) => [ref, createHash('sha256').update(description).digest('hex').slice(0, 16)])
    );
    // Old receipts have only the aggregate hash. Seed per-record versions on the first new slot.
    const changedWork = previous?.workVersions
        ? work.filter(({ ref }) => previous.workVersions?.[ref] !== workVersions[ref])
        : workHash !== previous?.workHash
          ? work
          : [];
    const upcoming = reminders.filter((row) => row.remind_at > slotIso);
    const previousHorizon = previousReview
        ? new Date(new Date(previousReview.slot).getTime() + 24 * hourMs).toISOString()
        : '';
    const newlyUpcoming = upcoming.filter(
        (row) => row.remind_at > previousHorizon || (row.created_at ?? '') > (previousReview?.slot ?? '')
    );
    return {
        state: { messageRow: recent.at(-1)?.rowid ?? previous?.messageRow ?? 0, workHash, workVersions },
        candidates: [...newMessages, ...changedWork, ...newlyUpcoming.map(reminderSignal)],
        context: [...work, ...reminders.map(reminderSignal)],
    };
}

function reminderSignal(row: { id: number; content: string; remind_at: string }): Signal {
    return {
        ref: `reminder:${row.id}:${row.remind_at}`,
        description: `Scheduled reminder at ${row.remind_at}: ${formatSignal(row.content)}. The reminder handler owns delivery; do not repeat it.`,
    };
}

function writeReview(task: Task, key: string, localSlot: string, details: ReviewDetails): void {
    getDb()
        .prepare(
            `
        INSERT INTO timeline_events (id, space_id, day, happened_at, type, ref_type, ref_id, summary, details_json, created_at)
        VALUES (?, ?, ?, ?, ?, 'task', ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET summary = excluded.summary, details_json = excluded.details_json
    `
        )
        .run(
            key,
            task.space_id,
            localSlot.slice(0, 10),
            details.slot,
            reviewType,
            task.id,
            `Scheduled heartbeat: ${details.outcome}`,
            JSON.stringify(details),
            new Date().toISOString()
        );
}

function recordReviewResult(task: Task, started: Date, outcome: string, error: string | null = null): void {
    const finishedAt = new Date().toISOString();
    if (!error && (!outcome.startsWith('skipped:') || outcome === 'skipped:unchanged')) {
        updateTaskLastRun(task.id, finishedAt);
    }
    recordTaskRun({
        task_id: task.id,
        started_at: started.toISOString(),
        finished_at: finishedAt,
        status: error ? 'failed' : 'success',
        result: outcome,
        error,
        duration_ms: Date.now() - started.getTime(),
    });
}

/**
 * A review writes its receipt before the model runs. Recover the audit state
 * after a process died while the outbox may already own the message.
 */
function recoverInterruptedReviews(task: Task, started: Date): void {
    const db = getDb();
    const unfinished = db
        .prepare(
            `
        SELECT id, day, details_json FROM timeline_events
        WHERE space_id = ? AND type = ? AND json_extract(details_json, '$.outcome') = 'reviewing'
    `
        )
        .all(task.space_id, reviewType) as (ReviewRow & { day: string })[];

    for (const row of unfinished) {
        const receipt = JSON.parse(row.details_json) as ReviewDetails;
        const queued = getInitiativeDeliveries(task.space_id, row.id).length > 0;
        const outcome = queued ? 'queued:recovered' : 'skipped:interrupted';
        db.transaction(() => {
            writeReview(task, row.id, row.day, { ...receipt, state: queued ? receipt.state : undefined, outcome });
            recordReviewResult(task, started, outcome);
        })();
    }
}

export async function runScheduledInitiative(
    task: Task,
    slot: Date,
    getDeadline: (task: Task) => string | null,
    schedule?: ScheduledInitiativeRule
): Promise<void> {
    const space = getSpace(task.space_id);
    const started = new Date();
    if (Number.isNaN(slot.getTime()) || slot > started || !space?.external_ref || !space.channel) return;
    const slotIso = slot.toISOString();
    const timeZone = schedule?.timeZone || resolveSpacePreferences(space.id).timeZone;
    const localSlot = localSlotKey(slot, timeZone);
    const key = `heartbeat:${space.id}:${timeZone}:${localSlot}`;
    const rule = formatSignal(schedule?.rule || `daily_initiative schedule at ${localSlot}`);
    const existing = getReview(space.id, key);
    if (existing) {
        const review = startSpaceReview(space.id);
        if (!review) return;
        try {
            recoverInterruptedReviews(task, started);
        } finally {
            review.finish();
        }
        return;
    }

    const record = (outcome: string, details?: Omit<ReviewDetails, 'slot' | 'outcome'>, error?: string) => {
        getDb().transaction(() => {
            writeReview(task, key, localSlot, { ...details, slot: slotIso, outcome, rule, timeZone });
            recordReviewResult(task, started, outcome, error);
        })();
    };

    if (started.getTime() - slot.getTime() >= 60_000) {
        record('skipped:stale-slot');
        return;
    }
    if (!allowsHeartbeatReview(space.id, task.id)) {
        record('skipped:space-policy');
        return;
    }

    const review = startSpaceReview(space.id);
    if (!review) {
        record('skipped:busy');
        return;
    }
    let details: Omit<ReviewDetails, 'slot' | 'outcome'> | undefined;
    try {
        recoverInterruptedReviews(task, started);
        const previous = readPreviousState(space.id);
        const collected = collectReviewSignals(task, slot, previous, getDeadline);
        const { state } = collected;
        const owned = listFollowupOwnedSignals(space.id, slot);
        const available = (signal: Signal) => !owned.has(signal.ref);
        const context = collected.context.filter(available);
        const { candidates, investigation } = prepareHeartbeatState(
            space.id,
            slot,
            previous?.state,
            collected.candidates.filter(available),
            context,
            state,
            owned
        );
        if (!candidates.length) {
            record('skipped:unchanged', { state });
            return;
        }
        writeReview(task, key, localSlot, { slot: slotIso, outcome: 'reviewing', rule, timeZone });
        const model = resolveHeartbeatModel(space.id);
        details = { model };
        const aim = heartbeatAim(task);
        const updates = recentHeartbeatUpdates(space.id, slot);
        const step = await chooseHeartbeatStep({
            spaceId: space.id,
            ...model,
            slot,
            rule,
            prompt: aim,
            candidates,
            context,
            previous: { notepad: state.notepad, investigation, updates },
        });
        const signal = candidates.find((item) => item.ref === step.signalRef);
        if (!signal) throw new Error('Heartbeat selected an unavailable signal.');
        details = { model, reasonRef: signal.ref, step: step.type };
        if (review.interrupted()) {
            record('suppressed:foreground-turn', details);
            return;
        }
        const result = await applyHeartbeatStep(step, {
            queue: async (text, type) => {
                // Recovery needs the selected source and post-delivery cursor if the
                // process exits after the durable send but before recording its outcome.
                rememberHeartbeatStep(state, step);
                writeReview(task, key, localSlot, {
                    ...details,
                    state,
                    rule,
                    timeZone,
                    slot: slotIso,
                    outcome: 'reviewing',
                });
                return queueHeartbeatMessage({
                    spaceId: space.id,
                    taskId: task.id,
                    key,
                    aim,
                    signal,
                    context,
                    updates,
                    rule,
                    type,
                    text,
                    interrupted: review.interrupted,
                });
            },
            investigate: (ref) =>
                state.pending?.find((item) => item.ref === ref)?.investigated ??
                investigateHeartbeatSignal(space.id, ref),
        });
        if (
            result.status === 'failed' ||
            (result.status === 'suppressed' && ['foreground-turn', 'space-policy'].includes(result.reason))
        ) {
            record(
                `${result.status}:${result.reason}`,
                details,
                result.status === 'failed' ? result.reason : undefined
            );
            return;
        }
        if (step.type !== 'ACT' && step.type !== 'ASK') {
            rememberHeartbeatStep(state, step, result.status === 'investigated' ? result.evidence : undefined);
        }
        record(result.status === 'suppressed' ? `suppressed:${result.reason}` : result.status, {
            ...details,
            state,
            ...(result.status === 'investigated' ? { evidence: result.evidence } : {}),
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const outcome = getInitiativeDeliveries(space.id, key).length > 0 ? 'queued:recovered' : 'failed:review';
        if (outcome === 'failed:review') {
            record(outcome, details, reason);
        } else {
            const claimed = getReview(space.id, key);
            record(outcome, claimed ? (JSON.parse(claimed.details_json) as ReviewDetails) : details);
        }
    } finally {
        review.finish();
    }
}
