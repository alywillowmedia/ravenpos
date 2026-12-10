import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    SHOPIFY_SYNC_CONSIGNOR_ID,
    SYNC_STATE_CHANGED_MESSAGE,
    belowZeroWarning,
    canSellQuantity,
    countNotChangedMessage,
    describeAdjustError,
    isSyncedItem,
    splitQuantityUpdate,
} from '../../src/lib/syncedQuantity';

const REPO = join(__dirname, '..', '..');
const SRC = join(REPO, 'src');
const read = (p: string) => readFileSync(p, 'utf8');

function walk(dir: string, exts: string[]): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p, exts));
        else if (exts.some((e) => p.endsWith(e))) out.push(p);
    }
    return out;
}

const OTHER_VENDOR = '11111111-1111-1111-1111-111111111111';

const synced = (quantity: number) => ({ quantity, sync_enabled: true, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID });
const plain = (quantity: number) => ({ quantity, sync_enabled: false, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID });
// An item of another vendor that still carries the retired sync's flags and ids.
const legacy = (quantity: number) => ({
    quantity,
    sync_enabled: true,
    consignor_id: OTHER_VENDOR,
    shopify_product_id: 'p',
    shopify_variant_id: 'v',
    shopify_inventory_item_id: 'i',
});

describe('SHOPIFY_SYNC_CONSIGNOR_ID', () => {
    it('equals the UUID returned by shopify_sync_consignor_id() in the foundation migration', () => {
        const sql = read(join(REPO, 'supabase', 'migrations', '20261210120000_shopify_sync_foundation.sql'));
        const fn = sql.match(/FUNCTION public\.shopify_sync_consignor_id\(\)[\s\S]*?AS \$\$ SELECT '([0-9a-f-]{36})'::uuid \$\$/);
        expect(fn).not.toBeNull();
        expect(SHOPIFY_SYNC_CONSIGNOR_ID).toBe(fn![1]);
    });
});

describe('isSyncedItem', () => {
    it('is true only for sync_enabled items of the sync consignor', () => {
        expect(isSyncedItem(synced(3))).toBe(true);
        expect(isSyncedItem(plain(3))).toBe(false);
    });

    it('treats a legacy-flagged item of another vendor as not synced', () => {
        expect(isSyncedItem(legacy(3))).toBe(false);
    });

    it('does not look at shopify_inventory_item_id', () => {
        expect(isSyncedItem({ sync_enabled: true, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID })).toBe(true);
        expect(isSyncedItem({ sync_enabled: false, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID, shopify_inventory_item_id: 'x' } as never)).toBe(false);
    });

    it('treats a missing consignor_id, null or undefined flags as not synced', () => {
        expect(isSyncedItem({ sync_enabled: true })).toBe(false);
        expect(isSyncedItem({ sync_enabled: true, consignor_id: null })).toBe(false);
        expect(isSyncedItem({ sync_enabled: null, consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID })).toBe(false);
        expect(isSyncedItem({ consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID })).toBe(false);
    });
});

describe('splitQuantityUpdate', () => {
    it('returns the same object and delta 0 for a non-synced item', () => {
        const updates = { name: 'x', quantity: 12 };
        const result = splitQuantityUpdate(plain(10), updates);
        expect(result.updates).toBe(updates);
        expect(result.delta).toBe(0);
    });

    it('returns the same reference for a legacy-flagged item of another vendor', () => {
        const updates = { name: 'x', quantity: 12 };
        const result = splitQuantityUpdate(legacy(10), updates);
        expect(result.updates).toBe(updates);
        expect(result.delta).toBe(0);
    });

    it('returns the same reference when the item carries no consignor_id', () => {
        const updates = { quantity: 12 };
        const result = splitQuantityUpdate({ quantity: 10, sync_enabled: true }, updates);
        expect(result.updates).toBe(updates);
        expect(result.delta).toBe(0);
    });

    it('removes quantity and returns the delta for a synced item', () => {
        const updates = { name: 'x', quantity: 12 };
        const result = splitQuantityUpdate(synced(10), updates);
        expect(result.updates).toEqual({ name: 'x' });
        expect(result.updates).not.toBe(updates);
        expect(result.delta).toBe(2);
        expect(updates).toEqual({ name: 'x', quantity: 12 });
    });

    it('returns delta 0 and no quantity key when the quantity is unchanged', () => {
        const result = splitQuantityUpdate(synced(10), { name: 'x', quantity: 10 });
        expect(result.delta).toBe(0);
        expect('quantity' in result.updates).toBe(false);
    });

    it('returns a negative delta when the quantity goes down, including below zero', () => {
        expect(splitQuantityUpdate(synced(10), { quantity: 7 }).delta).toBe(-3);
        expect(splitQuantityUpdate(synced(1), { quantity: -2 }).delta).toBe(-3);
    });

    it('handles quantity explicitly undefined', () => {
        const result = splitQuantityUpdate(synced(10), { name: 'x', quantity: undefined });
        expect(result.delta).toBe(0);
        expect('quantity' in result.updates).toBe(false);
        expect(result.updates).toEqual({ name: 'x' });
    });

    it('handles an update without quantity', () => {
        const result = splitQuantityUpdate(synced(10), { name: 'x' } as { name: string; quantity?: number });
        expect(result.delta).toBe(0);
        expect(result.updates).toEqual({ name: 'x' });
    });
});

describe('canSellQuantity', () => {
    it('is strict for a non-synced item', () => {
        expect(canSellQuantity(plain(0), 1)).toBe(false);
        expect(canSellQuantity(plain(2), 2)).toBe(true);
        expect(canSellQuantity(plain(2), 3)).toBe(false);
    });

    it('is open for a synced item', () => {
        expect(canSellQuantity(synced(0), 1)).toBe(true);
        expect(canSellQuantity(synced(-2), 5)).toBe(true);
    });

    it('stays strict for a legacy-flagged item of another vendor', () => {
        expect(canSellQuantity(legacy(0), 1)).toBe(false);
        expect(canSellQuantity(legacy(2), 3)).toBe(false);
        expect(canSellQuantity(legacy(2), 2)).toBe(true);
    });

    it('stays strict when consignor_id is missing', () => {
        expect(canSellQuantity({ quantity: 0, sync_enabled: true }, 1)).toBe(false);
    });
});

describe('belowZeroWarning', () => {
    it('warns for a synced item at zero', () => {
        expect(belowZeroWarning(synced(0), 1)).toBe('Count shows 0 — selling anyway');
    });

    it('warns only when more is requested than the count shows', () => {
        expect(belowZeroWarning(synced(3), 3)).toBeNull();
        expect(belowZeroWarning(synced(3), 4)).toBe('Count shows 3 — selling anyway');
    });

    it('is null for non-synced, legacy-flagged and consignor-less items', () => {
        expect(belowZeroWarning(plain(0), 1)).toBeNull();
        expect(belowZeroWarning(legacy(0), 1)).toBeNull();
        expect(belowZeroWarning({ quantity: 0, sync_enabled: true }, 1)).toBeNull();
    });
});

describe('error messages', () => {
    it('asks for a reload when the item is no longer synced', () => {
        expect(describeAdjustError({ message: 'Item is not synced with Shopify' })).toBe(SYNC_STATE_CHANGED_MESSAGE);
        expect(SYNC_STATE_CHANGED_MESSAGE.toLowerCase()).toContain('reload');
    });

    it('asks for a reload when the direct-write guard fires on a stale non-synced view', () => {
        expect(
            describeAdjustError({ message: 'This item is synced with Shopify. Use an adjustment instead of setting the quantity.' })
        ).toBe(SYNC_STATE_CHANGED_MESSAGE);
    });

    it('passes other errors through', () => {
        expect(describeAdjustError({ message: 'Not allowed' })).toBe('Not allowed');
        expect(describeAdjustError(null)).toBe('The adjustment failed.');
    });

    it('says plainly that the count was not changed when only the other fields saved', () => {
        const message = countNotChangedMessage('Not allowed');
        expect(message).toContain('Other changes were saved');
        expect(message).toContain('count was not changed');
        expect(message).toContain('Not allowed');
    });
});

describe('quantity writes are routed through the adjustment RPC', () => {
    const files = [
        'src/hooks/useInventory.ts',
        'src/hooks/useRefunds.ts',
        'src/pages/ScanInventory.tsx',
        'src/components/inventory/ItemForm.tsx',
        'src/components/vendor/VendorItemForm.tsx',
        'src/components/inventory/BulkEditTable.tsx',
        'src/pages/POS.tsx',
        'src/pages/employee/EmployeePOS.tsx',
        'src/lib/posSavedCarts.ts',
    ];

    for (const file of files) {
        it(`${file} uses adjust_synced_item_quantity or imports from syncedQuantity`, () => {
            const text = read(join(REPO, file));
            expect(text.includes('adjust_synced_item_quantity') || /from ['"].*syncedQuantity['"]/.test(text)).toBe(true);
        });
    }

    it('the stock comparisons in the registers all go through canSellQuantity', () => {
        for (const file of ['src/pages/POS.tsx', 'src/pages/employee/EmployeePOS.tsx']) {
            const text = read(join(REPO, file));
            expect(text).not.toMatch(/existing\.quantity >= existing\.item\.quantity/);
            expect(text).not.toMatch(/item\.quantity <= 0/);
            expect(text).not.toMatch(/newQty > item\.item\.quantity/);
            expect(text).toContain('canSellQuantity');
        }
    });

    it('the three refund / scan / hook paths send the documented reasons', () => {
        expect(read(join(REPO, 'src/hooks/useRefunds.ts'))).toContain("'refund_restock'");
        expect(read(join(REPO, 'src/pages/ScanInventory.tsx'))).toContain("'scan_inventory'");
        const hook = read(join(REPO, 'src/hooks/useInventory.ts'));
        expect(hook).toContain("'manual_edit'");
        expect(hook).toContain("'bulk_edit'");
    });
});

describe('the client never writes Shopify sync fields to items', () => {
    const SYNC_KEYS = [
        'sync_enabled',
        'shopify_product_id',
        'shopify_variant_id',
        'shopify_inventory_item_id',
        'shopify_available',
        'shopify_level_updated_at',
    ];
    const srcFiles = walk(SRC, ['.ts', '.tsx']);

    /** The text of the call arguments starting at the "(" at index `open`. */
    function callArguments(text: string, open: number): string {
        let depth = 0;
        for (let i = open; i < text.length; i++) {
            const ch = text[i];
            if (ch === '(') depth++;
            else if (ch === ')') {
                depth--;
                if (depth === 0) return text.slice(open + 1, i);
            }
        }
        return text.slice(open + 1);
    }

    /** Payload text of every update / insert / upsert chained onto .from('items'). */
    function itemWritePayloads(text: string): string[] {
        const payloads: string[] = [];
        const from = /\.from\(\s*['"]items['"]\s*\)/g;
        let match: RegExpExecArray | null;
        while ((match = from.exec(text)) !== null) {
            // The chain ends at the first semicolon after .from('items').
            const end = text.indexOf(';', match.index);
            const chain = text.slice(match.index, end === -1 ? undefined : end);
            const write = /\.(update|insert|upsert)\(/g;
            let w: RegExpExecArray | null;
            while ((w = write.exec(chain)) !== null) {
                payloads.push(callArguments(chain, w.index + w[0].length - 1));
            }
        }
        return payloads;
    }

    it('finds the item writes it is checking (guards against a vacuous pass)', () => {
        const all = srcFiles.flatMap((f) => itemWritePayloads(read(f)));
        expect(all.length).toBeGreaterThanOrEqual(6);
    });

    it('no .from(\'items\') update / insert / upsert payload mentions a sync field', () => {
        const offenders: string[] = [];
        for (const file of srcFiles) {
            for (const payload of itemWritePayloads(read(file))) {
                for (const key of SYNC_KEYS) {
                    if (payload.includes(key)) offenders.push(`${relative(REPO, file)}: ${key}`);
                }
            }
        }
        expect(offenders).toEqual([]);
    });

    it('files that write to items never assign a sync field outside a select string', () => {
        const offenders: string[] = [];
        for (const file of srcFiles) {
            const text = read(file);
            if (itemWritePayloads(text).length === 0) continue;
            const withoutSelects = text
                .replace(/\.select\(\s*(['"`])[\s\S]*?\1/g, '')
                .replace(/const SYNC_FIELDS_SELECT = .*$/m, '');
            for (const key of SYNC_KEYS) {
                if (withoutSelects.includes(key)) offenders.push(`${relative(REPO, file)}: ${key}`);
            }
        }
        expect(offenders).toEqual([]);
    });

    it('no item form offers a sync toggle or Shopify id input', () => {
        for (const file of ['src/components/inventory/ItemForm.tsx', 'src/components/vendor/VendorItemForm.tsx']) {
            const text = read(join(REPO, file));
            for (const key of SYNC_KEYS) {
                expect(text.includes(key)).toBe(false);
            }
        }
    });

    it('no item insert/update/upsert payload spreads another object (a full item would carry sync fields)', () => {
        const offenders: string[] = [];
        for (const file of srcFiles) {
            for (const payload of itemWritePayloads(read(file))) {
                if (/\.\.\./.test(payload)) offenders.push(relative(REPO, file));
            }
        }
        expect(offenders).toEqual([]);
    });

    it('every item write payload is a literal or a variable typed as ItemInput (so the type rejects sync fields)', () => {
        const offenders: string[] = [];
        for (const file of srcFiles) {
            const text = read(file);
            for (const raw of itemWritePayloads(text)) {
                const payload = raw.trim();
                if (payload.startsWith('{') || payload.startsWith('[')) continue;
                const typedVariable = new RegExp(`const ${payload.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:[^=]*ItemInput`).test(text);
                const plannedFields = payload === 'plan.fields' && text.includes('planItemWrite(');
                if (!typedVariable && !plannedFields) offenders.push(`${relative(REPO, file)}: ${payload}`);
            }
        }
        expect(offenders).toEqual([]);
    });

    it('ItemInput rejects every sync field at compile time', () => {
        const guard = read(join(SRC, 'types', 'itemInputGuard.ts'));
        for (const key of SYNC_KEYS) {
            expect(guard).toMatch(new RegExp(`@ts-expect-error[^\\n]*\\n[^\\n]*${key}`));
        }
    });

    it('register search uses sellableItemsFilter in both queries and no longer hides synced items at zero', () => {
        const text = read(join(SRC, 'hooks', 'useItemSearch.ts'));
        expect(text).not.toContain(".gt('quantity', 0)");
        expect(text.split('sellableItemsFilter()').length - 1).toBe(2);
    });

    it('the Item type keeps the sync fields as read-only data', () => {
        const types = read(join(SRC, 'types', 'index.ts'));
        for (const key of ['sync_enabled', 'shopify_available', 'shopify_level_updated_at']) {
            expect(types).toContain(key);
        }
    });
});
