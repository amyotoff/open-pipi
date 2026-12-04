import { Type } from '../core/llm-types';
import { SkillManifest } from './_types';
import { getDb } from '../db';
import { resolveSpaceIdFromExecutionContext, RuntimeExecutionContext } from '../core/runtime-context';

type ExecutionContext = Partial<RuntimeExecutionContext>;
type ShoppingSelector = { item_id?: number; item?: string };

function selectShoppingItem(args: ShoppingSelector, spaceId: string): { id: number } | { message: string } {
    const item = typeof args.item === 'string' ? args.item.trim() : '';
    if (typeof args.item_id === 'number' && Number.isSafeInteger(args.item_id) && !item) return { id: args.item_id };
    if (args.item_id !== undefined || !item) {
        return { message: '[TOOL_ERROR] Could not select an item. Provide exactly one shopping item name or ID.' };
    }

    const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase();
    const rows = getDb()
        .prepare('SELECT id, item, quantity FROM shopping_list WHERE space_id = ? AND purchased = 0 ORDER BY id')
        .all(spaceId) as Array<{ id: number; item: string; quantity: string }>;
    const name = normalize(item);
    const matches = rows.filter((row) => normalize(row.item) === name);
    if (matches.length === 1) return { id: matches[0].id };
    if (!matches.length)
        return { message: '[TOOL_ERROR] No pending shopping item with that name was found in this chat.' };
    return {
        message:
            '[TOOL_ERROR] Could not choose: Multiple shopping items match. Ask which item to use before changing the list:\n' +
            matches.map((row) => `#${row.id}: ${row.item} (${row.quantity})`).join('\n'),
    };
}

function requireShoppingSpace(
    context?: ExecutionContext
): { ok: true; spaceId: string } | { ok: false; message: string } {
    const spaceId = resolveSpaceIdFromExecutionContext(context);
    if (!spaceId) {
        return { ok: false, message: '[TOOL_ERROR] Chat context missing.' };
    }

    return { ok: true, spaceId };
}

const skill: SkillManifest = {
    name: 'shopping',
    description: 'Shared shopping list management for groceries, household supplies, and simple buy-later items',
    version: '1.0.0',
    meta: {
        run_mode: 'inline',
        approval: 'none',
        cost: 'low',
        visibility: 'all',
        pack_tags: ['jeeves', 'office', 'tutor'],
    },

    migrations: [
        `CREATE TABLE IF NOT EXISTS shopping_list (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            space_id TEXT,
            item TEXT NOT NULL,
            quantity TEXT DEFAULT '1',
            added_by TEXT,
            added_at TEXT,
            purchased INTEGER DEFAULT 0,
            purchased_at TEXT
        )`,
        `CREATE INDEX IF NOT EXISTS idx_shopping_list_space_purchased_added
            ON shopping_list(space_id, purchased, added_at)`,
        `ALTER TABLE shopping_list ADD COLUMN space_id TEXT`,
    ],

    automationAliases: {
        add_shopping_item: { tool: 'shopping_add', args: ({ item, quantity }) => ({ item, quantity }) },
        list_shopping_items: { tool: 'shopping_list', args: () => ({}) },
        complete_shopping_item: { tool: 'shopping_complete', args: ({ item_id, item }) => ({ item_id, item }) },
        complete_all_shopping_items: { tool: 'shopping_complete_all', args: () => ({}) },
        remove_shopping_item: { tool: 'shopping_remove', args: ({ item_id, item }) => ({ item_id, item }) },
    },

    tools: [
        {
            name: 'shopping_add',
            description:
                'Add an item to the shopping list. Use this for "buy X" and "don’t forget to buy X" requests instead of creating a reminder.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    item: { type: Type.STRING, description: 'What needs to be bought.' },
                    quantity: {
                        type: Type.STRING,
                        description: 'Optional quantity or pack size, for example "2", "500g", or "1 bottle".',
                    },
                },
                required: ['item'],
            },
        },
        {
            name: 'shopping_list',
            description: 'Show pending shopping items for the current space.',
            parameters: { type: Type.OBJECT, properties: {} },
        },
        {
            name: 'shopping_complete',
            description: 'Mark one shopping item as bought by exact name or by its ID from the list.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    item_id: { type: Type.INTEGER, description: 'Shopping item ID from the list.' },
                    item: { type: Type.STRING, description: 'Exact item name, if no ID is supplied.' },
                },
            },
        },
        {
            name: 'shopping_remove',
            description: 'Remove one shopping item by exact name or by its ID from the list.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    item_id: { type: Type.INTEGER, description: 'Shopping item ID from the list.' },
                    item: { type: Type.STRING, description: 'Exact item name, if no ID is supplied.' },
                },
            },
        },
        {
            name: 'shopping_complete_all',
            description: 'Mark all pending shopping items as bought in this space. Use only when explicitly asked.',
            parameters: { type: Type.OBJECT, properties: {} },
        },
    ],
    handlers: {
        async shopping_add(args: { item: string; quantity?: string }, context?: ExecutionContext) {
            const access = requireShoppingSpace(context);
            if (!access.ok) return access.message;

            const item = args.item.trim();
            if (!item) return '[TOOL_RESULT] shopping_add requires item.';

            const quantity = args.quantity?.trim() || '1';
            const db = getDb();
            const now = new Date().toISOString();
            db.prepare(
                `
                INSERT INTO shopping_list (space_id, item, quantity, added_by, added_at, purchased)
                VALUES (?, ?, ?, ?, ?, 0)
            `
            ).run(access.spaceId, item, quantity, context?.userId || null, now);

            const quantityNote = quantity !== '1' ? ` (${quantity})` : '';
            return `[TOOL_RESULT] Added to the shopping list: "${item}"${quantityNote}`;
        },

        async shopping_list(_: Record<string, never>, context?: ExecutionContext) {
            const access = requireShoppingSpace(context);
            if (!access.ok) return access.message;

            const db = getDb();
            const items = db
                .prepare(
                    `
                    SELECT id, item, quantity, added_at
                    FROM shopping_list
                    WHERE space_id = ? AND purchased = 0
                    ORDER BY added_at, id
                `
                )
                .all(access.spaceId) as Array<{ id: number; item: string; quantity: string }>;

            if (items.length === 0) return '[TOOL_RESULT] The shopping list is empty.';

            return (
                '[TOOL_RESULT] Shopping list:\n' +
                items
                    .map(
                        (item) =>
                            `${item.id}. ${item.item}${item.quantity && item.quantity !== '1' ? ` (${item.quantity})` : ''}`
                    )
                    .join('\n')
            );
        },

        async shopping_complete(args: ShoppingSelector, context?: ExecutionContext) {
            const access = requireShoppingSpace(context);
            if (!access.ok) return access.message;

            const db = getDb();
            const selected = selectShoppingItem(args, access.spaceId);
            if ('message' in selected) return selected.message;
            const result = db
                .prepare(
                    `
                    UPDATE shopping_list
                    SET purchased = 1, purchased_at = ?
                    WHERE id = ? AND space_id = ? AND purchased = 0
                `
                )
                .run(new Date().toISOString(), selected.id, access.spaceId);

            return result.changes > 0
                ? `[TOOL_RESULT] Marked shopping item #${selected.id} as bought.`
                : `[TOOL_RESULT] Shopping item ID ${selected.id} was not found in this chat.`;
        },

        async shopping_remove(args: ShoppingSelector, context?: ExecutionContext) {
            const access = requireShoppingSpace(context);
            if (!access.ok) return access.message;

            const db = getDb();
            const selected = selectShoppingItem(args, access.spaceId);
            if ('message' in selected) return selected.message;
            const result = db
                .prepare('DELETE FROM shopping_list WHERE id = ? AND space_id = ?')
                .run(selected.id, access.spaceId);

            return result.changes > 0
                ? `[TOOL_RESULT] Removed shopping item #${selected.id}.`
                : `[TOOL_RESULT] Shopping item ID ${selected.id} was not found in this chat.`;
        },

        async shopping_complete_all(_args: Record<string, never>, context?: ExecutionContext) {
            const access = requireShoppingSpace(context);
            if (!access.ok) return access.message;

            const result = getDb()
                .prepare(
                    'UPDATE shopping_list SET purchased = 1, purchased_at = ? WHERE space_id = ? AND purchased = 0'
                )
                .run(new Date().toISOString(), access.spaceId);
            return result.changes
                ? `[TOOL_RESULT] Marked ${result.changes} shopping item(s) as bought.`
                : '[TOOL_RESULT] No pending shopping items in this chat. Nothing changed.';
        },
    },
};

export default skill;
