import { describe, expect, it } from 'vitest';
import {
    NO_RESPONSE_MESSAGE,
    QUANTITY_ADJUST_FIELD,
    SHOPIFY_SYNC_CONSIGNOR_ID,
    adjustmentFor,
    buildItemSubmission,
    countFailureMessage,
    describeAdjustError,
    isNoResponseError,
    parseAdjustResult,
    planItemWrite,
    refundRestockRequestId,
    remainingStagedChanges,
    splitStagedChanges,
    stagedAdjustRequestId,
} from '../../src/lib/syncedQuantity';
import { rememberRequests, scanAdjustment, subtractApplied } from '../../src/lib/scanInventoryBatch';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const synced = (quantity: number) => ({ quantity, sync_enabled: true, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID });

describe('adjustmentFor: one request id per user intent', () => {
    it('creates a new id for a new change', () => {
        const a = adjustmentFor(null, 12);
        expect(a.delta).toBe(12);
        expect(a.requestId).toMatch(UUID);
    });

    it('a retry of the same change reuses the id (same object)', () => {
        const first = adjustmentFor(null, 12);
        expect(adjustmentFor(first, 12)).toBe(first);
        expect(adjustmentFor(adjustmentFor(first, 12), 12).requestId).toBe(first.requestId);
    });

    it('a changed amount is a new intent with a new id', () => {
        const first = adjustmentFor(null, 12);
        const second = adjustmentFor(first, 13);
        expect(second.delta).toBe(13);
        expect(second.requestId).not.toBe(first.requestId);
    });
});

describe('item form: buildItemSubmission keeps the pending adjustment across retries', () => {
    it('reuses the pending id while the typed amount is unchanged', () => {
        const first = buildItemSubmission(synced(5), { quantity: 5 }, 12, null);
        const retry = buildItemSubmission(synced(5), { quantity: 5 }, 12, first.adjustment ?? null);
        expect(first.adjustment?.requestId).toMatch(UUID);
        expect(retry.adjustment?.requestId).toBe(first.adjustment?.requestId);
    });

    it('a new amount gets a new id', () => {
        const first = buildItemSubmission(synced(5), { quantity: 5 }, 12, null);
        const changed = buildItemSubmission(synced(5), { quantity: 5 }, 10, first.adjustment ?? null);
        expect(changed.adjustment?.requestId).not.toBe(first.adjustment?.requestId);
    });

    it('an ordinary item gets no adjustment at all', () => {
        const result = buildItemSubmission({ sync_enabled: false, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID }, { quantity: 5 }, 12, null);
        expect(result.adjustment).toBeUndefined();
    });
});

describe('planItemWrite carries the request id to the RPC call', () => {
    it('passes the adjustment through unchanged', () => {
        const adjustment = adjustmentFor(null, 3);
        const plan = planItemWrite(synced(4), { name: 'x' } as { name: string; quantity?: number }, adjustment);
        expect(plan.ok && plan.adjustment).toBe(adjustment);
    });

    it('a zero amount means no RPC call', () => {
        const plan = planItemWrite(synced(4), { name: 'x' } as { name: string; quantity?: number }, adjustmentFor(null, 0));
        expect(plan.ok && plan.adjustment).toBeNull();
    });
});

describe('bulk edit: one id per staged row change, kept across a partial-failure retry', () => {
    const stage = (requestId: string, newValue: number) =>
        new Map([[QUANTITY_ADJUST_FIELD, { field: QUANTITY_ADJUST_FIELD, originalValue: 0, newValue, requestId }]]);

    it('staging the same amount again keeps the id; a new amount gets a new one', () => {
        const id = stagedAdjustRequestId(undefined, 4);
        expect(id).toMatch(UUID);
        expect(stagedAdjustRequestId({ newValue: 4, requestId: id }, 4)).toBe(id);
        expect(stagedAdjustRequestId({ newValue: 4, requestId: id }, 5)).not.toBe(id);
    });

    it('splitStagedChanges sends the staged id with the delta', () => {
        const { adjustment } = splitStagedChanges(stage('11111111-1111-4111-8111-111111111111', -2));
        expect(adjustment).toEqual({ delta: -2, requestId: '11111111-1111-4111-8111-111111111111' });
    });

    it('rows whose adjustment did not happen keep their id for the retry', () => {
        const staged = new Map([
            ['r1', stage('11111111-1111-4111-8111-111111111111', 2)],
            ['r2', stage('22222222-2222-4222-8222-222222222222', 3)],
        ]);
        const left = remainingStagedChanges(staged, [
            { id: 'r1', fieldsOk: true, deltaOk: true },
            { id: 'r2', fieldsOk: true, deltaOk: false },
        ]);
        expect([...left.keys()]).toEqual(['r2']);
        expect(splitStagedChanges(left.get('r2')!).adjustment?.requestId).toBe('22222222-2222-4222-8222-222222222222');
    });
});

describe('scan inventory: one id per batch entry', () => {
    const item = { id: 'a', quantity: 1, sync_enabled: true, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID };

    it('a failed entry keeps its id for the retry', () => {
        const first = scanAdjustment({ item, quantityChange: 2 }, 'add');
        const entry = { item, quantityChange: 2, request: first };
        expect(scanAdjustment(entry, 'add')).toBe(first);
        expect(scanAdjustment(entry, 'remove').requestId).not.toBe(first.requestId);
        expect(scanAdjustment(entry, 'remove').delta).toBe(-2);
    });

    it('rememberRequests stores the ids used on the entries still listed', () => {
        const request = scanAdjustment({ item, quantityChange: 2 }, 'add');
        const prepared = [{ item, quantityChange: 2, request }];
        expect(rememberRequests([{ item, quantityChange: 2 }], prepared)[0].request).toBe(request);
    });

    it('what is left of an entry that grew during the submit is a new intent (no id)', () => {
        const request = scanAdjustment({ item, quantityChange: 2 }, 'add');
        const left = subtractApplied([{ item, quantityChange: 4, request }], [{ item, quantityChange: 2, request }]);
        expect(left).toEqual([{ item, quantityChange: 2, request: undefined }]);
        // Same amount as the applied one, yet it must not be answered as a replay.
        expect(scanAdjustment(left[0], 'add').requestId).not.toBe(request.requestId);
    });
});

describe('refund restock: the id is derived from the refund line', () => {
    it('is a UUID, the same for the same refund line, different for another line or refund', async () => {
        const a = await refundRestockRequestId('9d1b0f9e-0000-4000-8000-000000000001', 'sale-item-1');
        expect(a).toMatch(UUID);
        expect(await refundRestockRequestId('9d1b0f9e-0000-4000-8000-000000000001', 'sale-item-1')).toBe(a);
        expect(await refundRestockRequestId('9d1b0f9e-0000-4000-8000-000000000001', 'sale-item-2')).not.toBe(a);
        expect(await refundRestockRequestId('9d1b0f9e-0000-4000-8000-000000000002', 'sale-item-1')).not.toBe(a);
    });
});

describe('a call that got no answer may have been applied', () => {
    it('recognises a dropped connection and gateway timeouts', () => {
        expect(isNoResponseError({ message: 'TypeError: Failed to fetch', code: '' }, 0)).toBe(true);
        expect(isNoResponseError({ message: 'FetchError: The user aborted a request.', code: '' }, 0)).toBe(true);
        expect(isNoResponseError({ message: 'upstream timeout', code: '' }, 504)).toBe(true);
        expect(isNoResponseError({ message: 'Not allowed', code: 'P0001' }, 400)).toBe(false);
        expect(isNoResponseError({ message: 'Item is not synced with Shopify', code: 'P0001' }, 400)).toBe(false);
    });

    it('says the change may have been applied and that trying again is safe', () => {
        expect(NO_RESPONSE_MESSAGE).toMatch(/may already have changed/);
        expect(NO_RESPONSE_MESSAGE).toMatch(/safe/);
        expect(describeAdjustError({ message: 'TypeError: Failed to fetch', code: '' }, 0)).toBe(NO_RESPONSE_MESSAGE);
    });

    it('never tells the user the count was not changed when it may have been', () => {
        const message = countFailureMessage({ error: NO_RESPONSE_MESSAGE, mayHaveApplied: true });
        expect(message).not.toMatch(/was not changed/);
        expect(message).toMatch(/may already have changed/);
        expect(countFailureMessage({ error: 'Not allowed', mayHaveApplied: false })).toMatch(/the count was not changed/);
    });
});

describe('parseAdjustResult', () => {
    it('reads the quantity and the replay flag', () => {
        expect(parseAdjustResult({ quantity: 22, replayed: true })).toEqual({ quantity: 22, replayed: true });
        expect(parseAdjustResult({ quantity: 22, replayed: false })).toEqual({ quantity: 22, replayed: false });
        expect(parseAdjustResult(null)).toEqual({ quantity: null, replayed: false });
    });
});
