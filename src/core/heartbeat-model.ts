import { getSpace } from '../db';
import { LLM_KEY_ENV, resolveLlmConfig } from './llm-config';
import { LLMProvider } from './llm-types';
import { parseSpacePolicyRecord } from './space-preferences';

export const HEARTBEAT_PRESETS = {
    'bison-31b': 'baseten/bison-1',
    'liquid-d1.3-ultra': 'liquid/d1.3-ultra',
} as const;

export type HeartbeatProtocol = 'decisions' | 'chat';
type HeartbeatRoute = { provider: LLMProvider; model: string; protocol: HeartbeatProtocol };
export type HeartbeatModel = HeartbeatRoute & { source: 'space' | 'global' | 'tools' };

export type HeartbeatModelChanges = {
    heartbeat_preset?: keyof typeof HEARTBEAT_PRESETS;
    heartbeat_model?: { provider: LLMProvider; model: string; protocol?: HeartbeatProtocol };
    clear_heartbeat_model?: boolean;
};

function parseHeartbeatRoute(value: unknown): HeartbeatRoute {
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

    const nativeDecisions = Object.values(HEARTBEAT_PRESETS).some((preset) => preset === id);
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

function readHeartbeatModel(spaceId: string | undefined, env: NodeJS.ProcessEnv): HeartbeatModel {
    const saved = spaceId ? parseSpacePolicyRecord(getSpace(spaceId)?.policy_json).heartbeat_model : undefined;
    if (saved != null) return { ...parseHeartbeatRoute(saved), source: 'space' };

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
    return { ...parseHeartbeatRoute({ provider: toolsProvider, model: toolsModel }), source: 'tools' };
}

function requireHeartbeatKey(route: HeartbeatRoute, env: NodeJS.ProcessEnv): void {
    const key = LLM_KEY_ENV[route.provider];
    if (!env[key]?.trim()) throw new Error(`The selected heartbeat provider requires ${key}.`);
}

export function resolveHeartbeatModel(spaceId?: string, env = process.env): HeartbeatModel {
    const selected = readHeartbeatModel(spaceId, env);
    requireHeartbeatKey(selected, env);
    return selected;
}

export function describeHeartbeatModel(spaceId: string, env = process.env): string {
    try {
        const { provider, model, protocol, source } = readHeartbeatModel(spaceId, env);
        const origins = { space: 'space override', global: 'global heartbeat default', tools: 'inherited tools route' };
        const key = LLM_KEY_ENV[provider];
        const unavailable = env[key]?.trim() ? '' : ` Unavailable until ${key} is configured.`;
        return `Heartbeat model: ${model} via ${provider} (${protocol}, ${origins[source]}).${unavailable}`;
    } catch (error) {
        return `Heartbeat model unavailable: ${(error as Error).message}`;
    }
}

/** Undefined preserves the current setting. Null restores inheritance. */
export function configureHeartbeatModel(
    { heartbeat_preset, heartbeat_model, clear_heartbeat_model }: HeartbeatModelChanges,
    env = process.env
): HeartbeatRoute | null | undefined {
    const selections = [heartbeat_preset !== undefined, heartbeat_model !== undefined, clear_heartbeat_model === true];
    if (selections.filter(Boolean).length > 1) {
        throw new Error('Choose a heartbeat preset, a custom model, or inheritance.');
    }
    if (clear_heartbeat_model === true) return null;

    let route: HeartbeatRoute;
    if (heartbeat_preset !== undefined) {
        if (!Object.hasOwn(HEARTBEAT_PRESETS, heartbeat_preset)) {
            throw new Error('Choose the bison-31b or liquid-d1.3-ultra heartbeat preset.');
        }
        route = parseHeartbeatRoute({ provider: 'openrouter', model: HEARTBEAT_PRESETS[heartbeat_preset] });
    } else if (heartbeat_model !== undefined) {
        route = parseHeartbeatRoute(heartbeat_model);
    } else {
        return undefined;
    }

    requireHeartbeatKey(route, env);
    return route;
}
