import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSyncedDeleteRefusal } from '../../src/lib/syncedQuantity';

const ROOT = join(__dirname, '..', '..');
const migration = readFileSync(join(ROOT, 'supabase', 'migrations', '20261210132000_shopify_delete_guard.sql'), 'utf8');
const message = /RAISE EXCEPTION '([^']+)'/.exec(migration)![1];

describe('a refused delete of a synced item reaches the person deleting it', () => {
    it('recognises the database message, and nothing else', () => {
        expect(message).toBe('This item has changes that have not reached Shopify yet. Resolve them on the Shopify setup page before deleting.');
        expect(isSyncedDeleteRefusal(message)).toBe(true);
        expect(isSyncedDeleteRefusal('You do not have permission to do that.')).toBe(false);
        expect(isSyncedDeleteRefusal(null)).toBe(false);
    });

    it.each(['src/pages/Inventory.tsx', 'src/pages/vendor/VendorInventory.tsx'])('%s shows it after a failed delete', (file) => {
        const src = readFileSync(join(ROOT, file), 'utf8');
        expect(src).toMatch(/isSyncedDeleteRefusal\(result\.error\)\)?\s*\{?\s*toast\.error\('Product not deleted', result\.error\)/);
    });
});
