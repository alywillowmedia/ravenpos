// Packs: Shopify fixed-bundle variants (for example "Set of 12 Bars") that draw from a single item.
// A pack has no count of its own: it is floor(single / size), so its stock is left out of totals to avoid counting units twice.
import type { LinkPreviewData, PackStatus, ResumeResult } from './shopifySyncAdmin';
import { alertKindText, skipReasonText } from './shopifySyncView';

export type PackChange = ResumeResult['packChanges'][number];

/** False for a pack: its units are the single's units, already counted on the single. */
export function countsTowardStock(item: { pack_of_item_id?: string | null }): boolean {
    return !item.pack_of_item_id;
}

/** Stock value and unit totals over the items that count (packs are left out). */
export function sumStock(items: { price: number | string; quantity: number | null; pack_of_item_id?: string | null }[]): { value: number; units: number } {
    return items.reduce(
        (sum, item) => {
            if (!countsTowardStock(item)) return sum;
            const quantity = Number(item.quantity || 0);
            return { value: sum.value + Number(item.price) * quantity, units: sum.units + quantity };
        },
        { value: 0, units: 0 },
    );
}

export function packAdjustHint(packSize: number, singleName: string, adjustBy: number): string {
    return `Adjusting by ${adjustBy} changes ${singleName} by ${adjustBy * packSize}`;
}

export function packChangeText(c: PackChange): string {
    switch (c.change) {
        case 'became_pack': {
            const base = `${c.name} will become a pack of ${c.packSize ?? '?'} × its single; its own count of ${c.oldQuantity ?? 0} will be dropped`;
            const voided = c.voidedRows ?? 0;
            if (voided <= 0) return base;
            return `${base}, and ${voided} unsent ${voided === 1 ? 'change' : 'changes'} for it will be dropped`;
        }
        case 'size_changed':
            return `${c.name} is now a pack of ${c.packSize ?? '?'}`;
        case 'single_changed':
            return `${c.name} now counts from a different single`;
        case 'no_longer_pack':
            return `${c.name} is no longer a pack; it keeps its own count again`;
        case 'supported_again':
            return `${c.name} is no longer a Shopify bundle RavenPOS has to skip`;
        case 'cleared_not_synced':
            return `${c.name} has sync off, so it is no longer treated as a pack`;
        case 'unsupported':
            if (c.reason === 'single_not_synced') return `${c.name} is a Shopify bundle, but its single is not synced in RavenPOS`;
            if (c.reason === 'multi_component') return `${c.name} is a Shopify bundle of several items; RavenPOS leaves it alone`;
            return `${c.name} is a Shopify bundle RavenPOS can't use as a pack`;
        default:
            return `${c.name} changed`;
    }
}

/** A pack row in the link preview. */
export function packLinkText(p: { item: { name: string }; single: { name: string } | null; packSize: number | null }): string {
    if (p.packSize === null) return `${p.item.name} → Shopify bundle RavenPOS can't use`;
    if (p.single === null) return `${p.item.name} → no single in RavenPOS`;
    return `${p.item.name} → counts from ${p.single.name} × ${p.packSize}`;
}

/** The link preview's packs, or none when an older deployed function did not send them. */
export function previewPacks(p: Pick<LinkPreviewData, 'packs'> | { packs?: undefined }): LinkPreviewData['packs'] {
    return Array.isArray(p.packs) ? p.packs : [];
}

/** Reads the packs part of the `status` answer. A missing or malformed field is an empty list (an older function sends neither). */
export function parsePackStatus(raw: unknown): PackStatus {
    const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    return {
        packs: Array.isArray(r.packs) ? (r.packs as PackStatus['packs']) : [],
        unsupportedPacks: Array.isArray(r.unsupportedPacks) ? (r.unsupportedPacks as PackStatus['unsupportedPacks']) : [],
    };
}

/** Words for pack-only alert kinds. Merged ahead of the shared alert words. */
export const PACK_ALERT_WORDS: Record<string, string> = {
    pack_unsupported: 'A Shopify bundle could not be set up as a pack',
};

/** Words for pack-only skip reasons from enabling. Merged ahead of the shared skip words. */
export const PACK_SKIP_WORDS: Record<string, string> = {
    pack_single_not_synced: 'This is a pack; turn sync on for its single first',
    pack_unsupported: "This Shopify bundle can't be used as a pack",
    pack: 'Already set up as a pack',
};

export function packAwareAlertText(kind: string): string {
    return PACK_ALERT_WORDS[kind] ?? alertKindText(kind);
}

export function packAwareSkipText(reason: string): string {
    return PACK_SKIP_WORDS[reason] ?? skipReasonText(reason);
}
