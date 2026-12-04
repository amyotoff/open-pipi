/** Evidence reported by a trusted handler for one attempted action. */
export interface ActionReceipt {
    message: string;
    completed: boolean;
    /** Suppress another attempt at the same target during the current turn. */
    retryBlocked?: boolean;
    evidence?: Record<string, unknown>;
}

export function formatActionReceipt(receipt: ActionReceipt): string {
    return receipt.message;
}
