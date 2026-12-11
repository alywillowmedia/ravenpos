import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PUBLIC_IN_STOCK_FILTER } from '../../src/lib/publicStock';

const REPO = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

// Every query the public pages run against items.
const PUBLIC_QUERY_FILES: [file: string, queries: number][] = [
    ['src/hooks/usePublicInventory.ts', 4],
    ['src/pages/public/CategoryPage.tsx', 1],
    ['src/pages/public/VendorPage.tsx', 1],
];

describe('what the public pages call in stock', () => {
    it('is a count above zero, or a synced item that Shopify does not track', () => {
        expect(PUBLIC_IN_STOCK_FILTER).toBe('quantity.gt.0,and(sync_enabled.is.true,shopify_tracked.is.false)');
    });

    for (const [file, queries] of PUBLIC_QUERY_FILES) {
        it(`${file} uses the shared rule in all ${queries} item queries and never the bare count`, () => {
            const source = read(file);
            expect(source).not.toMatch(/\.gt\(\s*['"]quantity['"]/);
            expect(source.split('.or(PUBLIC_IN_STOCK_FILTER)').length - 1).toBe(queries);
        });
    }

    it('the database read rules apply the same test (the migration that rewrites them)', () => {
        const migration = read('supabase/migrations/20261210135000_shopify_tracked_flag.sql');
        expect(migration).toContain("'((quantity > 0) OR ((sync_enabled IS TRUE) AND (shopify_tracked IS FALSE)))'");
    });
});
