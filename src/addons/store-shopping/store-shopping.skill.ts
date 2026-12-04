import { Type } from '../../core/llm-types';
import type { SkillManifest } from '../../skills/_types';
import { getShoppingStores, type CartSelection, type ShoppingStore, type StoreCart } from './stores';

function getStore(id: string): ShoppingStore {
    const store = getShoppingStores().find((candidate) => candidate.id === id);
    if (!store)
        throw new Error('Store is not configured. Search without a store to list matches from configured stores.');
    return store;
}

function readSelections(raw: unknown): CartSelection[] {
    if (!Array.isArray(raw) || !raw.length || raw.length > 20) {
        throw new Error('Provide between 1 and 20 distinct offers.');
    }

    const seen = new Set<string>();
    return raw.map((entry) => {
        const id = typeof entry?.offer_id === 'string' ? entry.offer_id.trim() : '';
        const quantity = entry?.quantity;
        if (!id || seen.has(id) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) {
            throw new Error('Each offer must have a unique ID and a quantity from 1 to 99.');
        }
        seen.add(id);
        return { offerId: id, quantity };
    });
}

function validateCart(store: ShoppingStore, selections: CartSelection[], cart: StoreCart) {
    const checkout = new URL(cart.checkoutUrl);
    if (
        checkout.protocol !== 'https:' ||
        checkout.origin !== store.checkoutOrigin ||
        checkout.username ||
        checkout.password
    ) {
        throw new Error('The store returned an unexpected checkout link.');
    }
    const selected = new Map(selections.map(({ offerId, quantity }) => [offerId, quantity]));
    let subtotal = 0;
    for (const line of cart.items) {
        if (selected.get(line.id) !== line.quantity || !Number.isSafeInteger(line.unitMinor) || line.unitMinor < 0) {
            throw new Error('The store returned different items, quantities or invalid prices.');
        }
        selected.delete(line.id);
        subtotal += line.unitMinor * line.quantity;
    }
    const total = subtotal + cart.feeMinor;
    if (
        selected.size > 0 ||
        !Number.isSafeInteger(cart.feeMinor) ||
        cart.feeMinor < 0 ||
        !Number.isSafeInteger(total)
    ) {
        throw new Error('The store returned an incomplete cart or invalid fees.');
    }
    return { checkout: checkout.href, total, subtotal };
}

function money(amount: number, currency: string): string {
    const formatter = new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay: 'code' });
    return formatter.format(amount / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2));
}

const skill: SkillManifest = {
    name: 'store_shopping',
    description: 'Search configured stores and prepare a priced cart with a checkout handoff for the user.',
    version: '1.0.0',
    isAvailable: () => getShoppingStores().length > 0,
    meta: {
        run_mode: 'inline',
        approval: 'none',
        cost: 'low',
        visibility: 'owner',
        pack_tags: [],
    },
    toolMeta: { prepare_store_cart: { action_receipt: {} } },
    tools: [
        {
            name: 'search_store_offers',
            description:
                'Search configured stores for products and return availability, terms and prices. Omit store to search all.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    query: { type: Type.STRING },
                    store: { type: Type.STRING },
                },
                required: ['query'],
            },
        },
        {
            name: 'prepare_store_cart',
            description:
                'Prepare a priced cart in one store from exact search offer IDs. Returns a checkout link for the user. It never submits an order or pays.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    store: { type: Type.STRING },
                    items: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: { offer_id: { type: Type.STRING }, quantity: { type: Type.INTEGER } },
                            required: ['offer_id', 'quantity'],
                        },
                    },
                },
                required: ['store', 'items'],
            },
        },
    ],
    handlers: {
        async search_store_offers(args: { query?: string; store?: string }) {
            const query = typeof args.query === 'string' ? args.query.trim() : '';
            if (!query || query.length > 160) return '[TOOL_RESULT] Provide a search query of 1–160 characters.';
            try {
                const stores = args.store ? [getStore(args.store)] : getShoppingStores();
                const results = await Promise.all(
                    stores.map(async (store) => ({
                        store: store.id,
                        name: store.name,
                        currency: store.currency,
                        conditions: store.conditions,
                        demo: store.demo,
                        offers: await store.search(query),
                    }))
                );
                return `[TOOL_RESULT] ${JSON.stringify(results)}`;
            } catch (error) {
                return `[TOOL_RESULT] Store search failed: ${(error as Error).message}`;
            }
        },
        async prepare_store_cart(args: { store: string; items: unknown }, context) {
            try {
                const store = getStore(args.store);
                const selections = readSelections(args.items);
                const cart = await store.prepareCart(selections);
                const totals = validateCart(store, selections, cart);
                const message = [
                    `${store.name} ${store.demo ? 'test ' : ''}cart prepared.`,
                    ...cart.items.map(
                        (item) => `${item.quantity} × ${item.title} at ${money(item.unitMinor, store.currency)}`
                    ),
                    `Subtotal: ${money(totals.subtotal, store.currency)}. Fees: ${money(cart.feeMinor, store.currency)}. Total: ${money(totals.total, store.currency)}.`,
                    store.conditions,
                    store.demo
                        ? `Example checkout: ${totals.checkout}. This test link does not place an order. No payment made.`
                        : `Review and pay at checkout: ${totals.checkout}. The store has not received an order or payment.`,
                ].join('\n');
                context?.reportActionReceipt?.({
                    message,
                    completed: true,
                    evidence: {
                        effect: 'cart_prepared',
                        store: store.id,
                        currency: store.currency,
                        totalMinor: totals.total,
                        checkoutUrl: totals.checkout,
                        demo: store.demo,
                    },
                });
                return `[TOOL_RESULT] ${message}`;
            } catch (error) {
                return `[TOOL_RESULT] Cart preparation failed: ${(error as Error).message}`;
            }
        },
    },
};

export default skill;
