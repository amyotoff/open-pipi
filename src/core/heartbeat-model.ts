import { getSpace } from '../db';
import { LLM_KEY_ENV } from './llm-config';
import {
    HEARTBEAT_PRESETS,
    parseHeartbeatRoute,
    resolveGlobalHeartbeatRoute,
    type HeartbeatProtocol,
    type HeartbeatRoute,
} from './heartbeat-route';
import { parseSpacePolicyRecord } from './space-preferences';

export { HEARTBEAT_PRESETS, type HeartbeatProtocol } from './heartbeat-route';
export type HeartbeatModel = HeartbeatRoute & { source: 'space' | 'global' | 'tools' };

export type HeartbeatModelChanges = {
    heartbeat_preset?: keyof typeof HEARTBEAT_PRESETS;
    heartbeat_model?: Omit<HeartbeatRoute, 'protocol'> & { protocol?: HeartbeatProtocol };
    clear_heartbeat_model?: boolean;
};

function readHeartbeatModel(spaceId: string | undefined, env: NodeJS.ProcessEnv): HeartbeatModel {
    const saved = spaceId ? parseSpacePolicyRecord(getSpace(spaceId)?.policy_json).heartbeat_model : undefined;
    if (saved != null) return { ...parseHeartbeatRoute(saved), source: 'space' };

    return resolveGlobalHeartbeatRoute(env);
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
