import { describe, expect, it } from 'vitest';
import {
    QUANTITY_ADJUST_FIELD,
    adjustmentFor,
    SHOPIFY_SYNC_CONSIGNOR_ID,
    SYNC_STATE_CHANGED_MESSAGE,
    buildItemSubmission,
    parseAdjustInput,
    nextAdjustInput,
    planItemWrite,
    remainingStagedChanges,
    sellableItemsFilter,
    splitStagedChanges,
} from '../../src/lib/syncedQuantity';
import { runScanBatch, subtractApplied } from '../../src/lib/scanInventoryBatch';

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
        const result = buildItemSubmission(synced(5), { name: 'x', quantity: 5 }, 2, null);
        expect(result.adjustment?.delta).toBe(2);
        expect(result.fields).toEqual({ name: 'x' });
        expect('quantity' in result.fields).toBe(false);
    });

    it('does not depend on the count the item currently has', () => {
        expect(buildItemSubmission(synced(5), { quantity: 5 }, 2, null).adjustment?.delta).toBe(2);
        expect(buildItemSubmission(synced(4), { quantity: 4 }, 2, null).adjustment?.delta).toBe(2);
        expect(buildItemSubmission(synced(5), { quantity: 5 }, -3, null).adjustment?.delta).toBe(-3);
    });

    it('for an ordinary item keeps the absolute quantity and sends no delta', () => {
        const fields = { name: 'x', quantity: 7 };
        const result = buildItemSubmission(plain(5), fields, 2, null);
        expect(result.fields).toBe(fields);
        expect(result.adjustment).toBeUndefined();
    });

    it('treats a legacy-flagged item of another vendor and a new item as ordinary', () => {
        const fields = { quantity: 3 };
        expect(buildItemSubmission(legacy(5), fields, 2, null).adjustment).toBeUndefined();
        expect(buildItemSubmission(undefined, fields, 0, null).fields).toBe(fields);
    });
});

describe('planItemWrite', () => {
    it('synced item with a delta: drops any quantity, applies the delta as given', () => {
        const adjustment = adjustmentFor(null, 2);
        const plan = planItemWrite(synced(4), { name: 'x', quantity: 9 }, adjustment);
        expect(plan).toEqual({ ok: true, fields: { name: 'x' }, adjustment, droppedQuantity: false });
    });

    it('synced item with an absolute quantity and no delta: quantity dropped, flagged, no delta derived', () => {
        const plan = planItemWrite(synced(4), { name: 'x', quantity: 9 }, undefined);
        expect(plan).toEqual({ ok: true, fields: { name: 'x' }, adjustment: null, droppedQuantity: true });
    });

    it('synced item with fields only is a plain field write', () => {
        const plan = planItemWrite(synced(4), { name: 'x' } as { name: string; quantity?: number }, undefined);
        expect(plan).toEqual({ ok: true, fields: { name: 'x' }, adjustment: null, droppedQuantity: false });
    });

    it('a delta for an item that is not synced (state changed) is refused with the reload message', () => {
        expect(planItemWrite(plain(4), { name: 'x' } as { quantity?: number }, adjustmentFor(null, 2))).toEqual({ ok: false, error: SYNC_STATE_CHANGED_MESSAGE });
        expect(planItemWrite(legacy(4), { name: 'x' } as { quantity?: number }, adjustmentFor(null, 2))).toEqual({ ok: false, error: SYNC_STATE_CHANGED_MESSAGE });
    });

    it('ordinary item without a delta passes the same updates object through', () => {
        const updates = { quantity: 9 };
        const plan = planItemWrite(plain(4), updates, undefined);
        expect(plan.ok && plan.fields).toBe(updates);
        expect(plan.ok && plan.adjustment).toBeNull();
    });
});

describe('splitStagedChanges (bulk edit)', () => {
    const REQ = '33333333-3333-4333-8333-333333333333';
    const staged = (entries: Array<[string, unknown]>) =>
        new Map(entries.map(([field, newValue]) => [field, { field, originalValue: null, newValue, requestId: REQ }]));

    it('keeps an absolute quantity for ordinary rows', () => {
        expect(splitStagedChanges(staged([['quantity', 9], ['price', 3]]))).toEqual({
            changes: { quantity: 9, price: 3 },
            adjustment: undefined,
        });
    });

    it('keeps the typed delta for synced rows, apart from the field changes', () => {
        expect(splitStagedChanges(staged([[QUANTITY_ADJUST_FIELD, -2], ['price', 3]]))).toEqual({
            changes: { price: 3 },
            adjustment: { delta: -2, requestId: REQ },
        });
    });

    it('is independent of any item list, so a cache refresh cannot change the delta or its id', () => {
        const map = staged([[QUANTITY_ADJUST_FIELD, 4]]);
        expect(splitStagedChanges(map).adjustment).toEqual({ delta: 4, requestId: REQ });
        expect(splitStagedChanges(map).adjustment).toEqual({ delta: 4, requestId: REQ });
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

describe('remainingStagedChanges (what a bulk retry may resend)', () => {
    const change = (field: string, newValue: unknown) => ({ field, originalValue: null, newValue });
    const build = () =>
        new Map([
            ['r1', new Map([['price', change('price', 5)], ['quantity', change('quantity', 9)]])],
            ['r2', new Map([['price', change('price', 6)]])],
            ['r3', new Map([[QUANTITY_ADJUST_FIELD, change(QUANTITY_ADJUST_FIELD, 2)], ['price', change('price', 7)]])],
        ]);
    const ok = (id: string, deltaOk: boolean | null = null) => ({ id, fieldsOk: true, deltaOk });

    it('all succeed: nothing stays staged', () => {
        const left = remainingStagedChanges(build(), [ok('r1'), ok('r2'), ok('r3', true)]);
        expect(left.size).toBe(0);
    });

    it('row 2 fails entirely: only row 2 stays staged', () => {
        const left = remainingStagedChanges(build(), [ok('r1'), { id: 'r2', fieldsOk: false, deltaOk: null }, ok('r3', true)]);
        expect([...left.keys()]).toEqual(['r2']);
        expect([...left.get('r2')!.keys()]).toEqual(['price']);
    });

    it('synced row, adjustment applied but field write failed: fields stay, the delta does not', () => {
        const left = remainingStagedChanges(build(), [ok('r1'), ok('r2'), { id: 'r3', fieldsOk: false, deltaOk: true }]);
        expect([...left.keys()]).toEqual(['r3']);
        expect([...left.get('r3')!.keys()]).toEqual(['price']);
    });

    it('synced row, fields saved but adjustment failed: only the delta stays', () => {
        const left = remainingStagedChanges(build(), [ok('r1'), ok('r2'), { id: 'r3', fieldsOk: true, deltaOk: false }]);
        expect([...left.keys()]).toEqual(['r3']);
        expect([...left.get('r3')!.keys()]).toEqual([QUANTITY_ADJUST_FIELD]);
    });

    it('rows without an outcome (not attempted) keep everything, and the input map is not mutated', () => {
        const staged = build();
        const left = remainingStagedChanges(staged, [ok('r1')]);
        expect([...left.keys()]).toEqual(['r2', 'r3']);
        expect(left.get('r3')!.size).toBe(2);
        expect(staged.size).toBe(3);
    });
});

describe('nextAdjustInput', () => {
    it('resets to 0 once the save went through, keeps the typed value after a failure', () => {
        expect(nextAdjustInput({ error: null }, '-3')).toBe('0');
        expect(nextAdjustInput({ error: 'Other changes were saved, but the count was not changed.' }, '-3')).toBe('-3');
    });
});

describe('subtractApplied (scan entries edited while a submit ran)', () => {
    const entry = (id: string, quantityChange: number) => ({ item: { id }, quantityChange });

    it('drops an entry whose applied amount is still its amount', () => {
        expect(subtractApplied([entry('a', 2), entry('b', 1)], [entry('a', 2)])).toEqual([entry('b', 1)]);
    });

    it('keeps the difference when the amount grew after it was applied', () => {
        expect(subtractApplied([entry('a', 5)], [entry('a', 2)])).toEqual([entry('a', 3)]);
    });

    it('leaves unapplied entries alone', () => {
        expect(subtractApplied([entry('a', 2)], [])).toEqual([entry('a', 2)]);
    });
});
