// Quantity rules for items synced with Shopify.
//
// "Synced" has one definition, the same one the database uses
// (public.shopify_sync_consignor_id()): sync_enabled is true AND the item belongs to the
// sync vendor. Flags left on other vendors' items by the retired sync are inert, and an
// item object with no consignor_id is treated as not synced.
//
// The database rejects direct quantity writes on synced items; their quantity changes go
// through the adjust_synced_item_quantity RPC as relative deltas so each is queued for
// Shopify.

/** Must equal the UUID returned by shopify_sync_consignor_id() (checked by a test). */
export const SHOPIFY_SYNC_CONSIGNOR_ID = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8';

export interface SyncedItemFields {
    sync_enabled?: boolean | null;
    consignor_id?: string | null;
}

export interface SyncedQuantityItem extends SyncedItemFields {
    quantity: number;
}

export type QuantityAdjustReason = 'manual_edit' | 'bulk_edit' | 'scan_inventory' | 'refund_restock';

export function isSyncedItem(item: SyncedItemFields): boolean {
    return item.sync_enabled === true && item.consignor_id === SHOPIFY_SYNC_CONSIGNOR_ID;
}

/**
 * For a synced item, removes `quantity` from an update and returns the delta to apply
 * separately. For any other item returns the updates object itself (same reference) and
 * delta 0.
 */
export function splitQuantityUpdate<T extends { quantity?: number }>(
    item: SyncedQuantityItem,
    updates: T
): { updates: T | Omit<T, 'quantity'>; delta: number } {
    if (!isSyncedItem(item)) {
        return { updates, delta: 0 };
    }
    const { quantity, ...rest } = updates;
    const delta = typeof quantity === 'number' ? quantity - item.quantity : 0;
    return { updates: rest, delta };
}

/** True when the register may add `requested` units of `item` to the cart. */
export function canSellQuantity(item: SyncedQuantityItem, requested: number): boolean {
    if (isSyncedItem(item)) return true;
    return requested <= item.quantity;
}

export function belowZeroWarning(item: SyncedQuantityItem, requested: number): string | null {
    if (isSyncedItem(item) && requested > item.quantity) {
        return `Count shows ${item.quantity} — selling anyway`;
    }
    return null;
}

/** Shown when the database says the item is no longer synced (its state changed since the screen loaded). */
export const SYNC_STATE_CHANGED_MESSAGE =
    'This item\'s Shopify sync status changed since this screen loaded. Reload the page and try again.';

/** Shown when other fields saved but the count adjustment did not. */
export function countNotChangedMessage(reason: string): string {
    return `Other changes were saved, but the count was not changed. ${reason}`;
}

/**
 * Turns a failure from the adjustment RPC, or from the database's direct-write guard, into a
 * message for the person using the screen. Both mean the item's sync state is not what the
 * screen thought, so the answer is the same: reload.
 */
export function describeAdjustError(error: { message?: string } | null | undefined): string {
    const message = error?.message || '';
    if (message.includes('synced with Shopify')) return SYNC_STATE_CHANGED_MESSAGE;
    return message || 'The adjustment failed.';
}
