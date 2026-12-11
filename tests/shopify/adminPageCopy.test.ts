import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// Copy rule: the owner never sees "outbox", "delta" or "reconcile" (say "queue", "change", "check against Shopify").
//
// Scope: the page, every component under components/integrations and the hook. In those files this test looks at
//  - JSX text (between tags), and
//  - every string / template literal that is not a plain identifier (lower-case letters, digits, underscores only:
//    table, column and action names such as 'shopify_outbox' or 'retry_outbox' are allowed).
// Comments and import lines are ignored. Database column lists live in src/lib/shopifySyncQueries.ts, which is not user-facing.
// A word inside a variable or property name (row.delta) is not a string and is not looked at.

const SRC = join(__dirname, '..', '..', 'src');
const FORBIDDEN = /outbox|delta|reconcile/i;
// The one exception: the reference Shopify shows in the item's inventory history for a change (the owner looks it up there,
// so it has to be written exactly as Shopify has it). Nothing else may contain these words.
const SHOPIFY_REFERENCE = /gid:\/\/ravenpos\/ShopifyOutbox\//g;

function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) return walk(p);
        return /\.tsx?$/.test(p) ? [p] : [];
    });
}

const files = [
    join(SRC, 'pages', 'ShopifySetup.tsx'),
    join(SRC, 'hooks', 'useShopifySync.ts'),
    join(SRC, 'lib', 'shopifySyncView.ts'),
    ...walk(join(SRC, 'components', 'integrations')),
].map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));

function stripComments(text: string): string {
    return text
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'))
        .filter((line) => !/^\s*(import\b|export .* from\b|\} from\b)/.test(line))
        .join('\n');
}

/** The user-visible pieces of a source file, as scoped above. */
export function visibleStrings(source: string, jsx = true): string[] {
    const text = stripComments(source);
    const out: string[] = [];
    for (const m of text.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
        // In a template literal only the fixed text is visible: the expressions inside ${...} are code.
        const s = (m[1] ?? m[2] ?? (m[3] ?? '').replace(/\$\{[^}]*\}/g, '')) ?? '';
        if (!/^[a-z0-9_]*$/.test(s)) out.push(s);
    }
    if (jsx) for (const m of text.matchAll(/>([^<>{}]+)</g)) out.push(m[1]);
    return out.map((t) => t.replace(SHOPIFY_REFERENCE, ''));
}

describe('copy rules', () => {
    it('scans the page, the hook and the components', () => {
        expect(files.length).toBeGreaterThan(10);
    });

    it('finds the words it is meant to catch', () => {
        expect(visibleStrings(`const a = 'Outbox is full'; const b = <p>The delta is 3</p>; const c = "Reconcile now"`).filter((s) => FORBIDDEN.test(s))).toHaveLength(3);
        expect(visibleStrings(`.from('shopify_outbox').select('id, delta')`).filter((s) => FORBIDDEN.test(s))).toHaveLength(1);
        expect(visibleStrings('const t = `Change ${row.delta} for you`').filter((s) => FORBIDDEN.test(s))).toHaveLength(0);
        expect(visibleStrings(`run('retry_outbox', x) // outbox is fine in a comment`).filter((s) => FORBIDDEN.test(s))).toHaveLength(0);
    });

    it.each(files.map((f) => [f.rel, f.text] as const))('%s has no "outbox", "delta" or "reconcile" in text the owner can see', (_rel, text) => {
        const offenders = visibleStrings(text, _rel.endsWith('.tsx')).filter((s) => FORBIDDEN.test(s));
        expect(offenders).toEqual([]);
    });

    it('allows the Shopify reference and nothing else with those words', () => {
        expect(visibleStrings('const r = `gid://ravenpos/ShopifyOutbox/${id}`', false).filter((s) => FORBIDDEN.test(s))).toEqual([]);
        expect(visibleStrings('const r = `Outbox ${id}`', false).filter((s) => FORBIDDEN.test(s))).toHaveLength(1);
    });
});
