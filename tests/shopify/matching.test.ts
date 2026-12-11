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

    it('never matches on the Shopify sku field', () => {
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

    it('matched but untracked or available null goes to untracked only', () => {
        const p = buildLinkPreview(
            [item('1', 'A'), item('2', 'B')],
            [variant('v1', 'A', { tracked: false }), variant('v2', 'B', { available: null })],
        );
        expect(p.matched).toEqual([]);
        expect(p.untracked.map((u) => u.item.id)).toEqual(['1', '2']);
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
            variant('v2', 'B', { tracked: false }),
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
        const p = { matched: [{ item: item('1', 'A'), variant: missing() }], ravenOnly: [], shopifyOnly: [], duplicateBarcodes: [], untracked: [] };
        expect(linkPreviewCsv(p).split('\n')[1]).toBe('matched,A,A,Item 1,3,');
    });
});
