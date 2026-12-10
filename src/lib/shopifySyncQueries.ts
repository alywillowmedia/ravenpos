// What the Shopify sync page reads. The page only ever reads these tables (admins have read access);
// every change goes through the shopify-sync-admin function.

export const ALERT_COLUMNS = 'id, kind, detail, created_at, acknowledged_at';
export const QUEUE_COLUMNS =
    'id, item_id, delta, status, attempts, had_unknown_outcome, last_error, reason, created_at, first_attempt_at, items(sku, name, shopify_product_id)';
export const ACTIVITY_COLUMNS = 'id, item_id, direction, old_quantity, new_quantity, success, error_message, created_at, items(sku, name)';
export const LINKED_ITEM_COLUMNS = 'id, sku, name, quantity';
export const SNAPSHOT_COLUMNS = 'batch_id, created_at, note';

/** Statuses shown in the queue table. */
export const QUEUE_STATUSES_SHOWN = ['failed', 'needs_review'] as const;
export const ALERT_LIMIT = 50;
export const QUEUE_LIMIT = 200;
export const ACTIVITY_LIMIT = 50;
/** Linked items listed for the pilot picker and "enable the rest". */
export const LINKED_ITEM_LIMIT = 1000;
/** Recovery points listed (newest first). */
export const SNAPSHOT_BATCH_LIMIT = 6;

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
export type SnapshotBatch = { batchId: string; createdAt: string; note: string | null; items: number };
