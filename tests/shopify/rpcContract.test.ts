import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const MIGRATIONS = join(ROOT, 'supabase', 'migrations');
const FUNCTIONS = join(ROOT, 'supabase', 'functions');

type Param = { name: string; hasDefault: boolean };

const stripSqlComments = (sql: string) => sql.replace(/--[^\n]*/g, '');

/** Index of the paren closing the one opened at `open`. */
function closing(text: string, open: number, o: string, c: string): number {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        if (text[i] === o) depth++;
        else if (text[i] === c && --depth === 0) return i;
    }
    return -1;
}

/** Splits at commas that are not nested in (), {} or [] or quotes. */
function splitTopLevel(text: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote && text[i - 1] !== '\\') quote = null;
        } else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
        else if ('({['.includes(ch)) depth++;
        else if (')}]'.includes(ch)) depth--;
        else if (ch === ',' && depth === 0) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts.map((p) => p.trim()).filter(Boolean);
}

/** name -> ordered params, from every CREATE OR REPLACE FUNCTION public.x(...) in sorted migration order. */
function parseFunctions(files: { name: string; sql: string }[]): Map<string, Param[]> {
    const fns = new Map<string, Param[]>();
    for (const f of files) {
        const sql = stripSqlComments(f.sql);
        const re = /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.(\w+)\s*\(/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(sql))) {
            const open = m.index + m[0].length - 1;
            const end = closing(sql, open, '(', ')');
            const params = splitTopLevel(sql.slice(open + 1, end)).map((p) => {
                const name = /^(?:(?:IN|INOUT|VARIADIC)\s+)?(\w+)/i.exec(p)![1];
                return { name, hasDefault: /\bDEFAULT\b|=/i.test(p) };
            });
            fns.set(m[1], params);
        }
    }
    return fns;
}

/** Returns a list of problems found in `source` (empty when every .rpc call matches the SQL). */
function checkRpcCalls(source: string, fns: Map<string, Param[]>, label: string, only: RegExp = /./): string[] {
    const problems: string[] = [];
    const re = /\.rpc\s*(?:<[^()]*?>)?\s*\(\s*(['"`])(\w+)\1\s*([,)])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source))) {
        const name = m[2];
        if (!only.test(name)) continue;
        const where = `${label}: rpc('${name}')`;
        const params = fns.get(name);
        if (!params) {
            problems.push(`${where}: no such function in the 20261210 and 20261219 migrations`);
            continue;
        }
        const keys: string[] = [];
        if (m[3] === ',') {
            let i = re.lastIndex;
            while (/\s/.test(source[i])) i++;
            if (source[i] !== '{') {
                problems.push(`${where}: the arguments must be an inline object literal so the contract test can check them; inline it`);
                continue;
            }
            const body = source.slice(i + 1, closing(source, i, '{', '}'));
            let bad = false;
            for (const part of splitTopLevel(body)) {
                const k = /^(?:(\w+)|'(\w+)'|"(\w+)")\s*(?::|$)/.exec(part);
                if (!k) {
                    bad = true;
                    problems.push(`${where}: cannot read argument "${part.slice(0, 40)}"; use plain \`key: value\` entries (no spreads or computed keys)`);
                } else keys.push(k[1] ?? k[2] ?? k[3]);
            }
            if (bad) continue;
        }
        const names = new Set(params.map((p) => p.name));
        for (const k of keys) if (!names.has(k)) problems.push(`${where}: passes unknown argument ${k} (parameters: ${[...names].join(', ') || 'none'})`);
        for (const p of params) if (!p.hasDefault && !keys.includes(p.name)) problems.push(`${where}: missing required argument ${p.name}`);
    }
    return problems;
}

function tsFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
    });
}

const migrationFiles = readdirSync(MIGRATIONS)
    .filter((n) => /^(20261210|20261219)/.test(n) && n.endsWith('.sql'))
    .sort()
    .map((n) => ({ name: n, sql: readFileSync(join(MIGRATIONS, n), 'utf8') }));
const fns = parseFunctions(migrationFiles);

const sourceFiles = [
    ...tsFiles(join(FUNCTIONS, '_shared', 'shopifySync')),
    ...readdirSync(FUNCTIONS)
        .filter((n) => n.startsWith('shopify-') && statSync(join(FUNCTIONS, n)).isDirectory())
        .flatMap((n) => tsFiles(join(FUNCTIONS, n))),
];

describe('rpc contract', () => {
    it('parses the migrations (sanity)', () => {
        expect(fns.get('apply_shopify_inventory_level')!.map((p) => p.name)).toEqual([
            'p_inventory_item_id',
            'p_available',
            'p_shopify_updated_at',
            'p_source',
        ]);
        expect(fns.get('shopify_outbox_housekeeping')).toEqual([]);
    });

    it('scans a non-trivial set of calls', () => {
        const all = sourceFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
        expect((all.match(/\.rpc\s*(?:<[^()]*?>)?\s*\(\s*'/g) ?? []).length).toBeGreaterThanOrEqual(23);
    });

    it('every .rpc call in the Shopify edge code matches a migration function signature', () => {
        const problems = sourceFiles.flatMap((f) => checkRpcCalls(readFileSync(f, 'utf8'), fns, relative(ROOT, f)));
        expect(problems).toEqual([]);
    });

    it('self-check: a wrong sample is reported', () => {
        const bad = `await db.rpc('apply_shopify_inventory_level', {
            p_shopify_inventory_item_id: x,
            p_available: 1,
            p_shopify_updated_at: t,
            p_source: 'webhook',
        })`;
        const problems = checkRpcCalls(bad, fns, 'sample');
        expect(problems.join('\n')).toMatch(/unknown argument p_shopify_inventory_item_id/);
        expect(problems.join('\n')).toMatch(/missing required argument p_inventory_item_id/);
        expect(checkRpcCalls(`db.rpc('nope')`, fns, 's')[0]).toMatch(/no such function/);
        expect(checkRpcCalls(`db.rpc('claim_shopify_outbox', args)`, fns, 's')[0]).toMatch(/inline/);
        expect(checkRpcCalls(`db.rpc<string>('claim_shopify_outbox', { p_limit: 1 })`, fns, 's')).toEqual([]);
        expect(checkRpcCalls(`db.rpc('shopify_outbox_housekeeping')`, fns, 's')).toEqual([]);
    });
});

// The admin page's own database calls (src/hooks and friends) are held to the same signatures.
const SRC = join(ROOT, 'src');
const clientFiles = (function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(p) ? [p] : [];
    });
})(SRC).filter((f) => /\.rpc\s*(?:<[^()]*?>)?\s*\(\s*['"`]\w*shopify\w*['"`]/.test(readFileSync(f, 'utf8')));

describe('rpc contract: calls from the page', () => {
    it('finds the page calls to the Shopify functions', () => {
        const names = new Set<string>();
        for (const f of clientFiles) for (const m of readFileSync(f, 'utf8').matchAll(/\.rpc\s*(?:<[^()]*?>)?\s*\(\s*'(\w*shopify\w*)'/g)) names.add(m[1]);
        expect([...names].sort()).toEqual(expect.arrayContaining(['shopify_snapshot_batches', 'shopify_stranded_outbox', 'shopify_sync_status']));
    });

    it('every Shopify .rpc call in src/ matches a migration function signature', () => {
        const problems = clientFiles.flatMap((f) => checkRpcCalls(readFileSync(f, 'utf8'), fns, relative(ROOT, f), /shopify/));
        expect(problems).toEqual([]);
    });

    it('self-check: a wrong page call is reported', () => {
        expect(checkRpcCalls(`supabase.rpc('shopify_stranded_outbox', { p_max: 5 })`, fns, 's', /shopify/).join('\n')).toMatch(/unknown argument p_max/);
        expect(checkRpcCalls(`supabase.rpc('shopify_sync_status')`, fns, 's', /shopify/)).toEqual([]);
    });
});

// The count adjustment (not named "shopify") is called from the inventory and refund hooks; it needs a request id.
const adjustCallers = (function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(p) ? [p] : [];
    });
})(SRC).filter((f) => /\.rpc\s*\(\s*'adjust_synced_item_quantity'/.test(readFileSync(f, 'utf8')));

describe('rpc contract: the count adjustment', () => {
    it('is called from the inventory and refund hooks', () => {
        expect(adjustCallers.map((f) => relative(ROOT, f)).sort()).toEqual(['src/hooks/useInventory.ts', 'src/hooks/useRefunds.ts']);
    });

    it('every call passes the four parameters, the request id included', () => {
        expect(fns.get('adjust_synced_item_quantity')!.map((p) => p.name)).toEqual(['p_item_id', 'p_delta', 'p_reason', 'p_request_id']);
        const problems = adjustCallers.flatMap((f) => checkRpcCalls(readFileSync(f, 'utf8'), fns, relative(ROOT, f), /^adjust_synced_item_quantity$/));
        expect(problems).toEqual([]);
        expect(checkRpcCalls(`supabase.rpc('adjust_synced_item_quantity', { p_item_id: a, p_delta: 1, p_reason: 'manual_edit' })`, fns, 's').join('\n'))
            .toMatch(/missing required argument p_request_id/);
    });
});

describe('alert kinds', () => {
    const kinds = [...migrationFiles]
        .reverse()
        .map((f) => /shopify_sync_alerts_kind_check\s+CHECK\s*\(\s*kind\s+IN\s*\(([^)]*)\)/i.exec(stripSqlComments(f.sql)))
        .find(Boolean);
    const allowed = new Set([...kinds![1].matchAll(/'(\w+)'/g)].map((m) => m[1]));

    it('every alert kind literal the edge code passes is allowed by the kind CHECK', () => {
        const used = new Set<string>();
        for (const f of sourceFiles) {
            const src = readFileSync(f, 'utf8');
            for (const m of src.matchAll(/\b(?:alert|raiseAlert|emailAlert)\(\s*(?:[\w.]+\s*,\s*)?'(\w+)'/g)) used.add(m[1]);
        }
        expect(used.size).toBeGreaterThanOrEqual(7);
        expect([...used].filter((k) => !allowed.has(k))).toEqual([]);
    });
});

describe('webhook event outcomes', () => {
    const check = [...migrationFiles]
        .reverse()
        .map((f) => /shopify_webhook_events_outcome_check\s+CHECK\s*\(\s*outcome\s+IN\s*\(([^)]*)\)/i.exec(stripSqlComments(f.sql)))
        .find(Boolean);
    const allowed = new Set([...check![1].matchAll(/'(\w+)'/g)].map((m) => m[1]));

    it('every outcome literal webhook.ts writes to the table is allowed by the CHECK', () => {
        const src = readFileSync(join(FUNCTIONS, '_shared', 'shopifySync', 'webhook.ts'), 'utf8');
        const written = new Set<string>();
        for (const m of src.matchAll(/finish\(\s*'(\w+)'/g)) written.add(m[1]);
        for (const m of src.matchAll(/(?<!status: \d{3}, )outcome: '(\w+)'/g)) written.add(m[1]);
        expect(written.size).toBeGreaterThan(5);
        expect([...written].filter((o) => !allowed.has(o))).toEqual([]);
    });

    it('every outcome the RPC can return is allowed by the CHECK', () => {
        const sql = stripSqlComments(migrationFiles.map((f) => f.sql).join('\n'));
        const start = sql.indexOf('FUNCTION public.apply_shopify_inventory_level');
        const end = sql.indexOf('CREATE OR REPLACE FUNCTION', start + 10);
        const outcomes = [...sql.slice(start, end).matchAll(/'outcome',\s*'(\w+)'/g)].map((m) => m[1]);
        expect(outcomes.length).toBeGreaterThanOrEqual(4);
        expect(outcomes.filter((o) => !allowed.has(o))).toEqual([]);
    });
});
