import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// db.ts uses a URL import and is Deno-only: nothing Vitest loads may import it.
const IMPORTS_DB = /from\s+['"][^'"]*\/db\.ts['"]|import\(\s*['"][^'"]*\/db\.ts['"]/;

function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) return walk(p);
        return p.endsWith('.ts') ? [p] : [];
    });
}

describe('db.ts isolation', () => {
    it('is not imported by any test or web-standard shopifySync module', () => {
        const shared = join(__dirname, '..', '..', 'supabase', 'functions', '_shared', 'shopifySync');
        const files = [...walk(__dirname), ...walk(shared).filter((f) => !f.endsWith('/db.ts'))];
        expect(files.length).toBeGreaterThan(5);
        const offenders = files.filter((f) => IMPORTS_DB.test(readFileSync(f, 'utf8')));
        expect(offenders).toEqual([]);
    });
});
