import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallOutcome } from './voice-calls/types';
import type { RuntimeExecutionContext } from '../core/runtime-context';

const callBrief = {
    phone: '+391234567890',
    task_type: 'booking',
    goal: 'Book a table for two',
    contact_name: 'Demo trattoria',
    service_context: 'Restaurant reservation',
    important_details: ['Two guests'],
    fallbacks: ['Ask about 20:30'],
    decision_rights: ['No deposit'],
};

const context = { userId: '777', spaceId: 'telegram:-100', chatId: '-100', channel: 'telegram', channelRef: '-100' };
let tempDir: string;

beforeEach(() => {
    vi.resetModules();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipi-optional-modules-'));
    vi.stubEnv('DATA_DIR', tempDir);
    vi.stubEnv('PIPI_DAILY_CALL_LIMIT', '');
    vi.stubEnv('PIPI_CALL_ALLOWED_COUNTRIES', '');
    vi.stubEnv('PIPI_DEMO_SHOPPING', '');
    vi.stubEnv('RETELL_API_KEY', '');
    vi.stubEnv('RETELL_AGENT_ID', '');
    vi.stubEnv('RETELL_FROM_NUMBER', '');
});

afterEach(async () => {
    (await import('../db')).closeDatabase();
    vi.doUnmock('../core/assistant-pack');
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

async function loadRuntime(enabledCapabilities: string[] = []) {
    vi.doMock('../core/assistant-pack', async (importOriginal) => {
        const original = await importOriginal<typeof import('../core/assistant-pack')>();
        return {
            ...original,
            getAssistantPack: (id?: string) => {
                const pack = original.getAssistantPack(id);
                return { ...pack, enabled_capabilities: [...pack.enabled_capabilities, ...enabledCapabilities] };
            },
        };
    });
    const db = await import('../db');
    db.initDatabase();
    db.upsertResident({ tg_id: '777', display_name: 'Marta', role: 'owner' });
    db.upsertResident({ tg_id: '778', display_name: 'Guest', role: 'member' });
    db.ensureSpace('telegram', '-100', { kind: 'group_chat', title: 'Household' });
    db.ensureSpaceMembership(context.spaceId, '777', 'owner');
    db.ensureSpaceMembership(context.spaceId, '778', 'member');
    const registry = await import('../skills/_registry');
    const { handleCoreToolboxTool } = await import('../core/coretoolbox');
    const { executeToolCall } = await import('../core/tool-executor');
    const { runApprovalTelegramCommandAsync } = await import('../channels/operator-commands');
    const { listPendingApprovalDetails } = await import('../utils/approvals');
    const { registerVoiceProvider } = await import('./voice-calls');

    return {
        registry,
        listPendingApprovalDetails,
        approve: (target: string) =>
            runApprovalTelegramCommandAsync('approve', { ...context, text: `/approve ${target}` }),
        useVoiceProvider: (outcome: CallOutcome) => {
            const placeCall = vi.fn(async () => outcome);
            registerVoiceProvider('test', () => ({ name: 'test', isConfigured: () => true, placeCall }));
            return placeCall;
        },
        run: (toolName: string, toolArgs: Record<string, unknown>, actor: RuntimeExecutionContext = context) =>
            executeToolCall({
                toolName,
                toolArgs,
                context: actor,
                handlers: registry.getRegisteredHandlersForContext(actor),
                metaHandler: (name, args, current, handlers) =>
                    handleCoreToolboxTool(name, args, current, handlers || {}),
            }),
    };
}

describe('optional modules through the registered tool and Telegram approval entry points', () => {
    it('does not advertise or run unconfigured modules and still uses the local shopping list', async () => {
        const fetch = vi.fn();
        vi.stubGlobal('fetch', fetch);
        const runtime = await loadRuntime(['phone', 'store_shopping']);

        const names = runtime.registry.getRegisteredToolsForContext(context).map((tool) => tool.name);
        expect(names).not.toContain('delegate_phone_call');
        expect(names).not.toContain('search_store_offers');
        expect(names).toContain('shopping_add');
        expect(await runtime.run('delegate_phone_call', callBrief)).toContain('not allowed');
        expect(await runtime.run('search_store_offers', { query: 'oat milk' })).toContain('not allowed');
        expect(runtime.listPendingApprovalDetails(context)).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();

        await runtime.run('automations', { operation: 'add_shopping_item', item: 'Milk' });
        await runtime.run('shopping_add', { item: 'Rye bread' });
        expect(await runtime.run('automations', { operation: 'complete_shopping_item', item: 'milk' })).toContain(
            'Marked shopping item #1 as bought.'
        );
        expect(await runtime.run('automations', { operation: 'complete_all_shopping_items' })).toContain('1');
        expect(await runtime.run('shopping_list', {})).toContain('empty');
    });

    it('runs one exact brief after approval and reports the agreement from the provider', async () => {
        vi.stubEnv('PIPI_DEMO_SHOPPING', '1');
        const runtime = await loadRuntime(['phone']);
        expect(runtime.registry.getRegisteredToolsForContext(context).map((tool) => tool.name)).not.toContain(
            'search_store_offers'
        );
        const dial = runtime.useVoiceProvider({
            transcript: '',
            status: 'user_hangup',
            terminalStatus: 'ended',
            summary: '',
            duration_ms: 10,
            analysis: {
                custom_analysis_data: {
                    call_status: 'booked',
                    goal_achieved: true,
                    confirmed_time: '20:30',
                    reservation_name: 'Marta',
                },
            },
        });

        const member = { ...context, userId: '778' };
        expect(await runtime.run('delegate_phone_call', callBrief, member)).toContain('not allowed');
        expect(await runtime.run('delegate_phone_call', { ...callBrief, fallbacks: [] })).toContain(
            'at least one fallback'
        );
        expect(runtime.listPendingApprovalDetails(context)).toEqual([]);

        const requestReply = await runtime.run('delegate_phone_call', callBrief);
        expect(requestReply).toContain(callBrief.phone);
        expect(requestReply).toContain('decision_rights: No deposit');
        expect(requestReply).toContain('do not agree to a deposit without explicit permission');
        const [original] = runtime.listPendingApprovalDetails(context);
        await runtime.run('delegate_phone_call', { ...callBrief, decision_rights: ['May pay a deposit'] });
        expect(runtime.listPendingApprovalDetails(context)).toHaveLength(2);
        expect(dial).not.toHaveBeenCalled();

        const result = await runtime.approve(original.actionClass);
        expect(result).toContain('confirmed time: 20:30');
        expect(result).toContain('reservation name: Marta');
        expect(dial).toHaveBeenCalledExactlyOnceWith(
            callBrief.phone,
            expect.objectContaining({ payload: expect.objectContaining({ decision_rights: ['No deposit'] }) })
        );

        await runtime.run('delegate_phone_call', callBrief);
        expect(dial).toHaveBeenCalledTimes(1);
    });

    it('returns an open outcome when nobody answers and hides calling at the zero limit', async () => {
        const runtime = await loadRuntime(['phone']);
        const dial = runtime.useVoiceProvider({
            transcript: '',
            status: 'dial_no_answer',
            terminalStatus: 'ended',
            summary: '',
            duration_ms: 0,
            analysis: { custom_analysis_data: { call_status: 'booked', goal_achieved: true, confirmed_time: '20:00' } },
        });
        expect(await runtime.run('delegate_phone_call', callBrief)).toContain('подтверждение');
        const [pending] = runtime.listPendingApprovalDetails(context);
        expect(await runtime.approve(pending.actionClass)).toContain('goal remains open');
        expect(dial).toHaveBeenCalledTimes(1);

        vi.stubEnv('PIPI_DAILY_CALL_LIMIT', '0');
        expect(runtime.registry.getRegisteredToolsForContext(context).map((tool) => tool.name)).not.toContain(
            'delegate_phone_call'
        );
        expect(await runtime.run('delegate_phone_call', callBrief)).toContain('not allowed');
        expect(dial).toHaveBeenCalledTimes(1);
    });

    it('quotes two different stores and returns only a simulated checkout handoff', async () => {
        vi.stubEnv('PIPI_DEMO_SHOPPING', '1');
        const runtime = await loadRuntime(['store_shopping']);
        const search = await runtime.run('search_store_offers', { query: 'oat milk' });
        expect(JSON.parse(search.replace(/^\[TOOL_RESULT\] /, ''))).toEqual([
            expect.objectContaining({
                store: 'demo-market',
                currency: 'EUR',
                offers: [expect.objectContaining({ id: 'milk-oat', unitMinor: 249 })],
            }),
            expect.objectContaining({
                store: 'demo-pantry',
                currency: 'GBP',
                offers: [expect.objectContaining({ id: 'oat-case', unitMinor: 999 })],
            }),
        ]);

        const pickup = await runtime.run('prepare_store_cart', {
            store: 'demo-market',
            items: [{ offer_id: 'milk-oat', quantity: 2 }],
        });
        expect(pickup).toContain('Pickup only');
        expect(pickup).toMatch(/Total: EUR\s+4\.98/u);
        expect(pickup).toContain('market.example/demo/checkout');

        const reportActionReceipt = vi.fn();
        const cart = await runtime.run(
            'prepare_store_cart',
            {
                store: 'demo-pantry',
                items: [{ offer_id: 'oat-case', quantity: 2 }],
            },
            { ...context, reportActionReceipt }
        );
        expect(cart).toContain('Delivery only');
        expect(cart).toContain('Total: GBP');
        expect(cart).toContain('23.48');
        expect(cart).toContain('https://pantry.example/demo/checkout?item=oat-case%3A2');
        expect(cart).toContain('No payment made');
        expect(reportActionReceipt).toHaveBeenCalledWith(
            expect.objectContaining({
                evidence: expect.objectContaining({ effect: 'cart_prepared', totalMinor: 2348 }),
            })
        );
        expect(
            await runtime.run('prepare_store_cart', {
                store: 'demo-market',
                items: [{ offer_id: 'oat-case', quantity: 2 }],
            })
        ).toContain('Insufficient availability');
    });
});
