import { LLM_KEY_ENV, resolveLlmConfig } from './llm-config';
import type { LLMProvider } from './llm-types';

export const HEARTBEAT_PRESETS = {
    'bison-31b': 'baseten/bison-1',
    'liquid-d1.3-ultra': 'liquid/d1.3-ultra',
} as const;

const decisionsModels = new Set<string>(Object.values(HEARTBEAT_PRESETS));

export type HeartbeatProtocol = 'decisions' | 'chat';
export type HeartbeatRoute = { provider: LLMProvider; model: string; protocol: HeartbeatProtocol };

export function parseHeartbeatRoute(value: unknown): HeartbeatRoute {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Provide a heartbeat provider and a model ID.');
    }

    const { provider, model, protocol } = value as Record<string, unknown>;
    if (typeof provider !== 'string' || !Object.hasOwn(LLM_KEY_ENV, provider)) {
        throw new Error('Heartbeat provider must be openrouter, openai, anthropic, or gemini.');
    }
    const id = typeof model === 'string' ? model.trim() : '';
    const format = provider === 'openrouter' ? /^~?[\w.-]+\/[\w.:-]+$/ : /^[\w.:-]+$/;
    if (!id || id.length > 200 || !format.test(id) || id.startsWith('openrouter/')) {
        throw new Error('Use a specific model ID from the heartbeat provider catalog.');
    }

    const nativeDecisions = decisionsModels.has(id);
    if (protocol !== undefined && protocol !== 'decisions' && protocol !== 'chat') {
        throw new Error('Heartbeat protocol must be decisions or chat.');
    }
    if (nativeDecisions && protocol === 'chat') {
        throw new Error('This heartbeat model requires the Decisions protocol.');
    }
    const selected = protocol ?? (nativeDecisions ? 'decisions' : 'chat');
    if (selected === 'decisions' && provider !== 'openrouter') {
        throw new Error('The heartbeat Decisions protocol requires OpenRouter.');
    }

    return { provider: provider as LLMProvider, model: id, protocol: selected };
}

export function resolveGlobalHeartbeatRoute(env: NodeJS.ProcessEnv): HeartbeatRoute & { source: 'global' | 'tools' } {
    const provider = env.LLM_HEARTBEAT_PROVIDER?.trim().toLowerCase();
    const model = env.LLM_HEARTBEAT_MODEL?.trim();
    const protocol = env.LLM_HEARTBEAT_PROTOCOL?.trim().toLowerCase() || undefined;
    if (provider || model || protocol) {
        if (!provider || !model) {
            throw new Error('Set both LLM_HEARTBEAT_PROVIDER and LLM_HEARTBEAT_MODEL.');
        }
        return { ...parseHeartbeatRoute({ provider, model, protocol }), source: 'global' };
    }

    const { toolsProvider, toolsModel } = resolveLlmConfig(env);
    // The existing tools route may use provider aliases that are not valid explicit heartbeat choices.
    return {
        provider: toolsProvider,
        model: toolsModel,
        protocol: toolsProvider === 'openrouter' && decisionsModels.has(toolsModel) ? 'decisions' : 'chat',
        source: 'tools',
    };
}
