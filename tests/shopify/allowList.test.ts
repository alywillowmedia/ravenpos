import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// Scans every .ts file under supabase/functions. The legacy Shopify functions
// (push-to-shopify, force-sync-from-shopify, import-shopify-products,
// get-shopify-locations, _shared/shopify.ts) still exist today (shopify-webhook was
// already replaced by the new handler),
// so assertions they currently violate are marked `it.fails`. Task 11 removes the
// legacy functions; at that point Vitest reports each `it.fails` as a failure
// ("expected to fail but passed") and Task 11 must flip them to plain `it`.
// The assertions that already hold are plain `it` and guard from now on.

const ROOT = join(__dirname, '..', '..', 'supabase', 'functions');
const CLIENT = join('_shared', 'shopifySync', 'client.ts');

function walk(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p));
        else if (p.endsWith('.ts')) out.push(p);
    }
    return out;
}

const files = walk(ROOT).map((p) => ({ rel: relative(ROOT, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));
const CLIENT_REL = CLIENT.split(sep).join('/');

function filesContaining(needle: string | RegExp): string[] {
    return files.filter((f) => (typeof needle === 'string' ? f.text.includes(needle) : needle.test(f.text))).map((f) => f.rel);
}

const FORBIDDEN = [
    'inventorySetQuantities',
    'inventoryItemUpdate',
    'inventoryDeactivate',
    'inventoryMoveQuantities',
    'productDelete',
    'productUpdate',
    'productVariantsBulkUpdate',
    'productSet',
    'productVariantsBulkDelete',
    'productVariantDelete',
    'productCreate',
    'inventoryActivate',
    'inventoryBulkToggleActivation',
];

describe('Shopify allow-list (static scan of supabase/functions)', () => {
    it('scans a non-trivial set of files including the client', () => {
        expect(files.length).toBeGreaterThan(5);
        expect(files.map((f) => f.rel)).toContain(CLIENT_REL);
    });

    // Forbidden operation names: none appear anywhere today, so these guard now.
    for (const name of FORBIDDEN) {
        it(`${name} appears nowhere`, () => {
            expect(filesContaining(name)).toEqual([]);
        });
    }

    // Legacy code builds myshopify.com URLs in _shared/shopify.ts and get-shopify-locations.
    it.fails('myshopify.com appears only in _shared/shopifySync/client.ts (legacy files still reference it until Task 11)', () => {
        const offenders = filesContaining('myshopify.com').filter((f) => f !== CLIENT_REL);
        expect(offenders).toEqual([]);
    });

    it('the client itself references myshopify.com', () => {
        expect(filesContaining('myshopify.com')).toContain(CLIENT_REL);
    });

    it('__runForTest appears nowhere under supabase/functions except the client', () => {
        expect(filesContaining('__runForTest').filter((f) => f !== CLIENT_REL)).toEqual([]);
    });

    it('GraphQL mutation names are a subset of InventoryAdjust, WebhookCreate, WebhookDelete (no anonymous mutations)', () => {
        const allowed = new Set(['InventoryAdjust', 'WebhookCreate', 'WebhookDelete']);
        const violations: string[] = [];
        for (const f of files) {
            for (const m of f.text.matchAll(/\bmutation\b\s*(\w*)/g)) {
                // An empty name is an anonymous mutation: always a violation.
                if (!allowed.has(m[1])) violations.push(`${f.rel}: mutation "${m[1]}"`);
            }
        }
        expect(violations).toEqual([]);
    });

    it('the client defines all three allowed mutations', () => {
        const client = files.find((f) => f.rel === CLIENT_REL)!;
        const names = [...client.text.matchAll(/\bmutation\b\s*(\w*)/g)].map((m) => m[1]).sort();
        expect(names).toEqual(['InventoryAdjust', 'WebhookCreate', 'WebhookDelete']);
    });
});
