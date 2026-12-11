import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADMIN_ACTIONS, validateAdminRequest } from '../../supabase/functions/_shared/shopifySync/admin.ts';
import { ADMIN_ACTION_NAMES, ADMIN_CALL_EXAMPLES } from '../../src/lib/shopifySyncAdmin';

// The page never builds a request by hand: every call goes through a params builder in src/lib/shopifySyncAdmin.ts.
// These tests push each builder's output through the server's own validation, and scan src/ for every run('<action>', ...) call.

const SRC = join(__dirname, '..', '..', 'src');

function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) return walk(p);
        return /\.tsx?$/.test(p) ? [p] : [];
    });
}
const sources = walk(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));

describe('admin page contract: builders against the server validation', () => {
    it('knows exactly the actions the server accepts', () => {
        expect([...ADMIN_ACTION_NAMES].sort()).toEqual([...ADMIN_ACTIONS].sort());
    });

    it.each(ADMIN_CALL_EXAMPLES.map((e, i) => [`${e.action} #${i}`, e] as const))(
        '%s is accepted, with only keys the server reads and every required key',
        (_name, example) => {
            const parsed = validateAdminRequest(example.action, example.exampleParams) as Record<string, unknown>;
            expect(parsed.action).toBe(example.action);
            const serverKeys = Object.keys(parsed).filter((k) => k !== 'action');
            const sent = Object.keys(example.exampleParams);
            // nothing the server would silently ignore
            expect(sent.filter((k) => !serverKeys.includes(k))).toEqual([]);
            // everything the server requires (itemId is the one optional key)
            expect(serverKeys.filter((k) => k !== 'itemId' && !sent.includes(k))).toEqual([]);
        },
    );

    it('has an example for every action the page uses (all but the status call, which the page reads through the status function)', () => {
        const covered = new Set(ADMIN_CALL_EXAMPLES.map((e) => e.action));
        expect([...ADMIN_ACTIONS].filter((a) => a !== 'status' && !covered.has(a))).toEqual([]);
        expect(covered.has('status')).toBe(false);
    });
});

describe('admin page contract: every run() call in src/', () => {
    // A call can be split across lines: `run(\n 'name',\n () => build...(...)\n)`. The text after the name is read up to the closing line.
    const CALL = /\brun\(\s*'([a-z_]+)'\s*,\s*([^;]*?)(?:\)\s*[;.,)]|\)\s*$)/gm;
    const calls = sources.flatMap((s) => [...s.text.matchAll(CALL)].map((m) => ({ file: s.rel, action: m[1], rest: m[2] })));

    it('reads a call that is split across several lines', () => {
        const found = [...`await act.run(\n    'pause',\n    () => buildPauseParams(reason),\n);`.matchAll(CALL)];
        expect(found).toHaveLength(1);
        expect(found[0][1]).toBe('pause');
        expect(found[0][2]).toMatch(/buildPauseParams/);
    });

    it("finds the page's calls", () => {
        expect(calls.length).toBeGreaterThan(10);
    });

    it('uses only action names the server accepts', () => {
        const names = new Set<string>(ADMIN_ACTIONS);
        expect(calls.filter((c) => !names.has(c.action)).map((c) => `${c.file}: ${c.action}`)).toEqual([]);
    });

    it("takes every call's params from a build... function, never an inline object", () => {
        const offenders = calls
            .filter((c) => !/^(?:\(\)\s*=>\s*)?build[A-Z]\w*\(/.test(c.rest.trim()))
            .map((c) => `${c.file}: ${c.action} -> ${c.rest.trim().slice(0, 40)}`);
        expect(offenders).toEqual([]);
    });

    it('calls the builder written for that action', () => {
        const expected: Record<string, RegExp> = {
            locations: /buildLocationsParams/,
            save_config: /buildSaveConfigParams/,
            link_preview: /buildLinkPreviewParams/,
            snapshot: /buildSnapshotParams/,
            link: /buildLinkParams/,
            enable_items: /buildEnableItemsParams/,
            pause: /buildPauseParams/,
            resume_preview: /buildResumePreviewParams/,
            resume_confirm: /buildResumeConfirmParams/,
            retry_outbox: /buildRetryParams/,
            resolve_outbox: /buildResolveParams/,
            void_outbox: /buildVoidParams/,
            reversal_preview: /buildReversalPreviewParams/,
            reversal_confirm: /buildReversalConfirmParams/,
            restore: /buildRestoreParams/,
            acknowledge_alerts: /buildAcknowledgeParams/,
        };
        const wrong = calls.filter((c) => !expected[c.action]?.test(c.rest)).map((c) => `${c.file}: ${c.action} -> ${c.rest.trim().slice(0, 50)}`);
        expect(wrong).toEqual([]);
    });

    it('calls every action the examples cover from the page', () => {
        const called = new Set(calls.map((c) => c.action));
        const missing = [...new Set(ADMIN_CALL_EXAMPLES.map((e) => e.action))].filter((a) => !called.has(a));
        expect(missing).toEqual([]);
    });
});

describe('response types come from the server', () => {
    it('the page types are the server types (a change there fails the type check, not a silent mismatch)', () => {
        const text = readFileSync(join(SRC, 'lib', 'shopifySyncAdmin.ts'), 'utf8');
        expect(text).toMatch(/import type \{[^}]*ReconcileResult[^}]*\} from '[^']*shopifySync\/reconcile\.ts'/);
        expect(text).toMatch(/import type \{[^}]*LinkPreview[^}]*\} from '[^']*shopifySync\/matching\.ts'/);
        expect(text).toMatch(/import type \{[^}]*ReversalPreviewRow[^}]*\} from '[^']*shopifySync\/admin\.ts'/);
    });
});

describe('the page stays away from tables, Shopify and secrets', () => {
    const pageFiles = sources.filter((s) => /^(pages\/ShopifySetup|components\/integrations|hooks\/useShopifySync)/.test(s.rel));

    it('scans the page, its components and the hook', () => {
        expect(pageFiles.length).toBeGreaterThan(8);
    });

    it('never writes to a table', () => {
        const writes = pageFiles.filter((f) => /\.(insert|update|upsert|delete)\(/.test(f.text)).map((f) => f.rel);
        expect(writes).toEqual([]);
    });

    it('never calls Shopify directly or handles Shopify credentials', () => {
        const bad = pageFiles.filter((f) => /graphql|X-Shopify|access[_-]?token|api[_-]?secret|shpat_/i.test(f.text)).map((f) => f.rel);
        expect(bad).toEqual([]);
    });

    it('invokes the admin function only from the hook', () => {
        const callers = pageFiles.filter((f) => /functions\.invoke\(/.test(f.text)).map((f) => f.rel);
        expect(callers).toEqual(['hooks/useShopifySync.ts']);
    });
});
