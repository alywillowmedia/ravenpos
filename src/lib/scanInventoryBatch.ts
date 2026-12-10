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
