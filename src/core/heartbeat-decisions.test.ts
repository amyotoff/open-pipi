import { afterEach, describe, expect, it, vi } from 'vitest';
import { HeartbeatDecisionError, runHeartbeatDecision, type HeartbeatDecisionCandidate } from './heartbeat-decisions';

const candidates: HeartbeatDecisionCandidate[] = [
    { step: 'ACT', signalRef: 'task:release', description: 'Queue an update about a new blocker.' },
    { step: 'ASK', signalRef: 'task:review', description: 'Ask the owner to resolve a missing approval.' },
    { step: 'WAIT', signalRef: 'task:release', description: 'Wait for the test run already in progress.' },
    { step: 'INVESTIGATE', signalRef: 'task:review', description: 'Read the review receipt.' },
    { step: 'FINISH', signalRef: 'task:review', description: 'End a review when no useful work remains.' },
];
const input = {
    model: 'baseten/bison-1',
    apiKey: 'fixture-key',
    state: 'Release tests are running. The review receipt is available.',
    candidates,
};
const usage = {
    input_tokens: 372,
    output_tokens: 0,
    cost: 0.0000372,
    input_tokens_details: { cached_tokens: 12 },
};

function decisionsResponse(model: string, answer: unknown): Response {
    return Response.json({ model, answers: { next_step: answer }, usage });
}

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe('OpenRouter heartbeat decisions transport', () => {
    it.each([
        ['baseten/bison-1', 'baseten/bison-1-20261120', 0],
        ['liquid/d1.3-ultra', 'liquid/d1.3-ultra-20261130', 1],
        ['typesafe/jev-1.14', 'typesafe/jev-1.14-20261014', 2],
    ])('submits one native choice and decodes the step and signal for %s', async (model, servedModel, selected) => {
        const option = `candidate_${selected}`;
        const stub = vi.fn(async (url: string, init: RequestInit) => {
            const request = new Request(url, init);
            expect(request.url).toBe('https://openrouter.ai/api/alpha/decisions');
            expect(request.method).toBe('POST');
            expect(request.headers.get('authorization')).toBe('Bearer fixture-key');
            expect(request.headers.get('content-type')).toBe('application/json');
            expect(request.redirect).toBe('error');
            expect(await request.json()).toEqual({
                model,
                state: input.state,
                questions: {
                    next_step: {
                        type: 'choice',
                        instructions: expect.stringContaining('Only ask for missing owner input.'),
                        criteria: Object.fromEntries(
                            candidates.map(({ step, signalRef, description }, index) => [
                                `candidate_${index}`,
                                `${step} for signal [${signalRef}]. ${description}`,
                            ])
                        ),
                    },
                },
            });
            return decisionsResponse(servedModel, {
                type: 'choice',
                choice: option,
                probabilities: { [option]: 0.9 },
                confidence: 0.8,
            });
        });
        vi.stubGlobal('fetch', stub);
        vi.stubEnv('OPENROUTER_API_KEY', '  fixture-key\n');
        const { step, signalRef } = candidates[selected];

        await expect(
            runHeartbeatDecision({
                ...input,
                apiKey: undefined,
                model,
                instructions: 'Only ask for missing owner input.',
            })
        ).resolves.toEqual({
            step,
            signalRef,
            model: servedModel,
            confidence: 0.8,
            usage: { inputTokens: 372, outputTokens: 0, totalTokens: 372, costUsd: 0.0000372, cachedInputTokens: 12 },
        });
        expect(stub).toHaveBeenCalledTimes(1);
    });

    it('can select the last pairing of all five steps with twelve signals in a single request', async () => {
        const options = Array.from({ length: 12 }, (_, index) =>
            candidates.map((candidate) => ({ ...candidate, signalRef: `task:${index}` }))
        ).flat();
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const body = JSON.parse(String(init.body));
            expect(Object.keys(body.questions.next_step.criteria)).toHaveLength(60);
            return decisionsResponse(input.model, { type: 'choice', choice: 'candidate_59' });
        });

        await expect(runHeartbeatDecision({ ...input, candidates: options })).resolves.toMatchObject({
            step: 'FINISH',
            signalRef: 'task:11',
        });
    });

    it('fails closed without credentials and never calls fetch', async () => {
        const fetchStub = vi.fn();
        vi.stubGlobal('fetch', fetchStub);
        vi.stubEnv('OPENROUTER_API_KEY', ' ');

        await expect(runHeartbeatDecision({ ...input, apiKey: undefined })).rejects.toThrow('OPENROUTER_API_KEY');
        expect(fetchStub).not.toHaveBeenCalled();
    });

    it.each([
        { type: 'refusal', message: 'UPSTREAM DETAILS' },
        { type: 'choice', choice: 'candidate_30' },
        { type: 'choice', choice: '__proto__' },
        { type: 'choice', choice: 'task:release' },
        { type: 'noul', choice: 'candidate_0' },
        { choice: 'candidate_0' },
    ])('rejects invalid answers but preserves their billing metadata (%j)', async (answer) => {
        vi.stubGlobal('fetch', async () => decisionsResponse(input.model, answer));

        await expect(runHeartbeatDecision(input)).rejects.toMatchObject({
            name: 'HeartbeatDecisionError',
            message: expect.not.stringContaining('UPSTREAM DETAILS'),
            accounting: { model: input.model, usage: { inputTokens: 372, outputTokens: 0, costUsd: 0.0000372 } },
        });
    });

    it('rejects chat or unusable accounting even on HTTP success', async () => {
        const fetchStub = vi.fn();
        fetchStub.mockResolvedValueOnce(Response.json({ model: input.model, choices: [] }));
        fetchStub.mockResolvedValueOnce(
            Response.json({
                model: input.model,
                answers: { next_step: { type: 'choice', choice: 'candidate_0' } },
                usage: { input_tokens: -1, output_tokens: 0 },
            })
        );
        vi.stubGlobal('fetch', fetchStub);

        await expect(runHeartbeatDecision(input)).rejects.toThrow('invalid heartbeat decision response');
        await expect(runHeartbeatDecision(input)).rejects.toThrow('invalid heartbeat decision response');
    });

    it('keeps network errors and HTTP bodies out of the error object', async () => {
        const fetchStub = vi.fn();
        fetchStub.mockRejectedValueOnce(new Error('UPSTREAM DETAILS'));
        fetchStub.mockResolvedValueOnce(new Response('UPSTREAM DETAILS', { status: 401 }));
        vi.stubGlobal('fetch', fetchStub);

        await expect(runHeartbeatDecision(input)).rejects.toThrow(HeartbeatDecisionError);
        await expect(runHeartbeatDecision(input)).rejects.toMatchObject({
            message: 'OpenRouter heartbeat decision request failed (HTTP 401).',
        });
    });
});
