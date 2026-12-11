import { adjustmentFor, type QuantityAdjustment } from './syncedQuantity';

/**
 * Applies scanned entries one at a time. `apply` resolves to null on success or an error
 * message. Entries that succeeded are reported as applied (callers drop them so a retry can
 * never repeat them); failed entries are returned for retry. A throw counts as a failure of
 * that entry only, and the batch continues.
 */
export async function runScanBatch<T>(
    entries: T[],
    apply: (entry: T) => Promise<string | null>
): Promise<{ applied: T[]; failed: Array<{ entry: T; error: string }> }> {
    const applied: T[] = [];
    const failed: Array<{ entry: T; error: string }> = [];
    for (const entry of entries) {
        try {
            const error = await apply(entry);
            if (error) failed.push({ entry, error });
            else applied.push(entry);
        } catch (err) {
            failed.push({ entry, error: err instanceof Error ? err.message : 'Update failed' });
        }
    }
    return { applied, failed };
}

/**
 * The adjustment a synced scan entry sends: its amount, signed by the mode, with the entry's
 * request id when it is the same change as last time (a retry after a failure), otherwise a new id.
 */
export function scanAdjustment(
    entry: { quantityChange: number; request?: QuantityAdjustment },
    mode: 'add' | 'remove'
): QuantityAdjustment {
    const delta = mode === 'add' ? entry.quantityChange : -entry.quantityChange;
    return adjustmentFor(entry.request, delta);
}

/** Copies the request id each submitted entry used onto the matching listed entry, so a retry reuses it. */
export function rememberRequests<E extends { item: { id: string }; request?: QuantityAdjustment }>(
    listed: E[],
    submitted: E[]
): E[] {
    const byId = new Map(submitted.map((entry) => [entry.item.id, entry.request]));
    return listed.map((entry) => (byId.has(entry.item.id) ? { ...entry, request: byId.get(entry.item.id) } : entry));
}

/**
 * Removes what was applied from the pending list. An entry whose amount changed while the
 * submit ran keeps the difference, so nothing applied is repeated and nothing new is lost. That
 * difference is a new change, so it carries no request id (a new one is made when it is sent).
 */
export function subtractApplied<E extends { item: { id: string }; quantityChange: number; request?: QuantityAdjustment }>(
    pending: E[],
    applied: E[]
): E[] {
    const appliedById = new Map(applied.map((entry) => [entry.item.id, entry.quantityChange]));
    const result: E[] = [];
    for (const entry of pending) {
        const done = appliedById.get(entry.item.id);
        if (done === undefined) {
            result.push(entry);
        } else if (entry.quantityChange > done) {
            const rest = { ...entry, quantityChange: entry.quantityChange - done };
            if ('request' in entry) rest.request = undefined;
            result.push(rest);
        }
    }
    return result;
}
