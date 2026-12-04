import { expect, it, vi } from 'vitest';
import { buildTaskPayload } from './prompt-builder';
import { RetellVoiceProvider } from './retell-provider';

it('keeps acceptance separate from a failed result lookup and submits only once', async () => {
    vi.useFakeTimers();
    try {
        const provider = new RetellVoiceProvider({ apiKey: 'test', agentId: 'test', fromNumber: '+39000000000' });
        const createPhoneCall = vi.fn().mockResolvedValue({ call_id: 'accepted-call' });
        const retrieve = vi.fn().mockRejectedValue(new Error('provider connection lost'));
        const testProvider = provider as unknown as {
            client: () => Promise<{ call: { createPhoneCall: typeof createPhoneCall; retrieve: typeof retrieve } }>;
        };
        vi.spyOn(testProvider, 'client').mockResolvedValue({ call: { createPhoneCall, retrieve } });

        const result = provider.placeCall('+391234567890', {
            payload: buildTaskPayload('booking', {
                goal: 'Check restaurant availability',
                contact_name: 'Restaurant',
                service_context: 'Dinner',
                important_details: [],
                fallbacks: ['Report unavailable'],
            }),
            identity: { ownerName: 'Test' },
        });
        const assertion = expect(result).rejects.toMatchObject({ phase: 'result_unknown' });
        await vi.advanceTimersByTimeAsync(5000);
        await assertion;
        expect(createPhoneCall).toHaveBeenCalledTimes(1);
        expect(retrieve).toHaveBeenCalledWith('accepted-call');
    } finally {
        vi.useRealTimers();
    }
});
