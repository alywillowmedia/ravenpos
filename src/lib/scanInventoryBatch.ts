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
 * Removes what was applied from the pending list. An entry whose amount changed while the
 * submit ran keeps the difference, so nothing applied is repeated and nothing new is lost.
 */
export function subtractApplied<E extends { item: { id: string }; quantityChange: number }>(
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
            result.push({ ...entry, quantityChange: entry.quantityChange - done });
        }
    }
    return result;
}
