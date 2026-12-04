const foregroundTurns = new Map<string, number>();
const activeReviews = new Map<string, { interrupted: boolean }>();

export function beginForegroundTurn(spaceId: string): () => void {
    foregroundTurns.set(spaceId, (foregroundTurns.get(spaceId) ?? 0) + 1);
    const review = activeReviews.get(spaceId);
    if (review) review.interrupted = true;
    return () => {
        const remaining = (foregroundTurns.get(spaceId) ?? 1) - 1;
        if (remaining === 0) foregroundTurns.delete(spaceId);
        else foregroundTurns.set(spaceId, remaining);
    };
}

export function startSpaceReview(spaceId: string): { interrupted(): boolean; finish(): void } | undefined {
    if (foregroundTurns.has(spaceId) || activeReviews.has(spaceId)) return;
    const review = { interrupted: false };
    activeReviews.set(spaceId, review);
    return {
        interrupted: () => review.interrupted,
        finish: () => activeReviews.delete(spaceId),
    };
}
