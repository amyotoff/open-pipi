import { describe, expect, it } from 'vitest';
import { resolveGlobalHeartbeatRoute } from '../core/heartbeat-route';
import { buildSetupModelPatch, readSetupModels } from './models';

describe('installation model choices', () => {
    it('starts with one model for chat, tool calls and scheduled reviews', () => {
        const { main, heartbeat } = readSetupModels({}, {});
        expect(main).toMatchObject({ provider: 'openrouter', split: false });
        expect(heartbeat).toMatchObject({
            provider: main.provider,
            model: main.model,
            selection: 'inherit',
            keyConfigured: false,
        });
    });

    it('preserves an existing split until the owner explicitly selects a new main model', () => {
        const env = {
            OPENROUTER_API_KEY: 'private-key',
            LLM_PROVIDER: 'openrouter',
            LLM_TOOLS_PROVIDER: 'gemini',
            LLM_TOOLS_MODEL: 'gemini-3-pro-preview',
            LLM_ADVISOR_MODEL: 'other/advisor',
            LLM_SEARCH_PROVIDER: 'gemini',
        };
        const status = readSetupModels(env, {});
        expect(Object.keys(status)).toEqual(['main', 'heartbeat']);
        expect(status.main).toMatchObject({ split: true, locked: false });
        expect(status.heartbeat).toMatchObject({
            provider: 'gemini',
            model: env.LLM_TOOLS_MODEL,
            selection: 'inherit',
        });
        expect(JSON.stringify(status)).not.toContain(env.OPENROUTER_API_KEY);
        expect(buildSetupModelPatch({ heartbeat: { selection: 'liquid-d1.3-ultra' } }, env, {}).settings).toEqual({
            LLM_HEARTBEAT_PROVIDER: 'openrouter',
            LLM_HEARTBEAT_MODEL: 'liquid/d1.3-ultra',
            LLM_HEARTBEAT_PROTOCOL: 'decisions',
        });
        const patch = buildSetupModelPatch({ main: 'openai/gpt-4.1-mini' }, env, {});
        expect(patch.settings).toEqual({
            LLM_EXECUTOR_MODEL: 'openai/gpt-4.1-mini',
            LLM_TOOLS_MODEL: 'openai/gpt-4.1-mini',
            LLM_TOOLS_PROVIDER: 'openrouter',
        });
        expect(readSetupModels({ ...env, ...patch.settings }, {}).main.split).toBe(false);
        expect(() =>
            buildSetupModelPatch({ main: 'openai/gpt-4.1-mini' }, env, { LLM_TOOLS_PROVIDER: 'gemini' })
        ).toThrow('operator environment');
    });

    it('preserves a usable editor and builds a complete stored route for a partially pinned provider', () => {
        const operator = { LLM_HEARTBEAT_PROVIDER: 'openrouter' };
        expect(readSetupModels(operator, operator).heartbeat.invalid).toBe(true);
        const patch = buildSetupModelPatch({ heartbeat: { selection: 'bison-31b' } }, operator, operator);
        expect(resolveGlobalHeartbeatRoute(patch.settings!)).toEqual({
            provider: 'openrouter',
            model: 'baseten/bison-1',
            protocol: 'decisions',
            source: 'global',
        });
        expect(() => buildSetupModelPatch({ heartbeat: { selection: 'inherit' } }, operator, operator)).toThrow(
            'operator environment'
        );
    });

    it('restores inheritance, supports a custom decision model and preserves unrelated settings', () => {
        const { settings } = buildSetupModelPatch(
            {
                heartbeat: {
                    selection: 'custom',
                    provider: 'openrouter',
                    model: 'vendor/decision',
                    protocol: 'decisions',
                },
            },
            {},
            {}
        );
        const env = { ...settings, LLM_ADVISOR_MODEL: 'other/unchanged' };
        expect(readSetupModels(env, {}).heartbeat).toMatchObject({ model: 'vendor/decision', selection: 'custom' });
        expect(buildSetupModelPatch({ heartbeat: { selection: 'inherit' } }, env, {})).toEqual({
            settings: {},
            unsetSettings: ['LLM_HEARTBEAT_PROVIDER', 'LLM_HEARTBEAT_MODEL', 'LLM_HEARTBEAT_PROTOCOL'],
        });
        expect(buildSetupModelPatch({}, env, {})).toEqual({ settings: {} });
    });

    it.each([
        { main: 'bad id' },
        { main: 'liquid/d1.3-ultra' },
        { advisor: 'baseten/bison-1' },
        { search: { provider: 'openai', model: 'gpt-4.1' } },
        { heartbeat: { selection: 'other' } },
        { heartbeat: { selection: 'inherit', model: 'other/model' } },
        { heartbeat: { selection: 'custom', provider: 'gemini', model: 'test', protocol: 'decisions' } },
        { OPENROUTER_API_KEY: 'bogus' },
    ])('rejects unsupported role selections with a safe error', (invalid) => {
        expect(() => buildSetupModelPatch(invalid, {}, {})).toThrowError(
            expect.objectContaining({ code: 'invalid_models' })
        );
    });
});
