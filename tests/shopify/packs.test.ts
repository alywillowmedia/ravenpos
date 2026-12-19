import { describe, expect, it } from 'vitest';
import {
    PACK_ALERT_WORDS,
    PACK_SKIP_WORDS,
    countsTowardStock,
    packAdjustHint,
    packAwareAlertText,
    packAwareSkipText,
    packChangeText,
    packLinkText,
    parsePackStatus,
    sumStock,
} from '../../src/lib/packs';
import { alertKindText, skipReasonText } from '../../src/lib/shopifySyncView';

const base = { itemId: 'i', sku: 's', name: 'Set of 12 Bars', oldQuantity: 5, newQuantity: null, packSize: 12, singleItemId: 'x', voidedRows: 0, reason: null };

describe('countsTowardStock', () => {
    it('leaves packs out', () => {
        expect(countsTowardStock({ pack_of_item_id: 'x' })).toBe(false);
        expect(countsTowardStock({})).toBe(true);
        expect(countsTowardStock({ pack_of_item_id: null })).toBe(true);
    });
});

describe('packAdjustHint', () => {
    it('says what the single changes by', () => {
        expect(packAdjustHint(12, 'Individual Bar', 1)).toBe('Adjusting by 1 changes Individual Bar by 12');
        expect(packAdjustHint(12, 'Individual Bar', -2)).toBe('Adjusting by -2 changes Individual Bar by -24');
    });
});

describe('packChangeText', () => {
    it('writes the brief cases', () => {
        expect(packChangeText({ ...base, change: 'became_pack' })).toBe('Set of 12 Bars will become a pack of 12 × its single; its own count of 5 will be dropped');
        expect(packChangeText({ ...base, change: 'became_pack', voidedRows: 2 })).toBe(
            'Set of 12 Bars will become a pack of 12 × its single; its own count of 5 will be dropped, and 2 unsent changes for it will be dropped',
        );
        expect(packChangeText({ ...base, change: 'became_pack', voidedRows: 1 })).toBe(
            'Set of 12 Bars will become a pack of 12 × its single; its own count of 5 will be dropped, and 1 unsent change for it will be dropped',
        );
        expect(packChangeText({ ...base, change: 'no_longer_pack' })).toBe('Set of 12 Bars is no longer a pack; it keeps its own count again');
        expect(packChangeText({ ...base, change: 'unsupported', reason: 'single_not_synced' })).toBe('Set of 12 Bars is a Shopify bundle, but its single is not synced in RavenPOS');
        expect(packChangeText({ ...base, change: 'unsupported', reason: 'multi_component' })).toBe('Set of 12 Bars is a Shopify bundle of several items; RavenPOS leaves it alone');
    });
    it('writes the other cases', () => {
        expect(packChangeText({ ...base, change: 'size_changed' })).toBe('Set of 12 Bars is now a pack of 12');
        expect(packChangeText({ ...base, change: 'single_changed' })).toBe('Set of 12 Bars now counts from a different single');
        expect(packChangeText({ ...base, change: 'supported_again' })).toBe('Set of 12 Bars is no longer a Shopify bundle RavenPOS has to skip');
        expect(packChangeText({ ...base, change: 'cleared_not_synced' })).toBe('Set of 12 Bars has sync off, so it is no longer treated as a pack');
        expect(packChangeText({ ...base, change: 'unsupported', reason: 'invalid_component' })).toBe("Set of 12 Bars is a Shopify bundle RavenPOS can't use as a pack");
        expect(packChangeText({ ...base, change: 'unsupported', reason: null })).toBe("Set of 12 Bars is a Shopify bundle RavenPOS can't use as a pack");
    });
});

describe('sumStock', () => {
    it('leaves packs out of value and units', () => {
        const r = sumStock([
            { price: 12.75, quantity: 30 },
            { price: 153, quantity: 2, pack_of_item_id: 's' },
        ]);
        expect(r.value).toBe(382.5);
        expect(r.units).toBe(30);
    });
});

describe('words', () => {
    it('has the pack alert and skip words, falling back to the shared ones', () => {
        expect(PACK_ALERT_WORDS.pack_unsupported).toBe('A Shopify bundle could not be set up as a pack');
        expect(packAwareAlertText('pack_unsupported')).toBe('A Shopify bundle could not be set up as a pack');
        expect(packAwareAlertText('sync_paused')).toBe(alertKindText('sync_paused'));
        expect(PACK_SKIP_WORDS.pack_single_not_synced).toBe('This is a pack; turn sync on for its single first');
        expect(PACK_SKIP_WORDS.pack_unsupported).toBe("This Shopify bundle can't be used as a pack");
        expect(PACK_SKIP_WORDS.pack).toBe('Already set up as a pack');
        expect(packAwareSkipText('pack')).toBe('Already set up as a pack');
        expect(packAwareSkipText('untracked')).toBe(skipReasonText('untracked'));
    });
});

describe('packLinkText', () => {
    const item = { name: 'Set of 12 Bars' };
    it('describes a pack row', () => {
        expect(packLinkText({ item, single: { name: 'Individual Bar' }, packSize: 12 })).toBe('Set of 12 Bars → counts from Individual Bar × 12');
        expect(packLinkText({ item, single: null, packSize: 12 })).toBe('Set of 12 Bars → no single in RavenPOS');
        expect(packLinkText({ item, single: { name: 'Individual Bar' }, packSize: null })).toBe("Set of 12 Bars → Shopify bundle RavenPOS can't use");
    });
});

describe('parsePackStatus', () => {
    it('treats missing fields as empty', () => {
        expect(parsePackStatus(null)).toEqual({ packs: [], unsupportedPacks: [] });
        expect(parsePackStatus({ linked: 3 })).toEqual({ packs: [], unsupportedPacks: [] });
        expect(parsePackStatus({ packs: 'x', unsupportedPacks: {} })).toEqual({ packs: [], unsupportedPacks: [] });
    });
    it('keeps lists', () => {
        const p = { itemId: 'a', sku: 's', name: 'n', packSize: 12, singleSku: 'x', singleTracked: false, quantity: 2 };
        expect(parsePackStatus({ packs: [p], unsupportedPacks: [{ itemId: 'b', sku: 't', reason: 'multi_component' }] })).toEqual({
            packs: [p],
            unsupportedPacks: [{ itemId: 'b', sku: 't', reason: 'multi_component' }],
        });
    });
});

describe('consignor report inventory sums', () => {
    it('leaves a pack row out of units and value', async () => {
        const { sumInventoryUnits, sumInventoryValue } = await import('../../src/lib/consignorReports');
        const items = [
            { price: 12.75, quantity: 30 },
            { price: 153, quantity: 2, pack_of_item_id: 's' },
        ] as never;
        expect(sumInventoryUnits(items)).toBe(30);
        expect(sumInventoryValue(items)).toBe(382.5);
    });
});
