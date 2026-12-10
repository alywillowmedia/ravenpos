import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = join(__dirname, '..', '..');
const SRC = join(REPO, 'src');
const FUNCTIONS = join(REPO, 'supabase', 'functions');
const CLIENT_REL = join('_shared', 'shopifySync', 'client.ts');

function walk(dir: string, exts: string[]): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p, exts));
        else if (exts.some((e) => p.endsWith(e))) out.push(p);
    }
    return out;
}

const srcFiles = walk(SRC, ['.ts', '.tsx']);
const fnFiles = walk(FUNCTIONS, ['.ts']);
const read = (p: string) => readFileSync(p, 'utf8');
const fnRel = (p: string) => relative(FUNCTIONS, p);

function srcContaining(text: string): string[] {
    return srcFiles.filter((f) => read(f).includes(text)).map((f) => relative(REPO, f));
}

const PUSH = join(FUNCTIONS, 'push-to-shopify', 'index.ts');
const GONE = ['import-shopify-products', 'force-sync-from-shopify', 'get-shopify-locations'];

describe('retired browser-driven Shopify sync', () => {
    for (const name of ['push-to-shopify', ...GONE]) {
        it(`no file under src/ references ${name}`, () => {
            expect(srcContaining(name)).toEqual([]);
        });
    }

    it('the legacy shared Shopify module is deleted', () => {
        expect(existsSync(join(FUNCTIONS, '_shared', 'shopify.ts'))).toBe(false);
    });

    it('no edge function other than the sync client contains myshopify.com', () => {
        const offenders = fnFiles.filter((f) => read(f).includes('myshopify.com')).map(fnRel);
        expect(offenders.filter((f) => f !== CLIENT_REL)).toEqual([]);
    });

    it('push-to-shopify answers 200 skipped and does not use shopifySync', () => {
        const text = read(PUSH);
        expect(text).toContain('skipped: true');
        expect(text).not.toContain('shopifySync');
    });

    for (const name of GONE) {
        it(`${name} is a 410 stub`, () => {
            const text = read(join(FUNCTIONS, name, 'index.ts'));
            expect(text).toContain('retired');
            expect(text).toContain('410');
        });
    }

    for (const name of ['push-to-shopify', ...GONE]) {
        it(`${name} has no credentials reads and imports only cors`, () => {
            const text = read(join(FUNCTIONS, name, 'index.ts'));
            expect(text).not.toContain("Deno.env.get('SHOPIFY");
            expect(text).not.toContain('Deno.env.get("SHOPIFY');
            const imports = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
            for (const i of imports) {
                if (i.includes('_shared/')) expect(i).toBe('../_shared/cors.ts');
            }
            expect(text.toLowerCase()).not.toContain('graphql');
        });
    }

    it('verifyShopifyWebhook no longer exists in supabase/functions', () => {
        expect(fnFiles.filter((f) => read(f).includes('verifyShopifyWebhook')).map(fnRel)).toEqual([]);
    });
});
