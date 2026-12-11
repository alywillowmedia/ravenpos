// What the Shopify sync page reads. The page only ever reads these tables (admins have read access);
// every change goes through the shopify-sync-admin function.

import { SHOPIFY_SYNC_CONSIGNOR_ID } from './syncedQuantity';

export const ALERT_COLUMNS = 'id, kind, detail, created_at, acknowledged_at';
export const QUEUE_COLUMNS =
    'id, item_id, delta, status, attempts, had_unknown_outcome, last_error, reason, created_at, first_attempt_at, items(sku, name, shopify_product_id)';
export const ACTIVITY_COLUMNS = 'id, item_id, direction, old_quantity, new_quantity, success, error_message, created_at, items(sku, name)';
export const LINKED_ITEM_COLUMNS = 'id, sku, name, quantity';

/** Statuses the queue table reads itself. Waiting changes are never read here: the stranded ones come from the server's own list. */
export const QUEUE_STATUSES_SHOWN = ['failed', 'needs_review'] as const;
export const ALERT_LIMIT = 50;
export const QUEUE_LIMIT = 200;
/** Rows asked of shopify_stranded_outbox. */
export const STRANDED_LIMIT = 200;
export const ACTIVITY_LIMIT = 50;
/** Rows per request, and the most linked items read in total (more than this shows a message instead of a silent cut). */
export const PAGE_SIZE = 1000;
export const LINKED_ITEM_MAX = 5000;
/** Recovery points listed by the database function (newest first; the newest setup point is always among them). */
export const SNAPSHOT_BATCH_LIMIT = 50;

/** The equality filter for the items the sync can ever touch: only the synced vendor's. */
export function linkedItemsFilter(): { consignor_id: string } {
    return { consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID };
}

/**
 * Reads every page of a query: `fetchPage(from, to)` returns up to `to - from + 1` rows. Stops at a short page, or
 * after `maxRows` (then `capped` is true, so the page can say the list is incomplete instead of cutting it silently).
 */
export async function fetchAllPages<T>(
    fetchPage: (from: number, to: number) => Promise<T[]>,
    pageSize = PAGE_SIZE,
    maxRows = LINKED_ITEM_MAX,
): Promise<{ rows: T[]; capped: boolean }> {
    const rows: T[] = [];
    for (let from = 0; from < maxRows; from += pageSize) {
        const page = await fetchPage(from, from + pageSize - 1);
        rows.push(...page);
        if (page.length < pageSize) return { rows, capped: false };
    }
    return { rows: rows.slice(0, maxRows), capped: true };
}

export type AlertRow = { id: string; kind: string; detail: unknown; created_at: string; acknowledged_at: string | null };
export type QueueRow = {
    id: string;
    item_id: string | null;
    delta: number;
    status: string;
    attempts: number;
    had_unknown_outcome: boolean | null;
    last_error: string | null;
    reason: string | null;
    created_at: string;
    first_attempt_at: string | null;
    items: { sku: string | null; name: string | null; shopify_product_id: string | null } | null;
};

/** A waiting change the server will never send (one row of shopify_stranded_outbox). */
export type StrandedRow = {
    id: string;
    itemId: string | null;
    sku: string | null;
    name: string | null;
    delta: number;
    createdAt: string;
    reason: string | null;
    isReversal: boolean;
    shopifyInventoryItemId: string;
    cause: string;
};

type StrandedDbRow = {
    id: string;
    item_id: string | null;
    sku: string | null;
    name: string | null;
    delta: number;
    created_at: string;
    reason: string | null;
    is_reversal: boolean;
    shopify_inventory_item_id: string;
    cause: string;
};

export function mapStrandedRows(rows: StrandedDbRow[] | null | undefined): StrandedRow[] {
    return (rows ?? []).map((r) => ({
        id: r.id,
        itemId: r.item_id,
        sku: r.sku,
        name: r.name,
        delta: r.delta,
        createdAt: r.created_at,
        reason: r.reason,
        isReversal: r.is_reversal === true,
        shopifyInventoryItemId: r.shopify_inventory_item_id,
        cause: r.cause,
    }));
}
export type ActivityRow = {
    id: string;
    item_id: string | null;
    direction: string;
    old_quantity: number | null;
    new_quantity: number | null;
    success: boolean;
    error_message: string | null;
    created_at: string;
    items: { sku: string | null; name: string | null } | null;
};
export type LinkedItem = { id: string; sku: string | null; name: string | null; quantity: number | null };
export type SnapshotBatch = { batchId: string; createdAt: string; kind: string; note: string | null; items: number };
