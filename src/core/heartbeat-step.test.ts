import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logTokenUsage } from '../db';
import { logWarn } from '../utils/logging';
import { HeartbeatDecisionError, runHeartbeatDecision } from './heartbeat-decisions';
import { applyHeartbeatStep, chooseHeartbeatStep } from './heartbeat-step';
import { guardLLMCall } from './healthcheck';
import { generateLLM } from './llm-gateway';

vi.mock('../db', () => ({ logTokenUsage: vi.fn() }));
vi.mock('../utils/logging', () => ({ logWarn: vi.fn() }));
vi.mock('./heartbeat-decisions', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./heartbeat-decisions')>()),
    runHeartbeatDecision: vi.fn(),
}));
vi.mock('./llm-gateway', () => ({ generateLLM: vi.fn() }));
vi.mock('./healthcheck', () => ({ guardLLMCall: vi.fn() }));

const signal = { ref: 'task:entry', description: 'Open draft for review' };
const reminder = { ref: 'reminder:entry', description: 'Reminder that already has delivery scheduled' };
const input = {
    spaceId: 'space-1',
    model: 'heartbeat-model',
    provider: 'openrouter' as const,
    slot: new Date('2026-12-03T11:00:00Z'),
    rule: 'Daily review',
    prompt: 'Check pending work',
    candidates: [signal, reminder],
    context: [{ ref: 'task:context-only', description: 'Previously seen work' }],
};
const proposal = { signalRef: signal.ref, reason: 'One open question about the draft.' };
const decisionUsage = {
    model: 'resolved-decision-model',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0.001 },
};

function respondWith(...proposals: Record<string, unknown>[]) {
    vi.mocked(generateLLM).mockResolvedValue({
        text: '',
        toolCalls: proposals.map((args, index) => ({ id: String(index), name: 'propose_heartbeat_step', args })),
        usage: { inputTokens: 10, outputTokens: 10 },
        message: { role: 'assistant', content: '' },
        sources: [],
    });
}

function effects() {
    return {
        queue: vi.fn(async () => ({ status: 'queued' as const, outboxId: 'message-1' })),
        investigate: vi.fn(() => signal),
    };
}

beforeEach(() => {
    vi.resetAllMocks();
});

describe('scheduled heartbeat steps', () => {
    it('uses the given route for one schema-backed decision, then queues the observed ACT', async () => {
        const note = { sourceRef: signal.ref, text: 'Check the review deadline tomorrow.' };
        respondWith({ ...proposal, type: 'ACT', text: 'The draft is open for review.', notepad: note });
        const step = await chooseHeartbeatStep(input);
        const runtime = effects();
        expect(step).toEqual({ ...proposal, type: 'ACT', text: 'The draft is open for review.', notepad: note });
        expect(generateLLM).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                model: input.model,
                provider: input.provider,
                tools: [
                    expect.objectContaining({
                        name: 'propose_heartbeat_step',
                        parameters: expect.objectContaining({ additionalProperties: false }),
                    }),
                ],
            })
        );
        expect(await applyHeartbeatStep(step, runtime)).toEqual({ status: 'queued', outboxId: 'message-1' });
        expect(logTokenUsage).toHaveBeenCalledExactlyOnceWith(input.model, 10, 10, input.spaceId, undefined);
        expect(runtime.queue).toHaveBeenCalledExactlyOnceWith('The draft is open for review.', 'ACT');
        expect(runtime.investigate).not.toHaveBeenCalled();
    });

    it('queues an explicit question and preserves the actual delivery failure', async () => {
        respondWith({ ...proposal, type: 'ASK', text: 'When is the review due?' });
        const runtime = { ...effects(), queue: vi.fn(async () => ({ status: 'failed' as const, reason: 'rejected' })) };
        expect(await applyHeartbeatStep(await chooseHeartbeatStep(input), runtime)).toEqual({
            status: 'failed',
            reason: 'rejected',
        });
        expect(runtime.queue).toHaveBeenCalledExactlyOnceWith('When is the review due?', 'ASK');
    });

    it('returns one observation for INVESTIGATE, using the validated signal reference', async () => {
        respondWith({ ...proposal, type: 'INVESTIGATE' });
        const runtime = effects();
        expect(await applyHeartbeatStep(await chooseHeartbeatStep(input), runtime)).toEqual({
            status: 'investigated',
            evidence: signal,
        });
        expect(runtime.investigate).toHaveBeenCalledExactlyOnceWith(signal.ref);
        expect(runtime.queue).not.toHaveBeenCalled();
        expect(generateLLM).toHaveBeenCalledTimes(1);
    });

    it.each([
        [
            { type: 'WAIT', wakeAt: '2026-12-04T11:00:00Z' },
            { status: 'waiting', until: { at: '2026-12-04T11:00:00.000Z' } },
        ],
        [
            { type: 'WAIT', wakeEvent: 'scoped-signal-changed' },
            { status: 'waiting', until: { event: 'scoped-signal-changed' } },
        ],
        [{ type: 'FINISH' }, { status: 'finished' }],
    ])('records %j without delivering or reading a record', async (fields, outcome) => {
        respondWith({ ...proposal, ...fields });
        const runtime = effects();
        expect(await applyHeartbeatStep(await chooseHeartbeatStep(input), runtime)).toEqual(outcome);
        expect(runtime.queue).not.toHaveBeenCalled();
        expect(runtime.investigate).not.toHaveBeenCalled();
    });

    it.each([
        { type: 'FINISH', signalRef: 'task:context-only' },
        { type: 'FINISH', signalRef: 'task:another-space' },
        { type: 'FINISH', text: 'Attempt to send output while finishing.' },
        { type: 'FINISH', taskStatus: 'done' },
        { type: 'INVESTIGATE', query: 'Read an arbitrary query.' },
        { type: 'ACT', text: 'The reminder is due.', signalRef: reminder.ref },
        { type: 'ACT', text: '[NO_SEND]' },
        { type: 'ASK', text: 'A statement.' },
        { type: 'WAIT' },
        { type: 'WAIT', wakeAt: '2026-12-03T10:00:00Z' },
        { type: 'WAIT', wakeAt: '2027-02-31T11:00:00Z' },
        { type: 'WAIT', wakeAt: '2026-12-04T11:00:00Z', wakeEvent: 'scoped-signal-changed' },
        { type: 'FINISH', notepad: { sourceRef: reminder.ref, text: 'Unrelated note.' } },
    ])('rejects invalid proposal %j with no retries', async (fields) => {
        respondWith({ ...proposal, ...fields });
        await expect(chooseHeartbeatStep(input)).rejects.toThrow('invalid step proposal');
        expect(generateLLM).toHaveBeenCalledTimes(1);
    });

    it('rejects zero or multiple response calls', async () => {
        respondWith();
        await expect(chooseHeartbeatStep(input)).rejects.toThrow('invalid step proposal');
        respondWith({ ...proposal, type: 'FINISH' }, { ...proposal, type: 'FINISH' });
        await expect(chooseHeartbeatStep(input)).rejects.toThrow('invalid step proposal');
        expect(generateLLM).toHaveBeenCalledTimes(2);
    });

    it('passes all permitted steps to the decision-only route without a chat call', async () => {
        vi.mocked(runHeartbeatDecision).mockResolvedValue({ ...decisionUsage, step: 'ASK', signalRef: signal.ref });
        const step = await chooseHeartbeatStep({ ...input, protocol: 'decisions' });
        const runtime = effects();
        expect(step).toMatchObject({ type: 'ASK', signalRef: signal.ref });
        expect(runHeartbeatDecision).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                model: input.model,
                candidates: expect.arrayContaining(
                    ['ACT', 'INVESTIGATE', 'ASK', 'WAIT', 'FINISH'].map((type) =>
                        expect.objectContaining({ step: type, signalRef: signal.ref })
                    )
                ),
            })
        );
        expect(await applyHeartbeatStep(step, runtime)).toMatchObject({ status: 'queued' });
        expect(runtime.queue).toHaveBeenCalledExactlyOnceWith(undefined, 'ASK');
        expect(logTokenUsage).toHaveBeenCalledExactlyOnceWith(decisionUsage.model, 10, 10, input.spaceId, 0.001);
        expect(generateLLM).not.toHaveBeenCalled();
    });

    it('preserves signal provenance and blocks an unavailable decision-only pair', async () => {
        vi.mocked(runHeartbeatDecision).mockResolvedValue({ ...decisionUsage, step: 'ACT', signalRef: reminder.ref });
        await expect(chooseHeartbeatStep({ ...input, protocol: 'decisions' })).rejects.toThrow('invalid step');
        expect(generateLLM).not.toHaveBeenCalled();
    });

    it('records billed refusals while propagating the decision error', async () => {
        const error = new HeartbeatDecisionError('Provider refused the decision', decisionUsage);
        vi.mocked(runHeartbeatDecision).mockRejectedValue(error);
        await expect(chooseHeartbeatStep({ ...input, protocol: 'decisions' })).rejects.toBe(error);
        expect(logTokenUsage).toHaveBeenCalledExactlyOnceWith(decisionUsage.model, 10, 10, input.spaceId, 0.001);
    });

    it('records usage before rejecting an invalid chat proposal', async () => {
        respondWith({ ...proposal, type: 'FINISH', taskStatus: 'done' });
        await expect(chooseHeartbeatStep(input)).rejects.toThrow('invalid step proposal');
        expect(logTokenUsage).toHaveBeenCalledExactlyOnceWith(input.model, 10, 10, input.spaceId, undefined);
    });

    it('can select a valid step when the usage database rejects the write', async () => {
        vi.mocked(logTokenUsage).mockImplementation(() => {
            throw new Error('Database connection lost.');
        });
        respondWith({ ...proposal, type: 'FINISH' });
        await expect(chooseHeartbeatStep(input)).resolves.toMatchObject({ type: 'FINISH' });
        expect(logWarn).toHaveBeenCalledExactlyOnceWith('HEARTBEAT', 'token_usage_write_failed');
    });

    it.each(['chat', 'decisions'] as const)('checks the runtime budget before a %s decision', async (protocol) => {
        vi.mocked(guardLLMCall).mockReturnValue('Model budget exhausted.');
        await expect(chooseHeartbeatStep({ ...input, protocol })).rejects.toThrow('Model budget exhausted.');
        expect(runHeartbeatDecision).not.toHaveBeenCalled();
        expect(generateLLM).not.toHaveBeenCalled();
        expect(logTokenUsage).not.toHaveBeenCalled();
    });
});
