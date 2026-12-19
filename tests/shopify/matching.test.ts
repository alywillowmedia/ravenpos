import { describe, expect, it } from 'vitest';
import {
    buildLinkPreview,
    linkPreviewCsv,
    normalizeCode,
    type RavenItem,
} from '../../supabase/functions/_shared/shopifySync/matching.ts';
import type { ShopifyVariantRow } from '../../supabase/functions/_shared/shopifySync/types.ts';

const item = (id: string, sku: string, over: Partial<RavenItem> = {}): RavenItem => ({
    id,
    sku,
    name: `Item ${id}`,
    quantity: 3,
    ...over,
});
const variant = (id: string, barcode: string | null, over: Partial<ShopifyVariantRow> = {}): ShopifyVariantRow => ({
    productId: `p-${id}`,
    variantId: id,
    inventoryItemId: `inv-${id}`,
    barcode,
    sku: `shopify-sku-${id}`,
    title: `Variant ${id}`,
    tracked: true,
    available: 5,
    levelUpdatedAt: null,
    pack: null,
    multiComponent: false, isBundle: false,
    ...over,
});

describe('normalizeCode', () => {
    it('trims, upper-cases and maps null to empty', () => {
        expect(normalizeCode(' aly-lpu-001 ')).toBe('ALY-LPU-001');
        expect(normalizeCode(null)).toBe('');
    });
});

describe('buildLinkPreview', () => {
    it('matches case/whitespace-insensitively on barcode', () => {
        const p = buildLinkPreview([item('1', 'ALY-LPU-001')], [variant('v1', ' aly-lpu-001 ')]);
        expect(p.matched).toHaveLength(1);
        expect(p.matched[0].variant.variantId).toBe('v1');
        expect(p.ravenOnly).toEqual([]);
        expect(p.shopifyOnly).toEqual([]);
    });

    it('does not match on the Shopify sku when the variant has a barcode', () => {
        const p = buildLinkPreview([item('1', 'ALY-1')], [variant('v1', 'OTHER', { sku: 'ALY-1' })]);
        expect(p.matched).toEqual([]);
        expect(p.ravenOnly.map((i) => i.id)).toEqual(['1']);
        expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v1']);
    });

    it('puts duplicate barcodes in duplicateBarcodes with the item, not in matched', () => {
        const p = buildLinkPreview(
            [item('1', 'ALY-SAL-PEL')],
            [variant('v1', 'ALY-SAL-PEL'), variant('v2', 'aly-sal-pel ')],
        );
        expect(p.matched).toEqual([]);
        expect(p.untracked).toEqual([]);
        expect(p.shopifyOnly).toEqual([]);
        expect(p.ravenOnly).toEqual([]);
        expect(p.duplicateBarcodes).toHaveLength(1);
        expect(p.duplicateBarcodes[0].barcode).toBe('ALY-SAL-PEL');
        expect(p.duplicateBarcodes[0].item?.id).toBe('1');
        expect(p.duplicateBarcodes[0].variants.map((v) => v.variantId)).toEqual(['v1', 'v2']);
    });

    it('duplicate barcodes with no item have item null', () => {
        const p = buildLinkPreview([], [variant('v1', 'X'), variant('v2', 'x')]);
        expect(p.duplicateBarcodes[0].item).toBeNull();
    });

    it('sends REMOVE, blank and null barcodes to shopifyOnly, even when repeated', () => {
        const p = buildLinkPreview(
            [item('1', 'REMOVE')],
            [variant('v1', 'REMOVE'), variant('v2', 'remove'), variant('v3', null), variant('v4', '  ')],
        );
        expect(p.shopifyOnly.map((v) => v.variantId).sort()).toEqual(['v1', 'v2', 'v3', 'v4']);
        expect(p.duplicateBarcodes).toEqual([]);
        expect(p.matched).toEqual([]);
        expect(p.ravenOnly.map((i) => i.id)).toEqual(['1']);
    });

    it('items with blank or placeholder SKU never match and go to ravenOnly', () => {
        const p = buildLinkPreview([item('1', ''), item('2', '   '), item('3', 'Remove')], [variant('v1', '')]);
        expect(p.matched).toEqual([]);
        expect(p.ravenOnly.map((i) => i.id)).toEqual(['1', '2', '3']);
        expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v1']);
    });

    it('an item Shopify does not track is an ordinary match when Shopify holds a count for it', () => {
        const p = buildLinkPreview(
            [item('1', 'A'), item('2', 'B')],
            [variant('v1', 'A', { tracked: false, available: -86 }), variant('v2', 'B', { tracked: false, available: 0 })],
        );
        expect(p.matched.map((m) => m.item.id)).toEqual(['1', '2']);
        expect(p.matched[0].variant.available).toBe(-86);
        expect(p.untracked).toEqual([]);
    });

    it('a match with no count at the location goes to untracked only, tracked or not', () => {
        const p = buildLinkPreview(
            [item('1', 'A'), item('2', 'B')],
            [variant('v1', 'A', { tracked: false, available: null }), variant('v2', 'B', { available: null })],
        );
        expect(p.matched).toEqual([]);
        expect(p.untracked.map((u) => u.item.id)).toEqual(['1', '2']);
    });

    describe('blank barcode falls back to the Shopify sku', () => {
        it('matches on the sku when the barcode is null, empty or spaces', () => {
            const p = buildLinkPreview(
                [item('1', '809581213010'), item('2', 'aly-tea-fiy'), item('3', 'C')],
                [
                    variant('v1', null, { sku: '809581213010' }),
                    variant('v2', '', { sku: ' ALY-TEA-FIY ' }),
                    variant('v3', '   ', { sku: 'c' }),
                ],
            );
            expect(p.matched.map((m) => [m.item.id, m.variant.variantId])).toEqual([['1', 'v1'], ['2', 'v2'], ['3', 'v3']]);
            expect(p.ravenOnly).toEqual([]);
            expect(p.shopifyOnly).toEqual([]);
            expect(p.duplicateBarcodes).toEqual([]);
        });

        it('a barcode always wins: a blank-barcode variant sharing the code does not disturb the barcode match', () => {
            // Seen in the live store: Vetiver oil has barcode ALY-EVE-001, Evergold has that as its sku and no barcode.
            const p = buildLinkPreview(
                [item('1', 'ALY-EVE-001')],
                [variant('vetiver', 'ALY-EVE-001'), variant('evergold', null, { sku: 'ALY-EVE-001' })],
            );
            expect(p.matched.map((m) => m.variant.variantId)).toEqual(['vetiver']);
            expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['evergold']);
            expect(p.duplicateBarcodes).toEqual([]);
        });

        it('a sku that another variant also carries is not trusted: the item goes to duplicates, linked to neither', () => {
            // Variant a has its own barcode but the same sku as the blank-barcode variant b: the sku does not say which one the item is.
            const p = buildLinkPreview(
                [item('1', 'ALY-X')],
                [variant('a', 'UPC1', { sku: 'ALY-X' }), variant('b', null, { sku: 'aly-x' })],
            );
            expect(p.matched).toEqual([]);
            expect(p.untracked).toEqual([]);
            expect(p.ravenOnly).toEqual([]);
            expect(p.duplicateBarcodes.map((d) => [d.barcode, d.item?.id, d.variants.map((v) => v.variantId)])).toEqual([['ALY-X', '1', ['b']]]);
            expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['a']);
        });

        it('the variant with the barcode still matches its own item when its sku is shared', () => {
            const p = buildLinkPreview(
                [item('1', 'ALY-X'), item('2', 'UPC1')],
                [variant('a', 'UPC1', { sku: 'ALY-X' }), variant('b', null, { sku: 'ALY-X' })],
            );
            expect(p.matched.map((m) => [m.item.id, m.variant.variantId])).toEqual([['2', 'a']]);
            expect(p.duplicateBarcodes.map((d) => [d.item?.id, d.variants.map((v) => v.variantId)])).toEqual([['1', ['b']]]);
            expect(p.shopifyOnly).toEqual([]);
        });

        it('a shared sku that no item uses is just Shopify-only', () => {
            const p = buildLinkPreview([], [variant('a', 'UPC1', { sku: 'ALY-X' }), variant('b', null, { sku: 'ALY-X' })]);
            expect(p.duplicateBarcodes).toEqual([]);
            expect(p.shopifyOnly.map((v) => v.variantId).sort()).toEqual(['a', 'b']);
        });

        it('a duplicated barcode still wins over the sku: the sku variant stays out of the duplicate group', () => {
            const p = buildLinkPreview(
                [item('1', 'X')],
                [variant('v1', 'X'), variant('v2', 'x'), variant('v3', null, { sku: 'X' })],
            );
            expect(p.duplicateBarcodes).toHaveLength(1);
            expect(p.duplicateBarcodes[0].variants.map((v) => v.variantId)).toEqual(['v1', 'v2']);
            expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v3']);
            expect(p.matched).toEqual([]);
        });

        it('two blank-barcode variants sharing a sku that an item has are a duplicate group with the item', () => {
            const p = buildLinkPreview(
                [item('1', 'Z-CM5-ZC')],
                [variant('v1', null, { sku: 'Z-CM5-ZC' }), variant('v2', '', { sku: 'z-cm5-zc' })],
            );
            expect(p.matched).toEqual([]);
            expect(p.ravenOnly).toEqual([]);
            expect(p.duplicateBarcodes).toHaveLength(1);
            expect(p.duplicateBarcodes[0].barcode).toBe('Z-CM5-ZC');
            expect(p.duplicateBarcodes[0].item?.id).toBe('1');
            expect(p.duplicateBarcodes[0].variants.map((v) => v.variantId)).toEqual(['v1', 'v2']);
        });

        it('blank-barcode variants sharing a sku that no item has stay in shopifyOnly', () => {
            const p = buildLinkPreview([], [variant('v1', null, { sku: 'Z-CM5-ZC' }), variant('v2', null, { sku: 'Z-CM5-ZC' })]);
            expect(p.duplicateBarcodes).toEqual([]);
            expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v1', 'v2']);
        });

        it('a REMOVE barcode never falls back to the sku', () => {
            const p = buildLinkPreview([item('1', 'A')], [variant('v1', 'REMOVE', { sku: 'A' })]);
            expect(p.matched).toEqual([]);
            expect(p.ravenOnly.map((i) => i.id)).toEqual(['1']);
            expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v1']);
        });

        it('a blank, null or REMOVE sku never matches', () => {
            const p = buildLinkPreview(
                [item('1', 'REMOVE'), item('2', '')],
                [variant('v1', null, { sku: 'remove' }), variant('v2', null, { sku: null }), variant('v3', '', { sku: ' ' })],
            );
            expect(p.matched).toEqual([]);
            expect(p.duplicateBarcodes).toEqual([]);
            expect(p.shopifyOnly.map((v) => v.variantId).sort()).toEqual(['v1', 'v2', 'v3']);
        });

        it('items colliding after normalization do not match through the sku either', () => {
            const p = buildLinkPreview([item('1', 'abc'), item('2', 'ABC')], [variant('v1', null, { sku: 'ABC' })]);
            expect(p.matched).toEqual([]);
            expect(p.ravenOnly.map((i) => i.id)).toEqual(['1', '2']);
            expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v1']);
        });

        it('a sku match with no count at the location goes to untracked', () => {
            const p = buildLinkPreview([item('1', 'A')], [variant('v1', null, { sku: 'A', available: null })]);
            expect(p.matched).toEqual([]);
            expect(p.untracked.map((u) => u.variant.variantId)).toEqual(['v1']);
        });
    });

    it('item with no variant goes to ravenOnly', () => {
        const p = buildLinkPreview([item('1', 'A')], []);
        expect(p.ravenOnly.map((i) => i.id)).toEqual(['1']);
    });

    it('items colliding after normalization are all ravenOnly and match nothing', () => {
        const p = buildLinkPreview(
            [item('1', 'abc'), item('2', ' ABC '), item('3', 'Z')],
            [variant('v1', 'ABC'), variant('v2', 'Z')],
        );
        expect(p.ravenOnly.map((i) => i.id)).toEqual(['1', '2']);
        expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v1']);
        expect(p.matched.map((m) => m.item.id)).toEqual(['3']);
    });

    it('colliding items with a duplicate barcode stay partitioned (item null)', () => {
        const p = buildLinkPreview(
            [item('1', 'abc'), item('2', 'ABC')],
            [variant('v1', 'ABC'), variant('v2', 'abc')],
        );
        expect(p.ravenOnly.map((i) => i.id)).toEqual(['1', '2']);
        expect(p.duplicateBarcodes).toHaveLength(1);
        expect(p.duplicateBarcodes[0].item).toBeNull();
    });

    it('orders output by normalized code, ties by id', () => {
        const p = buildLinkPreview(
            [item('2', 'b'), item('1', 'B'), item('3', 'a')],
            [variant('v9', 'zz'), variant('v8', 'ZZ'), variant('v7', 'yy'), variant('v6', 'q')],
        );
        expect(p.ravenOnly.map((i) => i.id)).toEqual(['3', '1', '2']);
        expect(p.duplicateBarcodes[0].variants.map((v) => v.variantId)).toEqual(['v8', 'v9']);
        expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v6', 'v7']);
    });

    it('partition property on a 6-item mixed fixture', () => {
        const items = [item('1', 'A'), item('2', 'B'), item('3', 'C'), item('4', 'D'), item('5', 'E'), item('6', '')];
        const variants = [
            variant('v1', 'a'),
            variant('v2', 'B', { available: null }),
            variant('v3', 'C'),
            variant('v4', 'c'),
            variant('v5', 'ZZ'),
            variant('v6', null),
        ];
        const p = buildLinkPreview(items, variants);
        expect(p.matched.map((m) => m.item.id)).toEqual(['1']);
        expect(p.untracked.map((m) => m.item.id)).toEqual(['2']);
        expect(p.duplicateBarcodes.map((d) => d.item?.id)).toEqual(['3']);
        expect(p.ravenOnly.map((i) => i.id)).toEqual(['6', '4', '5']);
        expect(p.shopifyOnly.map((v) => v.variantId)).toEqual(['v6', 'v5']);
    });
});

describe('property: generated mixed fixture', () => {
    const items: RavenItem[] = [];
    const variants: ShopifyVariantRow[] = [];
    for (let i = 0; i < 300; i++) {
        const kind = i % 10;
        const code = `ALY-${String(i).padStart(4, '0')}`;
        if (kind === 0) {
            items.push(item(`i${i}`, code));
        } else if (kind === 1) {
            variants.push(variant(`v${i}`, code));
        } else if (kind === 2) {
            items.push(item(`i${i}`, code));
            variants.push(variant(`v${i}a`, code), variant(`v${i}b`, ` ${code.toLowerCase()}`));
        } else if (kind === 3) {
            items.push(item(`i${i}`, code));
            variants.push(variant(`v${i}`, code, { tracked: false }));
        } else if (kind === 4) {
            items.push(item(`i${i}`, code));
            variants.push(variant(`v${i}`, code, { available: null }));
        } else if (kind === 5) {
            items.push(item(`i${i}`, code), item(`j${i}`, code.toLowerCase()));
            variants.push(variant(`v${i}`, code));
        } else if (kind === 6) {
            items.push(item(`i${i}`, i % 20 === 6 ? '' : 'REMOVE'));
            variants.push(variant(`v${i}`, i % 20 === 6 ? null : 'remove'));
        } else if (kind === 7) {
            // Blank barcode: matched through the Shopify sku.
            items.push(item(`i${i}`, code));
            variants.push(variant(`v${i}`, null, { sku: code.toLowerCase() }));
        } else {
            items.push(item(`i${i}`, code));
            variants.push(variant(`v${i}`, code));
        }
    }

    it('every item and variant appears exactly once and inputs are not mutated', () => {
        const itemsBefore = JSON.stringify(items);
        const variantsBefore = JSON.stringify(variants);
        const p = buildLinkPreview(items, variants);
        expect(JSON.stringify(items)).toBe(itemsBefore);
        expect(JSON.stringify(variants)).toBe(variantsBefore);

        const itemIds = [
            ...p.matched.map((m) => m.item.id),
            ...p.ravenOnly.map((i) => i.id),
            ...p.untracked.map((u) => u.item.id),
            ...p.duplicateBarcodes.flatMap((d) => (d.item ? [d.item.id] : [])),
        ];
        expect([...itemIds].sort()).toEqual(items.map((i) => i.id).sort());

        const variantIds = [
            ...p.matched.map((m) => m.variant.variantId),
            ...p.untracked.map((u) => u.variant.variantId),
            ...p.shopifyOnly.map((v) => v.variantId),
            ...p.duplicateBarcodes.flatMap((d) => d.variants.map((v) => v.variantId)),
        ];
        expect([...variantIds].sort()).toEqual(variants.map((v) => v.variantId).sort());
        expect(p.matched.length).toBeGreaterThan(0);
        expect(p.duplicateBarcodes.length).toBeGreaterThan(0);
        expect(p.untracked.length).toBeGreaterThan(0);
    });

    it('is deterministic regardless of input order', () => {
        const a = buildLinkPreview(items, variants);
        const b = buildLinkPreview([...items].reverse(), [...variants].reverse());
        expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    });
});

describe('linkPreviewCsv', () => {
    it('has the header and one line per entry, quoting commas', () => {
        const p = buildLinkPreview(
            [item('1', 'A', { name: 'Vase, large', quantity: 2 }), item('2', 'Q'), item('3', 'D')],
            [variant('v1', 'A', { available: 4 }), variant('v2', 'S'), variant('v3', 'D'), variant('v4', 'd')],
        );
        const lines = linkPreviewCsv(p).split('\n');
        expect(lines[0]).toBe('category,sku,barcode,name,ravenpos_qty,shopify_available');
        expect(lines).toContain('matched,A,A,"Vase, large",2,4');
        expect(lines.filter((l) => l.startsWith('raven_only,'))).toEqual(['raven_only,Q,,Item 2,3,']);
        expect(lines.filter((l) => l.startsWith('shopify_only,'))).toHaveLength(1);
        expect(lines.filter((l) => l.startsWith('duplicate_barcode,'))).toHaveLength(2);
        expect(lines).toHaveLength(1 + 1 + 1 + 1 + 2);
    });

    it('escapes quotes and newlines and neutralizes formulas', () => {
        const p = buildLinkPreview(
            [
                item('1', 'A', { name: '=SUM(A1)' }),
                item('2', 'B', { name: 'say "hi"\nnow' }),
                item('3', 'C', { name: '@x' }),
                item('4', 'E', { name: '-1+1' }),
            ],
            [variant('v1', 'Z', { title: '+cmd' })],
        );
        const csv = linkPreviewCsv(p);
        expect(csv).toContain(",'=SUM(A1),");
        expect(csv).toContain('"say ""hi""\nnow"');
        expect(csv).toContain(",'@x,");
        expect(csv).toContain(",'-1+1,");
        expect(csv).toContain(",'+cmd,");
    });

    it('writes untracked lines with empty available when null', () => {
        const p = buildLinkPreview([item('1', 'A')], [variant('v1', 'A', { available: null })]);
        expect(linkPreviewCsv(p).split('\n')[1]).toBe('untracked,A,A,Item 1,3,');
    });
});

describe('a missing available count (undefined, not only null) is treated as no count', () => {
    // Shopify can omit the field entirely; a strict === null check treated undefined as a count.
    const missing = () => variant('u1', 'A', { available: undefined as unknown as null });

    it('the pair goes to untracked, never matched', () => {
        const p = buildLinkPreview([item('1', 'A')], [missing()]);
        expect(p.matched).toEqual([]);
        expect(p.untracked.map((u) => u.variant.variantId)).toEqual(['u1']);
    });

    it('the CSV leaves shopify_available empty instead of writing "undefined"', () => {
        const p = { matched: [{ item: item('1', 'A'), variant: missing() }], ravenOnly: [], shopifyOnly: [], duplicateBarcodes: [], untracked: [], packs: [] };
        expect(linkPreviewCsv(p).split('\n')[1]).toBe('matched,A,A,Item 1,3,');
    });
});

describe('packs (Shopify fixed bundles)', () => {
    const single = item('S', 'ALY-BAR');
    const singleVariant = variant('s', 'ALY-BAR', { inventoryItemId: 'S-inv' });
    const bundle = (id: string, barcode: string | null, over: Partial<ShopifyVariantRow> = {}) =>
        variant(id, barcode, { available: null, isBundle: true, pack: { componentInventoryItemId: 'S-inv', quantity: 12 }, ...over });

    it('bundle parents are listed as packs', () => {
        const p = buildLinkPreview([single, item('P', 'ALY-SET12')], [singleVariant, bundle('p', 'ALY-SET12')]);
        expect(p.packs).toHaveLength(1);
        expect(p.packs[0]).toMatchObject({ item: { id: 'P' }, single: { id: 'S' }, packSize: 12 });
        expect(p.untracked).toEqual([]);
        expect(p.matched.map((m) => m.item.id)).toEqual(['S']);
        expect(p.shopifyOnly).toEqual([]);
    });

    it('the single is found through an existing link too', () => {
        const linkedSingle = item('S', 'OTHER', { shopifyInventoryItemId: 'S-inv' });
        const p = buildLinkPreview([linkedSingle, item('P', 'ALY-SET12')], [bundle('p', 'ALY-SET12')]);
        expect(p.packs[0].single?.id).toBe('S');
    });

    it('a pack with no matching single, a multi-component bundle and a malformed one have null single / size', () => {
        const p = buildLinkPreview(
            [item('P', 'A'), item('M', 'B'), item('X', 'C')],
            [bundle('p', 'A'), bundle('m', 'B', { pack: null, multiComponent: true }), bundle('x', 'C', { pack: null })],
        );
        expect(p.packs.map((k) => [k.item.id, k.single, k.packSize])).toEqual([['P', null, 12], ['M', null, null], ['X', null, null]]);
    });

    it('a bundle with no RavenPOS match is left out entirely', () => {
        const p = buildLinkPreview([], [bundle('p', 'ALY-SET12'), bundle('q', null)]);
        expect(p).toMatchObject({ packs: [], shopifyOnly: [], untracked: [], matched: [] });
    });

    it('csv rows for packs have status pack', () => {
        const p = buildLinkPreview([single, item('P', 'ALY-SET12')], [singleVariant, bundle('p', 'ALY-SET12')]);
        expect(linkPreviewCsv(p).split('\n')).toContain('pack,ALY-SET12,ALY-SET12,Item P,3,');
    });
});
