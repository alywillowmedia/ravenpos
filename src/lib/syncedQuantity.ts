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

// ---------------------------------------------------------------------------
// Typed adjustments: for a synced item the amount a person types travels unchanged to the
// RPC. Counts are never subtracted from a second snapshot.
// ---------------------------------------------------------------------------

/** Staged-change key used by bulk edit for a synced row's typed "Adjust by" amount. */
export const QUANTITY_ADJUST_FIELD = 'quantity_adjust';

/** Whole number (negative allowed), or null while the entry is empty, a lone "-", or not an integer. */
export function parseAdjustInput(raw: string): number | null {
    const trimmed = raw.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return null;
    return Number.parseInt(trimmed, 10);
}

/**
 * Turns form state into what the update API takes. A synced item sends its typed amount as
 * `quantityDelta` and no quantity; any other item (or a new one) sends its absolute quantity
 * and no delta.
 */
export function buildItemSubmission<T extends { quantity?: number }>(
    item: SyncedItemFields | undefined,
    fields: T,
    adjustBy: number
): { fields: T | Omit<T, 'quantity'>; quantityDelta?: number } {
    if (item && isSyncedItem(item)) {
        const { quantity: _ignored, ...rest } = fields;
        void _ignored;
        return { fields: rest, quantityDelta: adjustBy };
    }
    return { fields };
}

export type ItemWritePlan<T> =
    | { ok: true; fields: T | Omit<T, 'quantity'>; delta: number; droppedQuantity: boolean }
    | { ok: false; error: string };

/**
 * Decides how an update is written, given the item's current classification.
 * - synced + typed delta: fields without quantity, delta as typed.
 * - synced + absolute quantity and no delta (a programming error or a stale screen): the
 *   quantity is dropped and flagged; no delta is ever derived from it.
 * - delta supplied but the item is not synced (state changed since the screen loaded): refused.
 * - otherwise the updates object is returned untouched.
 */
export function planItemWrite<T extends { quantity?: number }>(
    item: SyncedItemFields,
    updates: T,
    quantityDelta: number | undefined
): ItemWritePlan<T> {
    const synced = isSyncedItem(item);
    if (quantityDelta !== undefined && !synced) {
        return { ok: false, error: SYNC_STATE_CHANGED_MESSAGE };
    }
    if (!synced) {
        return { ok: true, fields: updates, delta: 0, droppedQuantity: false };
    }
    const { quantity, ...rest } = updates;
    return {
        ok: true,
        fields: rest,
        delta: quantityDelta ?? 0,
        droppedQuantity: quantityDelta === undefined && quantity !== undefined,
    };
}

/** Separates a bulk-edit row's staged changes into field changes and the typed delta. */
export function splitStagedChanges(
    staged: Map<string, { field: string; newValue: unknown }>
): { changes: Record<string, unknown>; quantityDelta: number | undefined } {
    const changes: Record<string, unknown> = {};
    let quantityDelta: number | undefined;
    staged.forEach((change) => {
        if (change.field === QUANTITY_ADJUST_FIELD) {
            quantityDelta = Number(change.newValue);
        } else {
            changes[change.field] = change.newValue;
        }
    });
    return { changes, quantityDelta };
}

/**
 * PostgREST `or` expression for register search: stocked items, plus synced items at any count.
 * Pass it to its own .or() call so it is ANDed with the name filter.
 */
export function sellableItemsFilter(): string {
    return `quantity.gt.0,and(sync_enabled.eq.true,consignor_id.eq.${SHOPIFY_SYNC_CONSIGNOR_ID})`;
}

// ---------------------------------------------------------------------------
// Partial bulk saves: a retry may only resend what did not happen.
// ---------------------------------------------------------------------------

/** What a bulk update actually did for one row. `deltaOk` is null when no adjustment was requested. */
export interface ItemWriteOutcome {
    id: string;
    fieldsOk: boolean;
    deltaOk: boolean | null;
}

/**
 * Staged bulk-edit changes that remain after these outcomes: field entries go once the field
 * write succeeded, the typed adjustment goes once it was applied, rows with nothing left are
 * removed, and rows with no outcome (not attempted) are untouched. The input is not mutated.
 */
export function remainingStagedChanges<C extends { field: string }>(
    staged: Map<string, Map<string, C>>,
    outcomes: ItemWriteOutcome[]
): Map<string, Map<string, C>> {
    const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
    const remaining = new Map<string, Map<string, C>>();
    staged.forEach((changes, itemId) => {
        const outcome = byId.get(itemId);
        if (!outcome) {
            remaining.set(itemId, new Map(changes));
            return;
        }
        const kept = new Map<string, C>();
        changes.forEach((change, key) => {
            const isAdjust = change.field === QUANTITY_ADJUST_FIELD;
            const done = isAdjust ? outcome.deltaOk === true : outcome.fieldsOk;
            if (!done) kept.set(key, change);
        });
        if (kept.size > 0) remaining.set(itemId, kept);
    });
    return remaining;
}

/** The "Adjust by" text after a save: reset once it went through, kept for a retry after a failure. */
export function nextAdjustInput(result: { error: string | null }, current: string): string {
    return result.error ? current : '0';
}
