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

/**
 * True when a delete was refused because the synced item still has changes that have not reached Shopify
 * (the database's items_shopify_delete_guard). Only this refusal is shown on the delete screens, so every
 * other delete behaves exactly as before.
 */
export function isSyncedDeleteRefusal(message: string | null | undefined): boolean {
    return typeof message === 'string' && message.includes('changes that have not reached Shopify yet');
}

/** Shown when other fields saved but the count adjustment did not. */
export function countNotChangedMessage(reason: string): string {
    return `Other changes were saved, but the count was not changed. ${reason}`;
}

/**
 * Shown when an adjustment got no answer (the connection dropped or timed out): it may have been
 * applied. Every adjustment carries a request id that is reused when it is sent again, so the
 * database never applies the same change twice and trying again is safe.
 */
export const NO_RESPONSE_MESSAGE =
    'The connection dropped before the server answered, so the count may already have changed. ' +
    'Trying again is safe: the same change is never applied twice.';

/** HTTP statuses that mean "no answer from the database" (gateway errors and timeouts). */
const NO_RESPONSE_STATUSES = new Set([0, 408, 502, 503, 504, 520, 521, 522, 523, 524]);

/**
 * True when an RPC failure means the request may never have been answered: a network error or an
 * aborted request (supabase-js reports status 0 and an empty code) or a gateway timeout. A
 * database error (it has a SQLSTATE code) always got an answer. Only the adjustment call passes a
 * status, so every other path keeps its earlier messages.
 */
export function isNoResponseError(error: { message?: string; code?: string } | null | undefined, status?: number): boolean {
    if (!error || error.code) return false;
    return typeof status === 'number' && NO_RESPONSE_STATUSES.has(status);
}

/**
 * Turns a failure from the adjustment RPC, or from the database's direct-write guard, into a
 * message for the person using the screen. Both mean the item's sync state is not what the
 * screen thought, so the answer is the same: reload. A call that got no answer may have been
 * applied, and says so.
 */
export function describeAdjustError(error: { message?: string; code?: string } | null | undefined, status?: number): string {
    if (isNoResponseError(error, status)) return NO_RESPONSE_MESSAGE;
    const message = error?.message || '';
    if (message.includes('synced with Shopify')) return SYNC_STATE_CHANGED_MESSAGE;
    return message || 'The adjustment failed.';
}

/** The message for a count adjustment that failed after the other fields were saved. */
export function countFailureMessage(result: { error: string; mayHaveApplied: boolean }): string {
    if (result.mayHaveApplied) return `Other changes were saved. ${result.error}`;
    return countNotChangedMessage(result.error);
}

// ---------------------------------------------------------------------------
// Request ids: every call to adjust_synced_item_quantity carries one, generated once per user
// intent (when the change is staged) and reused on every retry of that same change. The
// database stamps it on the queued change and answers a second call with the same id as a
// replay, so a retry after a lost response never applies the change twice.
// ---------------------------------------------------------------------------

/** A typed count change together with the request id that makes it safe to send again. */
export interface QuantityAdjustment {
    readonly delta: number;
    readonly requestId: string;
}

export function newRequestId(): string {
    return globalThis.crypto.randomUUID();
}

/** The adjustment to send for `delta`: the pending one when it is the same change (a retry), otherwise a new one. */
export function adjustmentFor(pending: QuantityAdjustment | null | undefined, delta: number): QuantityAdjustment {
    if (pending && pending.delta === delta) return pending;
    return { delta, requestId: newRequestId() };
}

/**
 * Request id for one refund line's restock, derived from the refund and the sale line so that the
 * same refund line always yields the same id (name-based UUID, version 5 layout, SHA-1).
 */
export async function refundRestockRequestId(refundId: string, saleItemId: string): Promise<string> {
    const text = `ravenpos-refund-restock-v1:${refundId}:${saleItemId}`;
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)));
    const bytes = digest.slice(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Reads the adjust RPC's answer: {"quantity": n, "replayed": bool}. */
export function parseAdjustResult(data: unknown): { quantity: number | null; replayed: boolean } {
    if (!data || typeof data !== 'object') return { quantity: null, replayed: false };
    const { quantity, replayed } = data as { quantity?: unknown; replayed?: unknown };
    return { quantity: typeof quantity === 'number' ? quantity : null, replayed: replayed === true };
}

/** The request id for a bulk-edit row's staged "Adjust by" amount: kept while the amount is unchanged. */
export function stagedAdjustRequestId(existing: { newValue: unknown; requestId?: string } | undefined, newValue: unknown): string {
    if (existing && existing.requestId && existing.newValue === newValue) return existing.requestId;
    return newRequestId();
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
 * `adjustment` (keeping the pending request id when the amount is unchanged, so a retry is
 * recognised) and no quantity; any other item (or a new one) sends its absolute quantity and no
 * adjustment.
 */
export function buildItemSubmission<T extends { quantity?: number }>(
    item: SyncedItemFields | undefined,
    fields: T,
    adjustBy: number,
    pending: QuantityAdjustment | null
): { fields: T | Omit<T, 'quantity'>; adjustment?: QuantityAdjustment } {
    if (item && isSyncedItem(item)) {
        const { quantity: _ignored, ...rest } = fields;
        void _ignored;
        return { fields: rest, adjustment: adjustmentFor(pending, adjustBy) };
    }
    return { fields };
}

export type ItemWritePlan<T> =
    | { ok: true; fields: T | Omit<T, 'quantity'>; adjustment: QuantityAdjustment | null; droppedQuantity: boolean }
    | { ok: false; error: string };

/**
 * Decides how an update is written, given the item's current classification.
 * - synced + typed adjustment: fields without quantity, the adjustment (delta as typed, with its
 *   request id) unchanged; a zero amount means no adjustment call.
 * - synced + absolute quantity and no adjustment (a programming error or a stale screen): the
 *   quantity is dropped and flagged; no delta is ever derived from it.
 * - adjustment supplied but the item is not synced (state changed since the screen loaded): refused.
 * - otherwise the updates object is returned untouched.
 */
export function planItemWrite<T extends { quantity?: number }>(
    item: SyncedItemFields,
    updates: T,
    adjustment: QuantityAdjustment | undefined
): ItemWritePlan<T> {
    const synced = isSyncedItem(item);
    if (adjustment !== undefined && !synced) {
        return { ok: false, error: SYNC_STATE_CHANGED_MESSAGE };
    }
    if (!synced) {
        return { ok: true, fields: updates, adjustment: null, droppedQuantity: false };
    }
    const { quantity, ...rest } = updates;
    return {
        ok: true,
        fields: rest,
        adjustment: adjustment && adjustment.delta !== 0 ? adjustment : null,
        droppedQuantity: adjustment === undefined && quantity !== undefined,
    };
}

/** Separates a bulk-edit row's staged changes into field changes and the typed adjustment (with its request id). */
export function splitStagedChanges(
    staged: Map<string, { field: string; newValue: unknown; requestId?: string }>
): { changes: Record<string, unknown>; adjustment: QuantityAdjustment | undefined } {
    const changes: Record<string, unknown> = {};
    let adjustment: QuantityAdjustment | undefined;
    staged.forEach((change) => {
        if (change.field === QUANTITY_ADJUST_FIELD) {
            // The id was assigned when the amount was staged (stagedAdjustRequestId); one staged without
            // an id (never expected) still gets one, it just could not be recognised on a later retry.
            adjustment = { delta: Number(change.newValue), requestId: change.requestId ?? newRequestId() };
        } else {
            changes[change.field] = change.newValue;
        }
    });
    return { changes, adjustment };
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
