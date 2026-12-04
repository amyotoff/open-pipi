import {
    HEARTBEAT_PRESETS,
    parseHeartbeatRoute,
    resolveGlobalHeartbeatRoute,
    type HeartbeatProtocol,
} from '../core/heartbeat-route';
import { LLM_KEY_ENV, resolveLlmConfig } from '../core/llm-config';
import type { LLMProvider } from '../core/llm-types';
import {
    HEARTBEAT_SETTING_KEYS,
    type SetupConfigPatch,
    type SetupSettingKey,
    type SetupSettings,
} from './config-store';

type SetupRoute = {
    provider: LLMProvider;
    model: string;
    locked: boolean;
    keyConfigured: boolean;
    split?: boolean;
    invalid?: boolean;
    protocol?: HeartbeatProtocol;
    selection?: keyof typeof HEARTBEAT_PRESETS | 'custom' | 'inherit';
};
export type SetupModelStatus = Record<'main' | 'heartbeat', SetupRoute>;

export class SetupModelError extends Error {
    constructor(
        public readonly code: 'invalid_models' | 'environment_conflict',
        message: string
    ) {
        super(message);
    }
}

function invalid(message: string): never {
    throw new SetupModelError('invalid_models', message);
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function wizardEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    // A new installation connects both text and tool calls with its first OpenRouter key.
    if (
        !env.OPENROUTER_API_KEY &&
        (!env.LLM_PROVIDER || env.LLM_PROVIDER === 'openrouter') &&
        !env.LLM_TOOLS_PROVIDER &&
        !env.LLM_TOOLS_MODEL
    ) {
        return { ...env, LLM_TOOLS_PROVIDER: 'openrouter' };
    }
    return env;
}

export function readSetupModels(env: NodeJS.ProcessEnv, operator: NodeJS.ProcessEnv): SetupModelStatus {
    const effective = wizardEnvironment(env);
    const llm = resolveLlmConfig(effective);
    const route = (provider: LLMProvider, model: string, key: SetupSettingKey): SetupRoute => ({
        provider,
        model,
        locked: !!operator[key]?.trim(),
        keyConfigured: !!effective[LLM_KEY_ENV[provider]]?.trim(),
    });
    let heartbeat: SetupRoute;
    try {
        const resolved = resolveGlobalHeartbeatRoute(effective);
        const presets = Object.keys(HEARTBEAT_PRESETS) as (keyof typeof HEARTBEAT_PRESETS)[];
        const preset = presets.find((name) => HEARTBEAT_PRESETS[name] === resolved.model);
        heartbeat = {
            ...route(resolved.provider, resolved.model, 'LLM_HEARTBEAT_MODEL'),
            protocol: resolved.protocol,
            selection: resolved.source === 'tools' ? 'inherit' : (preset ?? 'custom'),
        };
    } catch {
        // Keep the selector available to repair an incomplete operator route.
        const provider = effective.LLM_HEARTBEAT_PROVIDER?.trim().toLowerCase();
        const hasOverride = HEARTBEAT_SETTING_KEYS.some((key) => !!effective[key]?.trim());
        heartbeat = {
            ...route(
                provider && Object.hasOwn(LLM_KEY_ENV, provider) ? (provider as LLMProvider) : llm.toolsProvider,
                effective.LLM_HEARTBEAT_MODEL?.trim() || (hasOverride ? '' : llm.toolsModel),
                'LLM_HEARTBEAT_MODEL'
            ),
            selection: hasOverride ? 'custom' : 'inherit',
            invalid: true,
            protocol: effective.LLM_HEARTBEAT_PROTOCOL === 'decisions' ? 'decisions' : 'chat',
        };
    }
    return {
        main: {
            ...route(llm.provider, llm.executorModel, 'LLM_EXECUTOR_MODEL'),
            split: llm.provider !== llm.toolsProvider || llm.executorModel !== llm.toolsModel,
            locked: !!(
                operator.LLM_EXECUTOR_MODEL?.trim() ||
                operator.LLM_TOOLS_MODEL?.trim() ||
                (operator.LLM_TOOLS_PROVIDER?.trim() && llm.toolsProvider !== llm.provider)
            ),
        },
        heartbeat,
    };
}

function parseChoice(value: unknown) {
    try {
        return parseHeartbeatRoute(value);
    } catch (error) {
        invalid(error instanceof Error ? error.message : 'Invalid model choice.');
    }
}

function heartbeatSettings(value: unknown): SetupSettings | null {
    if (!object(value) || typeof value.selection !== 'string') invalid('Choose a heartbeat model.');
    const custom = value.selection === 'custom';
    const fields = custom ? ['selection', 'provider', 'model', 'protocol'] : ['selection'];
    if (Object.keys(value).some((key) => !fields.includes(key))) invalid('Unexpected heartbeat model option.');
    if (value.selection === 'inherit') return null;
    if (!custom && !Object.hasOwn(HEARTBEAT_PRESETS, value.selection)) invalid('Unknown heartbeat model preset.');
    const route = parseChoice(
        custom
            ? value
            : {
                  provider: 'openrouter',
                  model: HEARTBEAT_PRESETS[value.selection as keyof typeof HEARTBEAT_PRESETS],
              }
    );
    return {
        LLM_HEARTBEAT_PROVIDER: route.provider,
        LLM_HEARTBEAT_MODEL: route.model,
        LLM_HEARTBEAT_PROTOCOL: route.protocol,
    };
}

export function buildSetupModelPatch(
    input: unknown,
    env: NodeJS.ProcessEnv,
    operator: NodeJS.ProcessEnv
): SetupConfigPatch {
    if (!object(input) || Object.keys(input).some((key) => key !== 'main' && key !== 'heartbeat')) {
        invalid('Choose the main model or a heartbeat model.');
    }
    const settings: SetupSettings = {};
    const unsetSettings: SetupSettingKey[] = [];
    // Save whole routes on change so a selected route works across process restarts.
    function addGroup(group: SetupSettings) {
        if (Object.entries(group).some(([key, value]) => env[key] !== value)) Object.assign(settings, group);
    }
    if ('main' in input) {
        const { provider } = resolveLlmConfig(env);
        const { model, protocol } = parseChoice({ provider, model: input.main });
        if (protocol === 'decisions') invalid('Use a generative model with tool support as the main model.');
        addGroup({ LLM_EXECUTOR_MODEL: model, LLM_TOOLS_PROVIDER: provider, LLM_TOOLS_MODEL: model });
    }
    if ('heartbeat' in input) {
        const route = heartbeatSettings(input.heartbeat);
        if (route) addGroup(route);
        else unsetSettings.push(...HEARTBEAT_SETTING_KEYS.filter((key) => !!env[key]));
    }
    for (const key of [...(Object.keys(settings) as SetupSettingKey[]), ...unsetSettings]) {
        if (operator[key]?.trim() && operator[key]?.trim() !== settings[key]) {
            throw new SetupModelError('environment_conflict', `${key} is set by the operator environment.`);
        }
    }
    return { settings, ...(unsetSettings.length ? { unsetSettings } : {}) };
}
