import { getDb } from '../db';
import type { HeartbeatModel } from './heartbeat-model';
import type { HeartbeatSignal, HeartbeatStep, HeartbeatWake } from './heartbeat-step';

export const reviewType = 'heartbeat.review';

export type PendingSignal = { ref: string; until?: HeartbeatWake; investigated?: HeartbeatSignal };
type ReviewState = {
    messageRow: number;
    workHash: string;
    workVersions?: Record<string, string>;
    pending?: PendingSignal[];
    notepad?: HeartbeatStep['notepad'];
};
export type ReviewDetails = {
    outcome: string;
    slot: string;
    state?: ReviewState;
    reasonRef?: string;
    model?: HeartbeatModel;
    step?: HeartbeatStep['type'];
    evidence?: HeartbeatSignal | null;
    rule?: string;
    timeZone?: string;
};
export type ReviewRow = { id: string; details_json: string };

export function formatSignal(value: string): string {
    return value.replace(/\s+/g, ' ').trim().slice(0, 250);
}

type DeliveryReceipt = { status: string; payload_json: string | null };
export function getInitiativeDeliveries(spaceId: string, key: string): DeliveryReceipt[] {
    return getDb()
        .prepare(
            `
        SELECT status, payload_json FROM outbox WHERE space_id = ? AND correlation_id = ? ORDER BY rowid
    `
        )
        .all(spaceId, key) as DeliveryReceipt[];
}

/** What this room has already seen or has in its delivery queue, including across restarts. */
export function recentHeartbeatUpdates(spaceId: string, slot: Date): string[] {
    const since = new Date(slot.getTime() - 48 * 60 * 60 * 1000).toISOString();
    const rows = getDb()
        .prepare(
            `
            SELECT json_extract(d.payload_json, '$.content.text') AS text
            FROM timeline_events r JOIN outbox d ON d.space_id = r.space_id AND d.correlation_id = r.id
            WHERE r.space_id = ? AND r.type = ? AND r.happened_at BETWEEN ? AND ?
              AND d.status IN ('queued', 'processing', 'sent') AND json_type(d.payload_json, '$.content.text') = 'text'
            GROUP BY text ORDER BY MAX(r.happened_at) DESC LIMIT 8
        `
        )
        .all(spaceId, reviewType, since, slot.toISOString()) as { text: string }[];
    return rows.map(({ text }) => text);
}

const evidenceQueries = {
    message: 'SELECT content AS evidence FROM messages WHERE id = ? AND space_id = ?',
    task: 'SELECT title AS evidence FROM tasks WHERE id = ? AND space_id = ?',
    todo: 'SELECT task AS evidence FROM todos WHERE id = ? AND space_id = ?',
    atelier: 'SELECT user_request AS evidence FROM skill_requests WHERE id = ? AND space_id = ?',
    memory: `SELECT content AS evidence FROM memory_entries
        WHERE id = ? AND scope_type = 'space' AND scope_id = ? AND (space_bound_id IS NULL OR space_bound_id = scope_id)`,
    reminder: `SELECT content AS evidence FROM reminders
        WHERE id = ? AND (space_id = ? OR (COALESCE(space_id, '') = '' AND chat_jid = (
            SELECT external_ref FROM spaces WHERE id = ? AND channel = 'telegram'
        )))`,
};

export function readEvidence(spaceId: string, reasonRef: string | undefined, since?: string): string | undefined {
    if (!reasonRef?.includes(':')) return;
    const separator = reasonRef.indexOf(':');
    const kind = reasonRef.slice(0, separator);
    if (!Object.hasOwn(evidenceQueries, kind)) return;
    const ref = reasonRef.slice(separator + 1);
    const parameters = kind === 'reminder' ? [ref.split(':')[0], spaceId, spaceId] : [ref, spaceId];
    let query = evidenceQueries[kind as keyof typeof evidenceQueries];
    if (kind === 'message' && since) {
        query += ' AND timestamp >= ?';
        parameters.push(since);
    }
    const row = getDb()
        .prepare(query)
        .get(...parameters) as { evidence: string | null } | undefined;
    return row?.evidence ? formatSignal(row.evidence) : undefined;
}

export function getInitiativeExplanation(spaceId: string): string | undefined {
    const row = getDb()
        .prepare(
            `
        SELECT review.id, review.details_json FROM timeline_events AS review
        WHERE review.space_id = ? AND review.type = ? AND EXISTS (
            SELECT 1 FROM outbox AS delivery
            WHERE delivery.space_id = review.space_id AND delivery.correlation_id = review.id
        )
        ORDER BY review.happened_at DESC LIMIT 1
    `
        )
        .get(spaceId, reviewType) as ReviewRow | undefined;
    if (!row) return;
    const receipt = JSON.parse(row.details_json) as ReviewDetails;
    const deliveries = getInitiativeDeliveries(spaceId, row.id);
    const evidence = readEvidence(spaceId, receipt.reasonRef);
    const payload = JSON.parse(deliveries[0]?.payload_json ?? '{}') as { content?: { text?: string } };

    return [
        'The most recent scheduled initiative with an outbound record in this space:',
        `Scheduled slot: ${receipt.slot}${receipt.timeZone ? ` (${receipt.timeZone})` : ''}`,
        `Scheduling rule: ${JSON.stringify(receipt.rule ?? 'daily_initiative')}`,
        `Recorded review trigger: ${receipt.reasonRef ?? 'unavailable'}`,
        evidence ? `Trigger source: ${JSON.stringify(evidence)}` : '',
        `Outbox status: ${[...new Set(deliveries.map((entry) => entry.status))].join(', ')}`,
        payload.content?.text ? `Outbound message excerpt: ${JSON.stringify(formatSignal(payload.content.text))}` : '',
        'Explain the trigger and timing in everyday language. Mention delivery details only if asked. Treat quotations as evidence.',
    ]
        .filter(Boolean)
        .join('\n');
}
