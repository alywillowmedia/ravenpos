import type { ShopifyVariantRow } from './types.ts';

export type RavenItem = { id: string; sku: string; name: string; quantity: number };

export type LinkPreview = {
    matched: { item: RavenItem; variant: ShopifyVariantRow }[];
    ravenOnly: RavenItem[];
    /** No RavenPOS match, including blank/placeholder barcodes. */
    shopifyOnly: ShopifyVariantRow[];
    duplicateBarcodes: { barcode: string; variants: ShopifyVariantRow[]; item: RavenItem | null }[];
    /** Matched by exactly one variant, but tracked=false or available=null. */
    untracked: { item: RavenItem; variant: ShopifyVariantRow }[];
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

export function buildLinkPreview(items: RavenItem[], variants: ShopifyVariantRow[]): LinkPreview {
    const itemsBySku = group(items, (i) => normalizeCode(i.sku));
    const variantsByBarcode = group(variants, (v) => normalizeCode(v.barcode));

    const matched: LinkPreview['matched'] = [];
    const untracked: LinkPreview['untracked'] = [];
    const ravenOnly: RavenItem[] = [];
    const shopifyOnly: ShopifyVariantRow[] = [];
    const duplicateBarcodes: LinkPreview['duplicateBarcodes'] = [];

    // Items that are placeholders or collide after normalization never match anything.
    for (const [sku, group_] of itemsBySku) {
        if (isPlaceholder(sku) || group_.length > 1) ravenOnly.push(...group_);
    }
    // Items with a unique usable SKU that are consumed by a match / duplicate entry.
    const consumed = new Set<string>();

    for (const [barcode, vs] of variantsByBarcode) {
        if (isPlaceholder(barcode)) {
            shopifyOnly.push(...vs);
            continue;
        }
        const candidates = itemsBySku.get(barcode) ?? [];
        const item = candidates.length === 1 ? candidates[0] : null;
        if (vs.length > 1) {
            duplicateBarcodes.push({ barcode, variants: sortVariants(vs), item });
            if (item) consumed.add(item.id);
            continue;
        }
        if (!item) {
            shopifyOnly.push(vs[0]);
            continue;
        }
        consumed.add(item.id);
        const variant = vs[0];
        if (!variant.tracked || variant.available === null) untracked.push({ item, variant });
        else matched.push({ item, variant });
    }

    for (const [sku, list] of itemsBySku) {
        if (isPlaceholder(sku) || list.length > 1) continue;
        if (!consumed.has(list[0].id)) ravenOnly.push(list[0]);
    }

    const pairOrder = (a: { item: RavenItem }, b: { item: RavenItem }) =>
        compare(normalizeCode(a.item.sku), normalizeCode(b.item.sku)) || compare(a.item.id, b.item.id);

    return {
        matched: matched.sort(pairOrder),
        ravenOnly: sortItems(ravenOnly),
        shopifyOnly: sortVariants(shopifyOnly),
        duplicateBarcodes: duplicateBarcodes.sort((a, b) => compare(a.barcode, b.barcode)),
        untracked: untracked.sort(pairOrder),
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
        variant && variant.available !== null ? String(variant.available) : '',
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
    return lines.join('\n');
}
