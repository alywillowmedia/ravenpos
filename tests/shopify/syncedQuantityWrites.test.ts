import { describe, expect, it } from 'vitest';
import {
    QUANTITY_ADJUST_FIELD,
    SHOPIFY_SYNC_CONSIGNOR_ID,
    SYNC_STATE_CHANGED_MESSAGE,
    buildItemSubmission,
    parseAdjustInput,
    planItemWrite,
    sellableItemsFilter,
    splitStagedChanges,
} from '../../src/lib/syncedQuantity';
import { runScanBatch } from '../../src/lib/scanInventoryBatch';

const synced = (quantity: number) => ({ quantity, sync_enabled: true, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID });
const plain = (quantity: number) => ({ quantity, sync_enabled: false, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID });
const legacy = (quantity: number) => ({ quantity, sync_enabled: true, consignor_id: '11111111-1111-1111-1111-111111111111' });

describe('parseAdjustInput', () => {
    it('accepts whole numbers including negatives', () => {
        expect(parseAdjustInput('2')).toBe(2);
        expect(parseAdjustInput('-3')).toBe(-3);
        expect(parseAdjustInput('0')).toBe(0);
    });

    it('does not coerce an incomplete or invalid entry to 0', () => {
        expect(parseAdjustInput('-')).toBeNull();
        expect(parseAdjustInput('')).toBeNull();
        expect(parseAdjustInput('1.5')).toBeNull();
        expect(parseAdjustInput('abc')).toBeNull();
    });
});

describe('buildItemSubmission', () => {
    it('for a synced item sends the typed amount unchanged and no quantity', () => {
        const result = buildItemSubmission(synced(5), { name: 'x', quantity: 5 }, 2);
        expect(result.quantityDelta).toBe(2);
        expect(result.fields).toEqual({ name: 'x' });
        expect('quantity' in result.fields).toBe(false);
    });

    it('does not depend on the count the item currently has', () => {
        expect(buildItemSubmission(synced(5), { quantity: 5 }, 2).quantityDelta).toBe(2);
        expect(buildItemSubmission(synced(4), { quantity: 4 }, 2).quantityDelta).toBe(2);
        expect(buildItemSubmission(synced(5), { quantity: 5 }, -3).quantityDelta).toBe(-3);
    });

    it('for an ordinary item keeps the absolute quantity and sends no delta', () => {
        const fields = { name: 'x', quantity: 7 };
        const result = buildItemSubmission(plain(5), fields, 2);
        expect(result.fields).toBe(fields);
        expect(result.quantityDelta).toBeUndefined();
    });

    it('treats a legacy-flagged item of another vendor and a new item as ordinary', () => {
        const fields = { quantity: 3 };
        expect(buildItemSubmission(legacy(5), fields, 2).quantityDelta).toBeUndefined();
        expect(buildItemSubmission(undefined, fields, 0).fields).toBe(fields);
    });
});

describe('planItemWrite', () => {
    it('synced item with a delta: drops any quantity, applies the delta as given', () => {
        const plan = planItemWrite(synced(4), { name: 'x', quantity: 9 }, 2);
        expect(plan).toEqual({ ok: true, fields: { name: 'x' }, delta: 2, droppedQuantity: false });
    });

    it('synced item with an absolute quantity and no delta: quantity dropped, flagged, no delta derived', () => {
        const plan = planItemWrite(synced(4), { name: 'x', quantity: 9 }, undefined);
        expect(plan).toEqual({ ok: true, fields: { name: 'x' }, delta: 0, droppedQuantity: true });
    });

    it('synced item with fields only is a plain field write', () => {
        const plan = planItemWrite(synced(4), { name: 'x' } as { name: string; quantity?: number }, undefined);
        expect(plan).toEqual({ ok: true, fields: { name: 'x' }, delta: 0, droppedQuantity: false });
    });

    it('a delta for an item that is not synced (state changed) is refused with the reload message', () => {
        expect(planItemWrite(plain(4), { name: 'x' } as { quantity?: number }, 2)).toEqual({ ok: false, error: SYNC_STATE_CHANGED_MESSAGE });
        expect(planItemWrite(legacy(4), { name: 'x' } as { quantity?: number }, 2)).toEqual({ ok: false, error: SYNC_STATE_CHANGED_MESSAGE });
    });

    it('ordinary item without a delta passes the same updates object through', () => {
        const updates = { quantity: 9 };
        const plan = planItemWrite(plain(4), updates, undefined);
        expect(plan.ok && plan.fields).toBe(updates);
        expect(plan.ok && plan.delta).toBe(0);
    });
});

describe('splitStagedChanges (bulk edit)', () => {
    const staged = (entries: Array<[string, unknown]>) =>
        new Map(entries.map(([field, newValue]) => [field, { field, originalValue: null, newValue }]));

    it('keeps an absolute quantity for ordinary rows', () => {
        expect(splitStagedChanges(staged([['quantity', 9], ['price', 3]]))).toEqual({
            changes: { quantity: 9, price: 3 },
            quantityDelta: undefined,
        });
    });

    it('keeps the typed delta for synced rows, apart from the field changes', () => {
        expect(splitStagedChanges(staged([[QUANTITY_ADJUST_FIELD, -2], ['price', 3]]))).toEqual({
            changes: { price: 3 },
            quantityDelta: -2,
        });
    });

    it('is independent of any item list, so a cache refresh cannot change the delta', () => {
        const map = staged([[QUANTITY_ADJUST_FIELD, 4]]);
        expect(splitStagedChanges(map).quantityDelta).toBe(4);
        expect(splitStagedChanges(map).quantityDelta).toBe(4);
    });
});

describe('sellableItemsFilter', () => {
    it('is the exact PostgREST or-expression: stocked, or synced by the single definition', () => {
        expect(sellableItemsFilter()).toBe(
            `quantity.gt.0,and(sync_enabled.eq.true,consignor_id.eq.${SHOPIFY_SYNC_CONSIGNOR_ID})`
        );
    });
});

describe('runScanBatch', () => {
    type Entry = { id: string; change: number };
    const entries: Entry[] = [{ id: 'a', change: 1 }, { id: 'b', change: 2 }, { id: 'c', change: 3 }];

    it('applies each entry once; a failure does not re-apply the others on retry', async () => {
        const calls: string[] = [];
        let failB = true;
        const apply = async (e: Entry) => {
            calls.push(e.id);
            return e.id === 'b' && failB ? 'boom' : null;
        };

        const first = await runScanBatch(entries, apply);
        expect(first.applied.map((e) => e.id)).toEqual(['a', 'c']);
        expect(first.failed).toEqual([{ entry: entries[1], error: 'boom' }]);
        expect(calls).toEqual(['a', 'b', 'c']);

        failB = false;
        const second = await runScanBatch(first.failed.map((f) => f.entry), apply);
        expect(second.applied.map((e) => e.id)).toEqual(['b']);
        expect(second.failed).toEqual([]);
        expect(calls).toEqual(['a', 'b', 'c', 'b']);
    });

    it('treats a thrown error as a failure of that entry only', async () => {
        const result = await runScanBatch(entries, async (e) => {
            if (e.id === 'a') throw new Error('network');
            return null;
        });
        expect(result.applied.map((e) => e.id)).toEqual(['b', 'c']);
        expect(result.failed[0].error).toBe('network');
    });
});
