/** A store supplies its own search, current prices and a checkout handoff. */
export interface StoreOffer {
    id: string;
    title: string;
    unitMinor: number;
    condition: string;
    available: number;
}

export interface CartSelection {
    offerId: string;
    quantity: number;
}

export interface StoreCart {
    items: Array<StoreOffer & { quantity: number }>;
    feeMinor: number;
    checkoutUrl: string;
}

export interface ShoppingStore {
    id: string;
    name: string;
    currency: string;
    checkoutOrigin: string;
    conditions: string;
    demo: boolean;
    search(query: string): Promise<StoreOffer[]>;
    prepareCart(items: CartSelection[]): Promise<StoreCart>;
}

function demoStore(
    details: Omit<ShoppingStore, 'search' | 'prepareCart'>,
    offers: StoreOffer[],
    feeMinor: number
): ShoppingStore {
    return {
        ...details,
        async search(query) {
            const words = query.toLowerCase().split(/\s+/);
            return offers.filter((offer) => words.every((word) => offer.title.toLowerCase().includes(word)));
        },
        async prepareCart(selections) {
            const items = selections.map(({ offerId, quantity }) => {
                const offer = offers.find((candidate) => offerId === candidate.id);
                if (!offer || quantity > offer.available) throw new Error(`Insufficient availability for ${offerId}.`);
                return { ...offer, quantity };
            });
            const checkout = new URL('/demo/checkout', details.checkoutOrigin);
            for (const { id, quantity } of items) checkout.searchParams.append('item', `${id}:${quantity}`);
            return { items, feeMinor, checkoutUrl: checkout.href };
        },
    };
}

const demoStores: ShoppingStore[] = [
    demoStore(
        {
            id: 'demo-market',
            name: 'Demo Market',
            currency: 'EUR',
            checkoutOrigin: 'https://market.example',
            conditions: 'Pickup only. Prices include VAT.',
            demo: true,
        },
        [
            { id: 'milk-oat', title: 'Oat milk, 1 L', unitMinor: 249, condition: 'Organic', available: 4 },
            { id: 'rye', title: 'Rye bread, 500 g', unitMinor: 315, condition: 'Contains gluten', available: 3 },
        ],
        0
    ),
    demoStore(
        {
            id: 'demo-pantry',
            name: 'Demo Pantry',
            currency: 'GBP',
            checkoutOrigin: 'https://pantry.example',
            conditions: 'Delivery only. Published prices include VAT.',
            demo: true,
        },
        [
            {
                id: 'oat-case',
                title: 'Oat milk, six 1 L cartons',
                unitMinor: 999,
                condition: 'Sold by the case',
                available: 2,
            },
            { id: 'sourdough', title: 'Rye sourdough, 600 g', unitMinor: 460, condition: 'Sold out', available: 0 },
        ],
        350
    ),
];

export function getShoppingStores(): readonly ShoppingStore[] {
    return process.env.PIPI_DEMO_SHOPPING === '1' ? demoStores : [];
}
