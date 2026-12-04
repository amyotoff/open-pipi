import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSpace } from '../db';
import { configureHeartbeatModel, describeHeartbeatModel, resolveHeartbeatModel } from './heartbeat-model';

vi.mock('../db', () => ({ getSpace: vi.fn() }));

const getSpaceMock = vi.mocked(getSpace);
const keys = { OPENROUTER_API_KEY: 'test-router', GEMINI_API_KEY: 'test-gemini' };

function setSpaceModel(model: unknown) {
    getSpaceMock.mockImplementation((spaceId) =>
        spaceId === 'work'
            ? ({ policy_json: JSON.stringify({ heartbeat_model: model }) } as ReturnType<typeof getSpace>)
            : undefined
    );
}

describe('heartbeat routes', () => {
    beforeEach(() => getSpaceMock.mockReset());

    it('inherits the tools route and its existing library defaults', () => {
        expect(resolveHeartbeatModel('work', keys)).toEqual({
            provider: 'gemini',
            model: 'gemini-2.5-flash',
            protocol: 'chat',
            source: 'tools',
        });
        expect(
            resolveHeartbeatModel('work', {
                ...keys,
                LLM_TOOLS_PROVIDER: 'openrouter',
                LLM_TOOLS_MODEL: 'openai/gpt-4.1-mini',
            })
        ).toMatchObject({ provider: 'openrouter', model: 'openai/gpt-4.1-mini', source: 'tools' });
    });

    it('inherits a provider alias while requiring a specific model for explicit heartbeat choices', () => {
        const env = { ...keys, LLM_TOOLS_PROVIDER: 'openrouter', LLM_TOOLS_MODEL: 'openrouter/auto' };
        expect(resolveHeartbeatModel('work', env)).toEqual({
            provider: 'openrouter',
            model: 'openrouter/auto',
            protocol: 'chat',
            source: 'tools',
        });
        expect(() =>
            resolveHeartbeatModel('work', {
                ...env,
                LLM_HEARTBEAT_PROVIDER: 'openrouter',
                LLM_HEARTBEAT_MODEL: env.LLM_TOOLS_MODEL,
            })
        ).toThrow('specific model ID');
    });

    it.each([
        ['bison-31b', 'baseten/bison-1'],
        ['liquid-d1.3-ultra', 'liquid/d1.3-ultra'],
    ] as const)('uses the exact API ID and protocol for %s', (preset, model) => {
        const override = configureHeartbeatModel({ heartbeat_preset: preset }, keys);
        expect(override).toEqual({ provider: 'openrouter', model, protocol: 'decisions' });
        const env = { ...keys, LLM_HEARTBEAT_PROVIDER: 'openrouter', LLM_HEARTBEAT_MODEL: model };
        expect(resolveHeartbeatModel('work', env)).toEqual({ ...override, source: 'global' });
        expect(() =>
            configureHeartbeatModel({ heartbeat_model: { provider: 'openrouter', model, protocol: 'chat' } }, keys)
        ).toThrow('requires the Decisions protocol');
    });

    it('isolates the override by space and restores inheritance when cleared', () => {
        const env = { ...keys, LLM_HEARTBEAT_PROVIDER: 'gemini', LLM_HEARTBEAT_MODEL: 'gemini-2.5-flash-lite' };
        setSpaceModel(configureHeartbeatModel({ heartbeat_preset: 'bison-31b' }, env));

        expect(resolveHeartbeatModel('work', env)).toMatchObject({ model: 'baseten/bison-1', source: 'space' });
        expect(resolveHeartbeatModel('family', env)).toMatchObject({
            model: 'gemini-2.5-flash-lite',
            source: 'global',
        });
        expect(describeHeartbeatModel('work', env)).toContain('via openrouter (decisions, space override)');

        setSpaceModel(configureHeartbeatModel({ clear_heartbeat_model: true }, env));
        expect(resolveHeartbeatModel('work', env)).toMatchObject({ model: 'gemini-2.5-flash-lite', source: 'global' });
    });

    it('passes through OpenRouter catalog aliases with an explicit Decisions protocol', () => {
        const heartbeat_model = {
            provider: 'openrouter',
            model: '~typesafe/jev-latest',
            protocol: 'decisions',
        } as const;
        expect(configureHeartbeatModel({ heartbeat_model }, keys)).toEqual(heartbeat_model);
    });

    it('rejects invalid input and never substitutes another model for an unusable explicit route', () => {
        const heartbeat_model = { provider: 'openrouter', model: 'openrouter/auto' } as const;
        expect(() => configureHeartbeatModel({ heartbeat_model, heartbeat_preset: 'bison-31b' }, keys)).toThrow(
            'Choose'
        );
        expect(() => configureHeartbeatModel({ heartbeat_model }, keys)).toThrow('specific model ID');
        expect(() => resolveHeartbeatModel('work', { ...keys, LLM_HEARTBEAT_MODEL: 'a/b' })).toThrow(
            'Set both LLM_HEARTBEAT_PROVIDER and LLM_HEARTBEAT_MODEL'
        );
        setSpaceModel({ provider: 'gemini', model: 'gemini-2.5-flash', protocol: 'decisions' });
        expect(() => resolveHeartbeatModel('work', keys)).toThrow('requires OpenRouter');

        setSpaceModel({ provider: 'openrouter', model: 'baseten/bison-1' });
        const env = { GEMINI_API_KEY: keys.GEMINI_API_KEY };
        expect(() => resolveHeartbeatModel('work', env)).toThrow('OPENROUTER_API_KEY');
        expect(describeHeartbeatModel('work', env)).toContain('Unavailable until OPENROUTER_API_KEY is configured');
    });
});
