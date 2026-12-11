import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// Scans every .ts file under supabase/functions (comments included). The legacy
// browser-driven Shopify functions are retired stubs, so every assertion here is a
// plain `it` and guards from now on.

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

    it('myshopify.com appears only in _shared/shopifySync/client.ts', () => {
        const offenders = filesContaining('myshopify.com').filter((f) => f !== CLIENT_REL);
        expect(offenders).toEqual([]);
    });

    it('the client itself references myshopify.com', () => {
        expect(filesContaining('myshopify.com')).toContain(CLIENT_REL);
    });

    it('__runForTest appears nowhere under supabase/functions except the client', () => {
        expect(filesContaining('__runForTest').filter((f) => f !== CLIENT_REL)).toEqual([]);
    });

    it('GraphQL mutation names are a subset of InventoryAdjust, WebhookCreate (no anonymous mutations)', () => {
        const allowed = new Set(['InventoryAdjust', 'WebhookCreate']);
        const violations: string[] = [];
        for (const f of files) {
            for (const m of f.text.matchAll(/\bmutation\b\s*(\w*)/g)) {
                // An empty name is an anonymous mutation: always a violation.
                if (!allowed.has(m[1])) violations.push(`${f.rel}: mutation "${m[1]}"`);
            }
        }
        expect(violations).toEqual([]);
    });

    it('the client defines exactly the two allowed mutations', () => {
        const client = files.find((f) => f.rel === CLIENT_REL)!;
        const names = [...client.text.matchAll(/\bmutation\b\s*(\w*)/g)].map((m) => m[1]).sort();
        expect(names).toEqual(['InventoryAdjust', 'WebhookCreate']);
    });

    // Checked against a real store on API 2026-10: WebhookSubscriptionInput.uri is a String.
    // Declaring the variable as URL! is refused with "Type mismatch on variable $uri".
    it('WebhookCreate declares its address variable as String!', () => {
        const client = files.find((f) => f.rel === CLIENT_REL)!;
        expect(client.text).toContain('mutation WebhookCreate($uri: String!)');
        expect(client.text).not.toContain('$uri: URL!');
    });

    it('nothing can delete a webhook subscription (no code path ever did)', () => {
        expect(filesContaining('webhookSubscriptionDelete')).toEqual([]);
        expect(filesContaining('WebhookDelete')).toEqual([]);
    });
});
