import type { ShopifyVariantRow } from './types.ts';

export type RavenItem = {
    id: string;
    sku: string;
    name: string;
    quantity: number;
    /** The Shopify inventory item the RavenPOS item is already linked to, when known. Lets a pack find its single before linking. */
    shopifyInventoryItemId?: string | null;
};

export type LinkPreview = {
    matched: { item: RavenItem; variant: ShopifyVariantRow }[];
    ravenOnly: RavenItem[];
    /** No RavenPOS match, including blank/placeholder barcodes. */
    shopifyOnly: ShopifyVariantRow[];
    /** Several variants share one code. `barcode` holds that code (a barcode, or a Shopify sku for blank-barcode variants). */
    duplicateBarcodes: { barcode: string; variants: ShopifyVariantRow[]; item: RavenItem | null }[];
    /**
     * Matched by exactly one variant, but Shopify holds no count for it at the location (available=null), so it cannot
     * be synced. Whether Shopify tracks the item does not matter: an untracked item with a count is an ordinary match.
     * The field keeps its old name because the page and the function are deployed separately.
     */
    untracked: { item: RavenItem; variant: ShopifyVariantRow }[];
    /**
     * Shopify fixed bundles (variants Shopify says require components) matched to a RavenPOS item. They have no count of
     * their own, so they never appear in `matched`, `untracked` or `shopifyOnly`. `packSize` is null when there is no
     * valid single component; `single` is null when there is no pack, it has several components, or no RavenPOS item
     * stands for the component.
     */
    packs: { item: RavenItem; variant: ShopifyVariantRow; single: RavenItem | null; packSize: number | null }[];
};

/** Trim + upper-case; '' for null. */
export function normalizeCode(code: string | null): string {
    return (code ?? '').trim().toUpperCase();
}

function isPlaceholder(normalized: string): boolean {
    return normalized === '' || normalized === 'REMOVE';
}

function compare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function sortItems(items: RavenItem[]): RavenItem[] {
    return [...items].sort((a, b) => compare(normalizeCode(a.sku), normalizeCode(b.sku)) || compare(a.id, b.id));
}

function sortVariants(variants: ShopifyVariantRow[]): ShopifyVariantRow[] {
    return [...variants].sort(
        (a, b) => compare(normalizeCode(a.barcode), normalizeCode(b.barcode)) || compare(a.variantId, b.variantId),
    );
}

function group<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
    const map = new Map<string, T[]>();
    for (const row of rows) {
        const key = keyOf(row);
        const list = map.get(key);
        if (list) list.push(row);
        else map.set(key, [row]);
    }
    return map;
}

/**
 * A variant is found by its barcode. A variant whose barcode is blank is found by its Shopify sku instead.
 * A barcode always wins: a code that any variant carries as a barcode is never matched through a sku.
 */
export function buildLinkPreview(items: RavenItem[], variants: ShopifyVariantRow[]): LinkPreview {
    const itemsBySku = group(items, (i) => normalizeCode(i.sku));
    const variantsByBarcode = group(
        variants.filter((v) => normalizeCode(v.barcode) !== ''),
        (v) => normalizeCode(v.barcode),
    );
    const blankBarcodeBySku = group(
        variants.filter((v) => normalizeCode(v.barcode) === ''),
        (v) => normalizeCode(v.sku),
    );
    // How many variants carry each sku, whatever their barcode: a sku only identifies a variant when it is the only one.
    const skuCarriers = new Map<string, number>();
    for (const v of variants) {
        const sku = normalizeCode(v.sku);
        skuCarriers.set(sku, (skuCarriers.get(sku) ?? 0) + 1);
    }

    const matched: LinkPreview['matched'] = [];
    const untracked: LinkPreview['untracked'] = [];
    const bundles: { item: RavenItem; variant: ShopifyVariantRow }[] = [];
    // RavenPOS item for each Shopify inventory item: by an existing link, or by the pairing made below.
    const itemByInventoryItem = new Map<string, RavenItem>();
    for (const i of items) if (i.shopifyInventoryItemId) itemByInventoryItem.set(i.shopifyInventoryItemId, i);
    const ravenOnly: RavenItem[] = [];
    const shopifyOnly: ShopifyVariantRow[] = [];
    const duplicateBarcodes: LinkPreview['duplicateBarcodes'] = [];

    // Items that are placeholders or collide after normalization never match anything.
    for (const [sku, group_] of itemsBySku) {
        if (isPlaceholder(sku) || group_.length > 1) ravenOnly.push(...group_);
    }
    // Items with a unique usable SKU that are consumed by a match / duplicate entry.
    const consumed = new Set<string>();

    /** The one item with this code, or null when none or several have it. */
    const itemFor = (code: string): RavenItem | null => {
        const candidates = itemsBySku.get(code) ?? [];
        return candidates.length === 1 ? candidates[0] : null;
    };
    const pair = (item: RavenItem, variant: ShopifyVariantRow) => {
        consumed.add(item.id);
        if (!itemByInventoryItem.has(variant.inventoryItemId)) itemByInventoryItem.set(variant.inventoryItemId, item);
        // A fixed bundle has no count of its own.
        if (variant.isBundle) {
            bundles.push({ item, variant });
            return;
        }
        // No count at the location: nothing to take over and Shopify refuses changes there.
        if (variant.available == null) untracked.push({ item, variant });
        else matched.push({ item, variant });
    };

    for (const [barcode, vs] of variantsByBarcode) {
        if (isPlaceholder(barcode)) {
            shopifyOnly.push(...vs);
            continue;
        }
        const item = itemFor(barcode);
        if (vs.length > 1) {
            duplicateBarcodes.push({ barcode, variants: sortVariants(vs), item });
            if (item) consumed.add(item.id);
            continue;
        }
        if (!item) {
            shopifyOnly.push(vs[0]);
            continue;
        }
        pair(item, vs[0]);
    }

    for (const [sku, vs] of blankBarcodeBySku) {
        // A code some variant carries as a barcode belongs to that variant (handled above), whatever became of it.
        const item = isPlaceholder(sku) || variantsByBarcode.has(sku) ? null : itemFor(sku);
        if (!item) {
            // Includes skus shared by several variants that no item uses: not worth a duplicate entry.
            shopifyOnly.push(...vs);
            continue;
        }
        // Shared with another variant (blank barcode or not): the sku does not say which one the item is.
        if ((skuCarriers.get(sku) ?? 0) > 1) {
            duplicateBarcodes.push({ barcode: sku, variants: sortVariants(vs), item });
            consumed.add(item.id);
            continue;
        }
        pair(item, vs[0]);
    }

    for (const [sku, list] of itemsBySku) {
        if (isPlaceholder(sku) || list.length > 1) continue;
        if (!consumed.has(list[0].id)) ravenOnly.push(list[0]);
    }

    const pairOrder = (a: { item: RavenItem }, b: { item: RavenItem }) =>
        compare(normalizeCode(a.item.sku), normalizeCode(b.item.sku)) || compare(a.item.id, b.item.id);

    const packs: LinkPreview['packs'] = bundles.sort(pairOrder).map(({ item, variant }) => {
        const pack = variant.multiComponent ? null : variant.pack;
        return {
            item,
            variant,
            single: pack ? (itemByInventoryItem.get(pack.componentInventoryItemId) ?? null) : null,
            packSize: pack ? pack.quantity : null,
        };
    });

    return {
        matched: matched.sort(pairOrder),
        ravenOnly: sortItems(ravenOnly),
        // A bundle with no RavenPOS match is left out entirely.
        shopifyOnly: sortVariants(shopifyOnly.filter((v) => !v.isBundle)),
        duplicateBarcodes: duplicateBarcodes.sort((a, b) => compare(a.barcode, b.barcode)),
        untracked: untracked.sort(pairOrder),
        packs,
    };
}

const CSV_HEADER = 'category,sku,barcode,name,ravenpos_qty,shopify_available';

function csvText(value: string | null | undefined): string {
    let text = value ?? '';
    // Stop spreadsheet apps evaluating the field as a formula.
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvLine(
    category: string,
    item: RavenItem | null,
    variant: ShopifyVariantRow | null,
): string {
    // sku: the RavenPOS SKU when there is an item, otherwise the Shopify variant's own sku.
    return [
        category,
        csvText(item ? item.sku : (variant?.sku ?? '')),
        csvText(variant?.barcode ?? ''),
        csvText(item ? item.name : (variant?.title ?? '')),
        item ? String(item.quantity) : '',
        variant && variant.available != null ? String(variant.available) : '',
    ].join(',');
}

/** Columns: category,sku,barcode,name,ravenpos_qty,shopify_available. Lines are joined with \n (no trailing newline). */
export function linkPreviewCsv(p: LinkPreview): string {
    const lines = [CSV_HEADER];
    for (const m of p.matched) lines.push(csvLine('matched', m.item, m.variant));
    for (const i of p.ravenOnly) lines.push(csvLine('raven_only', i, null));
    for (const v of p.shopifyOnly) lines.push(csvLine('shopify_only', null, v));
    for (const d of p.duplicateBarcodes) {
        for (const v of d.variants) lines.push(csvLine('duplicate_barcode', d.item, v));
    }
    for (const u of p.untracked) lines.push(csvLine('untracked', u.item, u.variant));
    for (const k of p.packs) lines.push(csvLine('pack', k.item, k.variant));
    return lines.join('\n');
}
