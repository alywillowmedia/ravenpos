import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BREAKER_LIMIT } from '../../supabase/functions/_shared/shopifySync/reconcile.ts';
import { ALLOWED_SCOPES, SHOPIFY_API_VERSION } from '../../supabase/functions/_shared/shopifySync/types.ts';
import { MAX_REVERSAL_SPAN_DAYS, PILOT_SIZE, RESTORE_WAIT_MINUTES } from '../../src/lib/shopifySyncAdmin';
import { CHECK_STALE_MINUTES, STAGE_TITLES } from '../../src/lib/shopifySyncView';

// docs/SHOPIFY_SYNC.md is a runbook for the shop owner. A wrong command, button name or setting name in it is how an
// incident starts, so every name it uses is checked against the code here:
//   - backticked identifiers (functions, RPCs, secrets, settings, npm scripts, scripts, files, tables, alert kinds),
//   - names inside the fenced commands and SQL,
//   - every phrase in double quotes (a button, title, message), which must exist verbatim in the code,
//   - the numbers (limits, schedules, waits), imported from the code.

const ROOT = join(__dirname, '..', '..');
const DOC = readFileSync(join(ROOT, 'docs', 'SHOPIFY_SYNC.md'), 'utf8');

// The labels the runbook tells the owner to press or look for. Each must appear verbatim in src/ AND in the runbook.
const UI_LABELS = [
    // Stage titles (page order)
    'Connect your store',
    'Preview the link',
    'Save a recovery point',
    'Link items',
    'Enable a pilot',
    'Resume sync',
    'Enable the rest',
    // Sections and navigation
    'Shopify sync',
    'Shopify setup',
    'Open Shopify sync',
    'Status',
    'Alerts',
    'Rollout',
    'Queue',
    'Undo',
    'Recent activity',
    // Stage buttons and fields
    'Store name',
    'Look up locations',
    'Save connection',
    'Save and pause sync',
    'Run the preview',
    'Run the preview again',
    'Download CSV',
    'Find an item',
    'Enable pilot items',
    'Continue enabling',
    'Preview corrections',
    'Apply and resume',
    'Apply corrections and resume',
    'Go to Resume sync',
    // Pause, undo, queue
    'Pause sync',
    'Why are you pausing?',
    'Refresh',
    'Preview changes',
    'Reverse changes already sent to Shopify',
    'Restore a recovery point',
    'Restore this recovery point',
    'Retry',
    'Mark delivered',
    'Resend',
    'Discard this change',
    'Acknowledge',
    'Acknowledge all',
    // Badges and facts
    'Paused',
    'Running',
    'Failed',
    'Failed, may have gone through',
    'Needs review',
    'Stuck',
    'Items linked',
    'Items with sync on',
    'Last change sent to Shopify',
    'Last change received from Shopify',
    'Last check against Shopify',
    'Changes that need attention',
    'Changes stuck',
    'Open alerts',
    // Messages and warnings
    'Shopify is not connected yet',
    'Checks against Shopify may have stopped',
    'Could not reach the sync service',
    'Shopify has not given RavenPOS the access it needs',
    // The warning line on every admin page, and the reason next to a disabled "Resume sync"
    'Shopify sync may have stopped.',
    'Open Shopify setup.',
    'Turn sync on for at least one item first',
    // Alert wording, recovery point kinds, activity wording
    'Sync was paused',
    'A change could not be delivered to Shopify',
    'A change needs your review',
    'The Shopify notification connection was set up again',
    'Shopify access needs attention',
    'Linked products were not found in Shopify',
    'Checking counts against Shopify failed',
    'Changes are not reaching Shopify',
    'Saved from the setup steps',
    'Saved automatically before enabling items',
    'Saved automatically before a restore',
    'Received from Shopify',
];

// Labels that live on the registers, not on the Shopify page: looked for anywhere in src/.
const REGISTER_LABELS = ['selling anyway', 'Adjust by'];

// Messages written by the server (functions or migrations), quoted in the runbook.
const SERVER_MESSAGES = [
    'Unexpected Shopify permissions',
    'Pause and roll back item sync before changing the store or location',
    'Could not set up the Shopify webhook, so nothing was enabled.',
    'Check the configured Shopify location',
    'Internal error',
    'This endpoint has been retired',
    'Resolve the duplicates first.',
    'Preview is out of date',
    'This item has changes that have not reached Shopify yet. Resolve them on the Shopify setup page before deleting.',
];

// Names that are data or generic words, not code: allowed in backticks without being found in the code.
const NOT_CODE = new Set(['true', 'false', 'skipped: true', 'RESTORE', 'REMOVE', 'gid://ravenpos/ShopifyOutbox/', 'ALY-...', 'ALY-SAL-PEL', 'ALY-SAL-PEL-BAG', 'ALY-LPU-001']);
// Columns and tables that live in extensions (pg_cron, pg_net) or system views, not in this repository's migrations.
const EXTENSION_NAMES = new Set(['cron.job', 'cron.job_run_details', 'net._http_response', 'pg_policies', 'jobname', 'status_code', 'return_message', 'start_time', 'job_run_details', '_http_response', 'cron.unschedule', 'cron.schedule', 'vault.secrets', 'vault.decrypted_secrets', 'vault.create_secret', 'vault.update_secret']);
// Old secrets the runbook says are no longer read: asserted below to really be unread.
const RETIRED_SECRETS = ['SHOPIFY_STORE_NAME', 'SHOPIFY_LOCATION_ID', 'SHOPIFY_API_VERSION', 'SHOPIFY_WEBHOOK_SECRET'];
// Secrets the release step tells the owner to set: each must be read by a function.
const RELEASE_SECRETS = ['SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET', 'SHOPIFY_SYNC_CRON_SECRET', 'SHOPIFY_SYNC_ALERT_EMAIL', 'RESEND_API_KEY'];
const CLI_COMMANDS = new Set(['db push', 'migration list', 'functions deploy', 'functions list', 'secrets set', 'secrets list', 'projects list']);

function walk(dir: string, accept: (name: string) => boolean): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === '.git') continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p, accept));
        else if (accept(name)) out.push(p);
    }
    return out;
}

const read = (files: string[]) => files.map((f) => readFileSync(f, 'utf8')).join('\n');
const SRC = read(walk(join(ROOT, 'src'), (n) => /\.(ts|tsx)$/.test(n)));
const FUNCTIONS = read(walk(join(ROOT, 'supabase', 'functions'), (n) => n.endsWith('.ts')));
// Labels the runbook tells the owner to press are looked for in the Shopify page's own files, so a generic word
// ("Status", "Queue", "Retry") cannot be satisfied by an unrelated screen.
const PAGE_FILES = [
    join(ROOT, 'src', 'pages', 'ShopifySetup.tsx'),
    join(ROOT, 'src', 'components', 'integrations', 'ShopifySync.tsx'),
    join(ROOT, 'src', 'components', 'layout', 'portalNavigation.ts'),
    ...walk(join(ROOT, 'src', 'components', 'integrations', 'shopify'), (n) => /\.(ts|tsx)$/.test(n)),
    ...walk(join(ROOT, 'src', 'lib'), (n) => /^shopifySync.*\.ts$/.test(n)),
];
const PAGE_SRC = read(PAGE_FILES);
const MIGRATIONS = read(walk(join(ROOT, 'supabase', 'migrations'), (n) => n.endsWith('.sql')));
// The base tables (items, consignors, ...) come from schema.sql; the migrations build on it.
const BASE_SCHEMA = readFileSync(join(ROOT, 'supabase', 'schema.sql'), 'utf8');
const ELECTRON = read(walk(join(ROOT, 'electron'), (n) => n.endsWith('.cjs')));
const SCRIPTS = read(walk(join(ROOT, 'scripts'), (n) => n.endsWith('.sh')));
const CONFIG = readFileSync(join(ROOT, 'supabase', 'config.toml'), 'utf8');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
const ALL_CODE = [SRC, FUNCTIONS, MIGRATIONS, ELECTRON, SCRIPTS, CONFIG].join('\n');

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (haystack: string, word: string) => new RegExp(`(?<![A-Za-z0-9_])${escapeRe(word)}(?![A-Za-z0-9_])`).test(haystack);

// --- Split the document: prose (no fences), fenced blocks, inline code spans -------------------------------------
const fences: string[] = [];
const prose = DOC.replace(/```[a-z]*\n([\s\S]*?)```/g, (_m, body: string) => {
    fences.push(body);
    return '\n';
});
const inlineTokens = [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
const proseNoCode = prose.replace(/`[^`\n]+`/g, ' ');
const quoted = [...new Set([...proseNoCode.matchAll(/"([^"\n]+)"/g)].map((m) => m[1]))];

const denoEnvNames = new Set([...FUNCTIONS.matchAll(/Deno\.env\.get\('([A-Z0-9_]+)'\)/g)].map((m) => m[1]));
const functionNames = new Set([...CONFIG.matchAll(/^\[functions\.([a-z0-9-]+)\]/gm)].map((m) => m[1]));
// Function name -> parameter lists of its latest definitions, replaying every CREATE and DROP in migration order,
// so a function that a later migration drops (and does not create again) is not "defined".
const functionSignatures = new Map<string, string[]>();
for (const file of walk(join(ROOT, 'supabase', 'migrations'), (n) => n.endsWith('.sql')).sort()) {
    const sql = readFileSync(file, 'utf8');
    for (const m of sql.matchAll(/(CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION|DROP\s+FUNCTION(?:\s+IF\s+EXISTS)?)\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(/gi)) {
        const name = m[2].toLowerCase();
        const open = (m.index as number) + m[0].length;
        let depth = 1;
        let end = open;
        while (end < sql.length && depth > 0) {
            if (sql[end] === '(') depth++;
            else if (sql[end] === ')') depth--;
            end++;
        }
        const params = sql.slice(open, end - 1);
        const kept = (functionSignatures.get(name) ?? []).filter((sig) => !sameTypes(sig, params));
        if (/^DROP/i.test(m[1])) {
            if (kept.length > 0) functionSignatures.set(name, kept);
            else functionSignatures.delete(name);
        } else {
            functionSignatures.set(name, [...kept, params]);
        }
    }
}
const definedFunctions = new Set(functionSignatures.keys());
const definedTables = new Set([...(BASE_SCHEMA + '\n' + MIGRATIONS).matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase()));

/** Top-level comma split (ignores commas inside brackets and single quotes). */
function splitTopLevel(text: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quote = false;
    let current = '';
    for (const c of text) {
        if (c === "'") quote = !quote;
        if (!quote && (c === '(' || c === '[')) depth++;
        if (!quote && (c === ')' || c === ']')) depth--;
        if (!quote && depth === 0 && c === ',') {
            parts.push(current.trim());
            current = '';
        } else current += c;
    }
    if (current.trim() !== '') parts.push(current.trim());
    return parts;
}

/** The parameter types of a parameter list, e.g. "p_a uuid, p_b boolean DEFAULT false" -> "uuid,boolean". */
function paramTypes(params: string): string {
    return splitTopLevel(params)
        .map((p) => p.replace(/\s+DEFAULT\s+[\s\S]*$/i, '').replace(/^(?:IN|OUT|INOUT)\s+/i, '').trim().split(/\s+/).slice(1).join(' '))
        .join(',')
        .toLowerCase();
}

function sameTypes(a: string, b: string): boolean {
    return paramTypes(a) === paramTypes(b);
}

/** [min, max] number of arguments the latest definitions of a function accept (a default makes the minimum smaller). */
function arity(name: string): [number, number][] {
    return (functionSignatures.get(name) ?? []).map((params) => {
        const list = splitTopLevel(params);
        return [list.filter((p) => !/\sDEFAULT\s/i.test(p)).length, list.length] as [number, number];
    });
}

// Column names the runbook's own SQL gives to its results (select ... as url_set).
const docAliases = new Set([...fences.join('\n').matchAll(/\bas\s+([a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase()));

describe('docs/SHOPIFY_SYNC.md names', () => {
    it('reads the document and finds the things it must check', () => {
        expect(DOC.length).toBeGreaterThan(10_000);
        expect(inlineTokens.length).toBeGreaterThan(100);
        expect(fences.length).toBeGreaterThan(10);
        expect(quoted.length).toBeGreaterThan(40);
        expect(functionNames.size).toBeGreaterThanOrEqual(8);
        expect(definedFunctions.size).toBeGreaterThan(30);
    });

    describe('labels', () => {
        it('every listed label exists verbatim in src/ and in the runbook', () => {
            for (const label of UI_LABELS) {
                expect(PAGE_SRC.includes(label), `"${label}" not found in the Shopify page files`).toBe(true);
                expect(DOC.includes(label), `"${label}" not found in the runbook`).toBe(true);
            }
            for (const label of REGISTER_LABELS) {
                expect(SRC.includes(label), `"${label}" not found in src/`).toBe(true);
                expect(DOC.includes(label), `"${label}" not found in the runbook`).toBe(true);
            }
        });

        it('the stage titles are the page\'s stage titles, in the page\'s order', () => {
            const titles = Object.values(STAGE_TITLES);
            expect(titles).toEqual([
                'Connect your store',
                'Preview the link',
                'Save a recovery point',
                'Link items',
                'Enable a pilot',
                'Resume sync',
                'Enable the rest',
            ]);
            const at = titles.map((t) => DOC.indexOf(`### Stage ${titles.indexOf(t) + 1}. "${t}"`));
            expect(at.every((i) => i >= 0), 'each stage has a heading with its page number and title').toBe(true);
            expect([...at].sort((a, b) => a - b)).toEqual(at);
        });

        it('the server messages quoted in the runbook exist in the functions or migrations', () => {
            for (const message of SERVER_MESSAGES) {
                expect(FUNCTIONS.includes(message) || MIGRATIONS.includes(message), `"${message}" not found`).toBe(true);
                expect(DOC.includes(message), `"${message}" not in the runbook`).toBe(true);
            }
        });

        it('every phrase in double quotes in the prose exists verbatim in the code', () => {
            const corpus = [SRC, FUNCTIONS, MIGRATIONS, ELECTRON].join('\n');
            const missing = quoted.filter((q) => !corpus.includes(q));
            expect(missing).toEqual([]);
        });
    });

    describe('backticked identifiers', () => {
        const unchecked: string[] = [];

        it('functions, settings, secrets, scopes, npm scripts, files, tables and other names exist', () => {
            for (const token of inlineTokens) {
                if (token.includes('<') || NOT_CODE.has(token) || EXTENSION_NAMES.has(token)) continue;

                // npm run <script> and supabase <a> <b>
                const npm = /^npm run ([\w:-]+)$/.exec(token);
                if (npm) {
                    expect(PKG.scripts[npm[1]], `npm script ${npm[1]}`).toBeDefined();
                    continue;
                }
                const cli = /^supabase ([a-z]+ [a-z]+)\b/.exec(token);
                if (cli) {
                    expect(CLI_COMMANDS.has(cli[1]), `supabase ${cli[1]} is not in the documented command list`).toBe(true);
                    continue;
                }
                // A phrase with spaces is SQL or prose: its names are checked below as fenced SQL if it matters.
                if (/\s/.test(token)) {
                    const sqlish = /^(select|update|set role)\b/i.test(token);
                    if (sqlish) checkSql(token);
                    continue;
                }

                // app.settings.<name>
                if (/^app\.settings\.[a-z_]+$/.test(token)) {
                    expect(MIGRATIONS.includes(token), `setting ${token}`).toBe(true);
                    continue;
                }
                // function or RPC: name(...)
                const fn = /^(?:public\.)?([a-z_][a-z0-9_]*)\(.*\)$/.exec(token);
                if (fn) {
                    expect(definedFunctions.has(fn[1]), `function ${fn[1]}() is not defined in a migration`).toBe(true);
                    continue;
                }
                // public.<table>
                const pub = /^public\.([a-z_][a-z0-9_]*)$/.exec(token);
                if (pub) {
                    expect(definedTables.has(pub[1]) || definedFunctions.has(pub[1]), `public.${pub[1]}`).toBe(true);
                    continue;
                }
                // scope
                if (/^(read|write)_[a-z_]+$/.test(token)) {
                    expect((ALLOWED_SCOPES as readonly string[]).includes(token), `scope ${token} is not one of the four allowed scopes`).toBe(true);
                    continue;
                }
                // secret or constant (ALL_CAPS_WITH_UNDERSCORES)
                if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(token)) {
                    if (RETIRED_SECRETS.includes(token)) continue;
                    const known = denoEnvNames.has(token) || hasWord(SCRIPTS, token) || hasWord(FUNCTIONS, token) || hasWord(SRC, token);
                    expect(known, `name ${token} not found in the code`).toBe(true);
                    continue;
                }
                // path
                if (token.includes('/') && !token.startsWith('/') && !token.includes('://')) {
                    expect(pathExists(token), `path ${token} does not exist`).toBe(true);
                    continue;
                }
                // route
                if (token.startsWith('/admin/')) {
                    const last = token.split('/').filter(Boolean).pop() as string;
                    expect(SRC.includes(`"${last}"`) || SRC.includes(`'${last}'`) || SRC.includes(token), `route ${token}`).toBe(true);
                    continue;
                }
                if (token.startsWith('/functions/v1/')) {
                    expect(functionNames.has(token.split('/').pop() as string), `function route ${token}`).toBe(true);
                    continue;
                }
                // file name
                if (/^[\w.-]+\.(sql|ts|tsx|toml|sh|cjs)$/.test(token)) {
                    const found = walk(ROOT, (n) => n === token).filter((f) => !relative(ROOT, f).startsWith('.'));
                    expect(found.length > 0, `file ${token}`).toBe(true);
                    continue;
                }
                // function folder or deployed function name (kebab-case)
                if (/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(token)) {
                    if (/shopify/.test(token)) expect(functionNames.has(token), `edge function ${token} is not in supabase/config.toml`).toBe(true);
                    else expect(hasWord(ALL_CODE, token), `name ${token}`).toBe(true);
                    continue;
                }
                // everything else (snake_case, camelCase, words): must be a word somewhere in the code
                if (docAliases.has(token)) continue;
                if (!hasWord(ALL_CODE, token) && !hasWord(MIGRATIONS, token.replace(/^public\./, ''))) unchecked.push(token);
            }
            expect(unchecked, 'backticked names not found anywhere in the code').toEqual([]);
        });
    });

    describe('commands and SQL in code blocks', () => {
        it('every public function the SQL calls exists in a migration', () => {
            const names = [...fences.join('\n').matchAll(/\bpublic\.([a-z_][a-z0-9_]*)\s*\(/g)].map((m) => m[1]);
            expect([...new Set(names)].sort()).toEqual(['restore_shopify_sync_snapshot', 'set_shopify_sync_paused', 'shopify_sync_schedule_jobs', 'shopify_sync_setting', 'void_shopify_outbox']);
            for (const n of names) expect(definedFunctions.has(n), `public.${n}()`).toBe(true);
        });

        it('every public function call in the SQL passes a number of arguments the function accepts', () => {
            const text = fences.join('\n');
            const calls = [...text.matchAll(/\bpublic\.([a-z_][a-z0-9_]*)\(/g)];
            expect(calls.length).toBeGreaterThan(5);
            for (const m of calls) {
                const open = (m.index as number) + m[0].length;
                let depth = 1;
                let end = open;
                while (end < text.length && depth > 0) {
                    if (text[end] === '(') depth++;
                    else if (text[end] === ')') depth--;
                    end++;
                }
                const args = splitTopLevel(text.slice(open, end - 1)).length;
                const ok = arity(m[1]).some(([min, max]) => args >= min && args <= max);
                expect(ok, `public.${m[1]}() is called with ${args} arguments; accepted: ${JSON.stringify(arity(m[1]))}`).toBe(true);
            }
        });

        it('every function deployed in the runbook is configured, has a folder, and verify_jwt is false for all eight', () => {
            const deployed = [...fences.join('\n').matchAll(/supabase functions deploy ([a-z0-9-]+)/g)].map((m) => m[1]);
            expect(deployed.sort()).toEqual(
                [
                    'force-sync-from-shopify',
                    'get-shopify-locations',
                    'import-shopify-products',
                    'push-to-shopify',
                    'shopify-reconcile',
                    'shopify-sync-admin',
                    'shopify-sync-worker',
                    'shopify-webhook',
                ].sort(),
            );
            for (const name of deployed) {
                expect(functionNames.has(name), `${name} in config.toml`).toBe(true);
                expect(existsSync(join(ROOT, 'supabase', 'functions', name, 'index.ts')), `${name}/index.ts`).toBe(true);
                const section = new RegExp(`\\[functions\\.${escapeRe(name)}\\]\\s*\\nverify_jwt = (true|false)`).exec(CONFIG);
                expect(section?.[1], `${name} verify_jwt`).toBe('false');
            }
        });

        it('npm scripts, CLI commands and exported variables used in the blocks exist', () => {
            const text = fences.join('\n');
            for (const m of text.matchAll(/npm run ([\w:-]+)/g)) expect(PKG.scripts[m[1]], `npm run ${m[1]}`).toBeDefined();
            for (const m of text.matchAll(/^\s*supabase (.+)$/gm)) {
                const link = /^link --project-ref <(TEST-PROJECT-REF|PRODUCTION-REF)>$/.test(m[1].trim());
                const known = CLI_COMMANDS.has((/^([a-z]+ [a-z]+)/.exec(m[1]) ?? [])[1] ?? '');
                expect(link || known, `supabase ${m[1]}`).toBe(true);
            }
            for (const m of text.matchAll(/^export ([A-Z_]+)=/gm)) expect(hasWord(SCRIPTS, m[1]), `export ${m[1]}`).toBe(true);
            for (const m of text.matchAll(/app\.settings\.[a-z_]+/g)) expect(MIGRATIONS.includes(m[0]), m[0]).toBe(true);
        });

        it('the secrets set command uses names the functions read, and only those', () => {
            const cmd = /supabase secrets set ([^\n]+)/.exec(fences.join('\n'));
            expect(cmd).not.toBeNull();
            const names = [...(cmd as RegExpExecArray)[1].matchAll(/([A-Z][A-Z0-9_]+)=/g)].map((m) => m[1]);
            expect(names.sort()).toEqual(['SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET', 'SHOPIFY_SYNC_ALERT_EMAIL', 'SHOPIFY_SYNC_CRON_SECRET']);
            for (const n of names) expect(denoEnvNames.has(n), `${n} is read by a function`).toBe(true);
        });

        it('the secrets table lists names that are read, and the retired ones are not read', () => {
            for (const n of RELEASE_SECRETS) {
                expect(denoEnvNames.has(n), `${n} is read by a function`).toBe(true);
                expect(DOC.includes(`\`${n}\``), `${n} documented`).toBe(true);
            }
            for (const n of RETIRED_SECRETS) {
                expect(denoEnvNames.has(n), `${n} must not be read any more`).toBe(false);
                expect(DOC.includes(`\`${n}\``), `${n} mentioned as retired`).toBe(true);
            }
        });

        it('SQL fragments only name tables, columns and cron jobs that exist', () => {
            for (const block of fences) checkSql(block);
            const jobs = [...fences.join('\n').matchAll(/cron\.unschedule\('([^']+)'\)/g)].map((m) => m[1]);
            expect(jobs.sort()).toEqual(['shopify-reconcile', 'shopify-sync-worker']);
            for (const j of jobs) expect(MIGRATIONS.includes(`'${j}'`), `cron job ${j}`).toBe(true);
        });
    });

    describe('numbers and lists', () => {
        const cron = readFileSync(join(ROOT, 'supabase', 'migrations', '20261210125000_shopify_sync_cron.sql'), 'utf8');

        it('the schedules in the runbook are the schedules in the cron migration', () => {
            expect(cron).toContain("('shopify-sync-worker', '* * * * *'");
            expect(cron).toContain("('shopify-reconcile',   '*/15 * * * *'");
            expect(DOC).toContain('`shopify-sync-worker` with `* * * * *` (every minute)');
            expect(DOC).toContain('`shopify-reconcile` with `*/15 * * * *` (every 15 minutes)');
        });

        it('the limits in the runbook are the limits in the code', () => {
            expect(BREAKER_LIMIT).toBe(25);
            expect(DOC).toContain(`more than ${BREAKER_LIMIT} items`);
            expect(PILOT_SIZE).toBe(5);
            expect(DOC).toContain(`up to **${PILOT_SIZE}** linked items`);
            expect(RESTORE_WAIT_MINUTES).toBe(2);
            expect(DOC).toContain(`**Wait at least ${RESTORE_WAIT_MINUTES} minutes**`);
            expect(CHECK_STALE_MINUTES).toBe(45);
            expect(DOC).toContain(`${CHECK_STALE_MINUTES} minutes`);
            expect(MAX_REVERSAL_SPAN_DAYS).toBe(31);
            expect(DOC).toContain(`up to ${MAX_REVERSAL_SPAN_DAYS} days apart`);
            expect(MIGRATIONS).toContain("interval '12 hours'");
            expect(DOC).toContain('12 hours');
        });

        it('the migrations are listed in the order they are applied, and all of them', () => {
            const files = readdirSync(join(ROOT, 'supabase', 'migrations')).filter((f) => f.startsWith('20261210')).sort();
            const listed = [...DOC.matchAll(/^\d+\. `(20261210\d+_[a-z_]+\.sql)`/gm)].map((m) => m[1]);
            expect(listed).toEqual(files);
        });

        it('the health function, the stall alert and the API version are named as the code has them', () => {
            expect(definedFunctions.has('shopify_sync_health')).toBe(true);
            expect(DOC).toContain('`shopify_sync_health()`');
            expect(DOC).toContain('| "Changes are not reaching Shopify" | `sync_stalled` |');
            expect(DOC).toContain(`\`${SHOPIFY_API_VERSION}\``);
            expect(DOC).toContain('3.14.0');
            expect(DOC).not.toContain('<RELEASE-VERSION>');
            const files = readdirSync(join(ROOT, 'supabase', 'migrations')).filter((f) => f.startsWith('20261210'));
            const words = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
            const n = words[files.length];
            expect(DOC).toContain(`the ${n} listed below`);
            expect(DOC).toContain(`exactly these ${n} files and nothing else. If it lists any other file, or fewer than ${n} new ones`);
        });

        it('the four allowed scopes are named, and write_products is only named as not granted', () => {
            for (const s of ALLOWED_SCOPES) expect(DOC.includes(`\`${s}\``), s).toBe(true);
            expect(ALLOWED_SCOPES).toHaveLength(4);
            expect(DOC).not.toMatch(/`write_products`/);
        });

        it('every alert kind the database allows is explained, and no other is', () => {
            // The latest definition of the kind constraint wins: read every migration that sets it, in order.
            const files = readdirSync(join(ROOT, 'supabase', 'migrations')).filter((f) => f.startsWith('20261210')).sort();
            const checks = files
                .map((f) => /ADD CONSTRAINT shopify_sync_alerts_kind_check\s+CHECK \(kind IN \(([^)]+)\)\)/.exec(readFileSync(join(ROOT, 'supabase', 'migrations', f), 'utf8')))
                .filter((m): m is RegExpExecArray => m !== null);
            expect(checks.length).toBeGreaterThan(0);
            const kinds = [...checks[checks.length - 1][1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
            expect(kinds).toHaveLength(8);
            expect(kinds).toContain('sync_stalled');
            for (const k of kinds) expect(DOC.includes(`| \`${k}\` |`), `alert kind ${k} has a row`).toBe(true);
            const rows = [...DOC.matchAll(/\| "[^"]+" \| `([a-z_]+)` \|/g)].map((m) => m[1]);
            expect(rows.sort()).toEqual([...kinds].sort());
        });

        it('the Vault secret names in the runbook are the names the settings helper reads', () => {
            const helper = readFileSync(join(ROOT, 'supabase', 'migrations', '20261210128000_shopify_sync_settings_from_vault.sql'), 'utf8');
            for (const name of ['shopify_sync_supabase_url', 'shopify_sync_cron_secret']) {
                expect(helper.includes(`'${name}'`), `${name} read by shopify_sync_setting`).toBe(true);
                expect(DOC.includes(`'${name}'`), `${name} stored in the runbook`).toBe(true);
            }
            // Every vault.create_secret(value, name) in the runbook stores under one of the two names the helper reads, and both are stored.
            const stored = [...fences.join('\n').matchAll(/vault\.create_secret\(\s*'[^']*'\s*,\s*'([^']*)'\s*\)/g)].map((m) => m[1]);
            expect(stored.sort()).toEqual(['shopify_sync_cron_secret', 'shopify_sync_supabase_url']);
            const updated = [...fences.join('\n').matchAll(/vault\.update_secret\([^)]*\)[^;]*where name = '([^']*)'/g)].map((m) => m[1]);
            for (const name of updated) expect(['shopify_sync_cron_secret', 'shopify_sync_supabase_url']).toContain(name);
        });
    });
});

// --- helpers (hoisted function declarations) -------------------------------------------------------------------

function pathExists(token: string): boolean {
    const cleaned = token.replace(/\/$/, '');
    const bases = ['', 'supabase/functions/', 'supabase/functions/_shared/', 'supabase/', 'src/'];
    if (cleaned.includes('*')) {
        const re = new RegExp(`^${escapeRe(cleaned).replace(/\\\*/g, '[^/]*')}$`);
        const all = walk(ROOT, () => true).map((f) => relative(ROOT, f).split(sep).join('/'));
        return all.some((f) => re.test(f) && !f.startsWith('.'));
    }
    // Paths such as _shared/shopifySync/client.ts or `.../shopify/` may be written relative to a known base.
    return bases.some((b) => existsSync(join(ROOT, b, cleaned)));
}

function checkSql(sql: string): void {
    // Drop string literals and comments; collect the aliases the SQL defines itself.
    const bare = sql
        .replace(/--[^\n]*/g, ' ')
        .replace(/'(?:[^']|'')*'/g, "''")
        .replace(/"[^"]*"/g, ' ');
    const aliases = new Set([...bare.matchAll(/\bas\s+([a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase()));
    for (const m of bare.matchAll(/\b(?:from|update|into|join)\s+((?:public\.|cron\.|net\.)?[a-z_][a-z0-9_.]*)/gi)) {
        const name = m[1].toLowerCase();
        if (name === 'public.shopify_config' || EXTENSION_NAMES.has(name)) {
            if (name.startsWith('public.')) expect(definedTables.has(name.slice(7)), `table ${name}`).toBe(true);
            continue;
        }
        const bareName = name.replace(/^public\./, '');
        if (/^(select|set|the|a|an)$/.test(bareName)) continue;
        expect(definedTables.has(bareName) || EXTENSION_NAMES.has(bareName), `table ${name} is not created by a migration`).toBe(true);
    }
    // Every snake_case word is a column, table or function that exists, or an alias the SQL defines.
    for (const m of bare.matchAll(/(?<![A-Za-z0-9_.])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?![A-Za-z0-9_])/g)) {
        const word = m[1];
        if (aliases.has(word) || EXTENSION_NAMES.has(word)) continue;
        expect(hasWord(BASE_SCHEMA + '\n' + MIGRATIONS, word), `SQL name ${word} not found in the base schema or the migrations`).toBe(true);
    }
}

// docs/SHOPIFY_PACKS.md: the packs section, kept in its own file until the December 12 edits to SHOPIFY_SYNC.md are merged.
describe('docs/SHOPIFY_PACKS.md names', () => {
    const PACKS_DOC = readFileSync(join(ROOT, 'docs', 'SHOPIFY_PACKS.md'), 'utf8');
    const packsProse = PACKS_DOC.replace(/```[a-z]*\n[\s\S]*?```/g, '\n');
    const packsTokens = [...packsProse.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());

    it('uses the names the feature is built on, and each exists in a migration', () => {
        for (const name of ['shopify_sync_packs', 'resolve_stock_target', 'pack_unsupported', 'pack_of_item_id', 'pack_size', 'pack_unsupported_reason', 'pack_active_single']) {
            expect(PACKS_DOC.includes(name), `${name} not in the packs doc`).toBe(true);
            expect(hasWord(MIGRATIONS, name), `${name} not in the migrations`).toBe(true);
        }
    });

    it('names the three unsupported reasons the code can produce', () => {
        for (const reason of ['single_not_synced', 'multi_component', 'invalid_component']) {
            expect(PACKS_DOC.includes(`\`${reason}\``), `${reason} not in the packs doc`).toBe(true);
            expect(MIGRATIONS.includes(`'${reason}'`), `${reason} not in the migrations`).toBe(true);
        }
    });

    it('every button, notice and label it quotes exists in src/', () => {
        for (const label of ['Check pending pack changes', 'Counted from', 'Adjust by', 'Shopify bundles RavenPOS', 'This is a pack; turn sync on for its single first', 'A Shopify bundle could not be set up as a pack']) {
            expect(SRC.includes(label), `"${label}" not found in src/`).toBe(true);
            expect(PACKS_DOC.includes(label), `"${label}" not in the packs doc`).toBe(true);
        }
        expect(SRC.includes('Shopify is not tracking this pack'), 'tracking notice').toBe(true);
        expect(PACKS_DOC.includes('Shopify is not tracking this pack'), 'tracking notice in doc').toBe(true);
    });

    it('every backticked file, function and snake_case name exists', () => {
        for (const token of packsTokens) {
            if (/\s/.test(token) || token === 'variant_missing') continue;
            if (token.includes('/')) {
                expect(existsSync(join(ROOT, token)), `path ${token}`).toBe(true);
            } else if (/^[a-z]+(_[a-z]+)+$/.test(token)) {
                expect(hasWord(ALL_CODE, token), `name ${token}`).toBe(true);
            }
        }
        expect(hasWord(ALL_CODE, 'variant_missing')).toBe(true);
    });

    it('the release steps list every packs migration, in file order', () => {
        const files = readdirSync(join(ROOT, 'supabase', 'migrations'))
            .filter((f) => f.startsWith('20261219') && f.endsWith('.sql'))
            .sort();
        expect(files.length).toBe(5);
        const positions = files.map((f) => PACKS_DOC.indexOf(`\`supabase/migrations/${f}\``));
        for (const [i, f] of files.entries()) expect(positions[i], `${f} not in the release steps`).toBeGreaterThan(-1);
        expect([...positions].sort((a, b) => a - b)).toEqual(positions);
        for (const fn of ['shopify-sync-admin', 'shopify-reconcile', 'shopify-sync-worker', 'shopify-webhook']) {
            expect(PACKS_DOC.includes(`supabase functions deploy ${fn}`), `${fn} not in the release steps`).toBe(true);
        }
    });
});
