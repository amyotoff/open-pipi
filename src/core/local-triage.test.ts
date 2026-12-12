import { beforeEach, describe, expect, it, vi } from 'vitest';

const classifyWithOllama = vi.fn();
vi.mock('./ollama', () => ({ classifyWithOllama }));
vi.mock('../config', () => ({ PIPI_LOCAL_ROUTING_ENABLED: true }));

beforeEach(() => classifyWithOllama.mockReset());

describe('core/local-triage', () => {
    it('routes obvious social messages without a model call', async () => {
        const { classifyMessageRoute } = await import('./local-triage');
        await expect(classifyMessageRoute('Спасибо!')).resolves.toEqual({ route: 'simple', source: 'rule_simple' });
        expect(classifyWithOllama).not.toHaveBeenCalled();
    });

    it('routes tool-shaped requests to the strong model without a local call', async () => {
        const { classifyMessageRoute } = await import('./local-triage');
        await expect(classifyMessageRoute('Сравни эти документы')).resolves.toEqual({
            route: 'complex',
            source: 'rule_complex',
        });
        expect(classifyWithOllama).not.toHaveBeenCalled();
    });

    it('routes smart-home commands to the tool-capable model', async () => {
        const { classifyMessageRoute } = await import('./local-triage');

        await expect(classifyMessageRoute('Выключи лампу в спальне')).resolves.toEqual({
            route: 'complex',
            source: 'rule_complex',
        });
        await expect(classifyMessageRoute('Set the kitchen brightness to 40%')).resolves.toEqual({
            route: 'complex',
            source: 'rule_complex',
        });
        expect(classifyWithOllama).not.toHaveBeenCalled();
    });

    it.each([
        'Hello, turn off the desk light',
        'Thanks, schedule a meeting',
        'Привет, гаси свет в мастерской',
        'Сделай свет в зале 35%',
        'Hi, lower the brightness',
    ])('does not discard a tool request after a greeting: %s', async (text) => {
        const { classifyMessageRoute } = await import('./local-triage');
        await expect(classifyMessageRoute(text)).resolves.toEqual({ route: 'complex', source: 'rule_complex' });
        expect(classifyWithOllama).not.toHaveBeenCalled();
    });

    it.each([
        ['Turn the lamp off in 5 minutes', true],
        ['Turn it off in ten minutes', true],
        ['Выключи через минуту', true],
        ['If the window opens, switch off the light', true],
        ['Когда стемнеет, включи лампу', true],
        ['Как станет темно, включи свет', true],
        ['Завтра в 7 включи лампу', true],
        ['Сделай свет в зале 35%', false],
        ['Turn the light on now', false],
        ['Schedule a call tomorrow', false],
    ] as const)('checks the requested timing of %s', async (text, deferred) => {
        const { isDeferredDeviceRequest } = await import('./local-triage');
        expect(isDeferredDeviceRequest(text)).toBe(deferred);
    });

    it('uses local semantic triage and defaults safely to complex', async () => {
        const { classifyMessageRoute } = await import('./local-triage');
        classifyWithOllama.mockResolvedValueOnce('SIMPLE');
        await expect(classifyMessageRoute('Любопытная мысль')).resolves.toEqual({ route: 'simple', source: 'ollama' });

        classifyWithOllama.mockResolvedValueOnce('SIMPLE or COMPLEX');
        expect((await classifyMessageRoute('Uncertain')).route).toBe('complex');
        classifyWithOllama.mockResolvedValueOnce(null);
        await expect(classifyMessageRoute('Неочевидная просьба')).resolves.toEqual({
            route: 'complex',
            source: 'safe_fallback',
        });
    });

    it('joins a group only on an explicit local YES', async () => {
        const { shouldJoinGroupConversation } = await import('./local-triage');
        classifyWithOllama.mockResolvedValueOnce('YES or NO');
        await expect(shouldJoinGroupConversation('hello')).resolves.toBe(false);
        classifyWithOllama.mockResolvedValueOnce('NO');
        await expect(shouldJoinGroupConversation('ок')).resolves.toBe(false);
        classifyWithOllama.mockResolvedValueOnce('YES');
        await expect(shouldJoinGroupConversation('The deadline moved but the plan is stale')).resolves.toBe(true);
    });
});
