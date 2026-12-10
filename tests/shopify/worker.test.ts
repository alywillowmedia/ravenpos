import { describe, expect, it, vi } from 'vitest';
import { raiseAlert } from '../../supabase/functions/_shared/shopifySync/alerts.ts';
import { makeAlerter, runWorker, type WorkerDeps } from '../../supabase/functions/_shared/shopifySync/worker.ts';
import type { ShopifyClient } from '../../supabase/functions/_shared/shopifySync/client.ts';
import {
    ShopifyDefinitiveError,
    ShopifyIdempotencyError,
    ShopifyRetryableError,
    ShopifyScopeError,
    ShopifyUnknownOutcomeError,
    SyncDbError,
    type OutboxRow,
} from '../../supabase/functions/_shared/shopifySync/types.ts';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const config = { storeName: 's', locationId: 'loc-1', consignorId: 'c', syncPaused: false, webhookSubscriptionId: null };

const row = (id: string, over: Partial<OutboxRow> = {}): OutboxRow => ({
    id,
    item_id: `item-${id}`,
    shopify_inventory_item_id: `inv-${id}`,
    delta: -1,
    claimed_at: new Date(NOW - 1000).toISOString(),
    attempts: 1,
    reason: null,
    ...over,
});

type Call = { fn: string; args: Record<string, unknown> | undefined };

function setup(opts: {
    batches?: OutboxRow[][];
    cfg?: typeof config | null;
    shopify?: Partial<ShopifyClient>;
    rpc?: (fn: string, args?: Record<string, unknown>) => unknown;
    now?: () => number;
    sendEmail?: () => Promise<void>;
}) {
    const batches = [...(opts.batches ?? [])];
    const calls: Call[] = [];
    const inserts: { table: string; row: Record<string, unknown> }[] = [];
    const emails: string[] = [];
    const db = {
        rpc: vi.fn(async (fn: string, args?: Record<string, unknown>) => {
            calls.push({ fn, args });
            if (opts.rpc) {
                const r = opts.rpc(fn, args);
                if (r !== undefined) return r;
            }
            if (fn === 'claim_shopify_outbox') return batches.shift() ?? [];
            if (fn === 'shopify_recent_alert_exists') return false;
            if (fn === 'fail_shopify_outbox') return 'pending';
            if (fn === 'complete_shopify_outbox') return { outcome: 'sent' };
            if (fn === 'release_shopify_outbox') return 'pending';
            return null;
        }),
        insert: vi.fn(async (table: string, r: Record<string, unknown>) => {
            inserts.push({ table, row: r });
        }),
        getConfig: vi.fn(async () => (opts.cfg === undefined ? config : opts.cfg)),
    };
    const shopify: ShopifyClient = {
        assertScopes: vi.fn(async () => {}),
        listLocations: vi.fn(),
        listVariants: vi.fn(),
        getInventoryLevel: vi.fn(async () => ({ available: 7, updatedAt: '2026-12-10T11:59:00Z' })),
        adjustAvailable: vi.fn(async () => {}),
        listWebhookSubscriptions: vi.fn(),
        createInventoryWebhook: vi.fn(),
        deleteWebhook: vi.fn(),
        ...opts.shopify,
    } as ShopifyClient;
    const deps: WorkerDeps = {
        db: db as unknown as WorkerDeps['db'],
        shopify,
        alerts: {
            db: db as unknown as WorkerDeps['db'],
            sendEmail: vi.fn(async (s: string) => {
                emails.push(s);
                if (opts.sendEmail) await opts.sendEmail();
            }),
        },
        now: opts.now ?? (() => NOW),
    };
    const callsTo = (fn: string) => calls.filter((c) => c.fn === fn);
    return { deps, shopify, calls, callsTo, inserts, emails };
}

describe('runWorker', () => {
    it('sends each claimed row with its id as idempotency key and completes with the level read', async () => {
        const t = setup({
            batches: [[row('a'), row('b')]],
            shopify: {
                getInventoryLevel: vi.fn(async (inv: string) =>
                    inv === 'inv-a' ? { available: 4, updatedAt: '2026-12-10T11:00:00Z' } : { available: 9, updatedAt: '2026-12-10T11:01:00Z' },
                ),
            },
        });
        const res = await runWorker(t.deps);
        expect(res).toMatchObject({ sent: 2, retried: 0, failed: 0, needsReview: 0, released: 0, errors: 0, skipped: null });
        expect(t.shopify.adjustAvailable).toHaveBeenNthCalledWith(1, { inventoryItemId: 'inv-a', locationId: 'loc-1', delta: -1, idempotencyKey: 'a' });
        expect(t.shopify.adjustAvailable).toHaveBeenNthCalledWith(2, { inventoryItemId: 'inv-b', locationId: 'loc-1', delta: -1, idempotencyKey: 'b' });
        expect(t.callsTo('complete_shopify_outbox').map((c) => c.args)).toEqual([
            { p_id: 'a', p_available: 4, p_shopify_updated_at: '2026-12-10T11:00:00Z' },
            { p_id: 'b', p_available: 9, p_shopify_updated_at: '2026-12-10T11:01:00Z' },
        ]);
    });

    it('processes rows sequentially', async () => {
        const order: string[] = [];
        const t = setup({
            batches: [[row('a'), row('b')]],
            shopify: {
                adjustAvailable: vi.fn(async (a: { idempotencyKey: string }) => {
                    order.push(`start-${a.idempotencyKey}`);
                    await new Promise((r) => setTimeout(r, 5));
                    order.push(`end-${a.idempotencyKey}`);
                }),
            },
        });
        await runWorker(t.deps);
        expect(order).toEqual(['start-a', 'end-a', 'start-b', 'end-b']);
    });

    it('retryable error is recorded as retryable with no alert', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyRetryableError('throttled', 'THROTTLED'); }) },
        });
        const res = await runWorker(t.deps);
        expect(t.callsTo('fail_shopify_outbox')[0].args).toEqual({ p_id: 'a', p_error: '[THROTTLED] throttled', p_kind: 'retryable' });
        expect(res.retried).toBe(1);
        expect(t.inserts).toEqual([]);
        expect(t.emails).toEqual([]);
    });

    it('unknown-outcome error uses kind unknown and alerts when the row needs review', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyUnknownOutcomeError('timed out'); }) },
            rpc: (fn) => (fn === 'fail_shopify_outbox' ? 'needs_review' : undefined),
        });
        const res = await runWorker(t.deps);
        expect(t.callsTo('fail_shopify_outbox')[0].args).toMatchObject({ p_kind: 'unknown', p_error: 'timed out' });
        expect(res.needsReview).toBe(1);
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['outbox_needs_review']);
        expect(t.inserts[0].row.detail).toMatchObject({ outboxId: 'a', delta: -1 });
    });

    it('definitive error that returns failed raises outbox_failed', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyDefinitiveError('bad item', 'INVALID'); }) },
            rpc: (fn) => (fn === 'fail_shopify_outbox' ? 'failed' : undefined),
        });
        const res = await runWorker(t.deps);
        expect(t.callsTo('fail_shopify_outbox')[0].args).toMatchObject({ p_kind: 'definitive' });
        expect(res.failed).toBe(1);
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['outbox_failed']);
    });

    it('non-Shopify errors map to unknown', async () => {
        for (const err of [new Error('bug'), 'a string']) {
            const t = setup({
                batches: [[row('a')]],
                shopify: { adjustAvailable: vi.fn(async () => { throw err; }) },
            });
            await runWorker(t.deps);
            expect(t.callsTo('fail_shopify_outbox')[0].args?.p_kind).toBe('unknown');
        }
    });

    it('idempotency errors map to review, carry the code, and alert when the row needs review', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyIdempotencyError('x', 'IDEMPOTENCY_KEY_PARAMETER_MISMATCH'); }) },
            rpc: (fn) => (fn === 'fail_shopify_outbox' ? 'needs_review' : undefined),
        });
        const res = await runWorker(t.deps);
        expect(t.callsTo('fail_shopify_outbox')[0].args).toEqual({ p_id: 'a', p_error: '[IDEMPOTENCY_KEY_PARAMETER_MISMATCH] x', p_kind: 'review' });
        expect(res.needsReview).toBe(1);
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['outbox_needs_review']);
    });

    it('a retryable error whose row comes back needs_review raises an alert', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyRetryableError('throttled'); }) },
            rpc: (fn) => (fn === 'fail_shopify_outbox' ? 'needs_review' : undefined),
        });
        const res = await runWorker(t.deps);
        expect(res.needsReview).toBe(1);
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['outbox_needs_review']);
    });

    it.each(['unknown', 'review'] as const)('a %s failure that finds the row voided is treated like voided-on-complete', async (kind) => {
        const err = kind === 'review' ? new ShopifyIdempotencyError('x', 'IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED') : new ShopifyUnknownOutcomeError('timeout');
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw err; }) },
            rpc: (fn) => (fn === 'fail_shopify_outbox' ? 'voided' : undefined),
        });
        const res = await runWorker(t.deps);
        expect(res.needsReview).toBe(1);
        expect(t.inserts).toHaveLength(1);
        expect(t.inserts[0].row.kind).toBe('outbox_needs_review');
        expect(t.inserts[0].row.detail).toMatchObject({ outboxId: 'a', delta: -1 });
        expect(JSON.stringify(t.inserts[0].row.detail)).toMatch(/cancelled/);
    });

    it('a definitive failure that finds the row voided raises nothing', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyDefinitiveError('x'); }) },
            rpc: (fn) => (fn === 'fail_shopify_outbox' ? 'voided' : undefined),
        });
        const res = await runWorker(t.deps);
        expect(res.needsReview).toBe(0);
        expect(t.inserts).toEqual([]);
    });

    it('truncates the error passed to fail_shopify_outbox to 500 characters', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyDefinitiveError('x'.repeat(2000), 'C'); }) },
        });
        await runWorker(t.deps);
        expect((t.callsTo('fail_shopify_outbox')[0].args?.p_error as string).length).toBe(500);
    });

    it('does not alert when fail_shopify_outbox reports a status other than failed/needs_review', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyDefinitiveError('x'); }) },
            rpc: (fn) => (fn === 'fail_shopify_outbox' ? 'sent' : undefined),
        });
        const res = await runWorker(t.deps);
        expect(res).toMatchObject({ failed: 0, needsReview: 0, retried: 0 });
        expect(t.inserts).toEqual([]);
    });

    it('sends a row with item_id null using shopify_inventory_item_id', async () => {
        const t = setup({ batches: [[row('a', { item_id: null })]] });
        const res = await runWorker(t.deps);
        expect(res.sent).toBe(1);
        expect(t.shopify.adjustAvailable).toHaveBeenCalledWith(expect.objectContaining({ inventoryItemId: 'inv-a' }));
    });

    it('completes with nulls when the level read throws, and does not fail the row', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { getInventoryLevel: vi.fn(async () => { throw new ShopifyRetryableError('throttled'); }) },
        });
        const res = await runWorker(t.deps);
        expect(t.callsTo('complete_shopify_outbox')[0].args).toEqual({ p_id: 'a', p_available: null, p_shopify_updated_at: null });
        expect(t.callsTo('fail_shopify_outbox')).toEqual([]);
        expect(res.sent).toBe(1);
    });

    it('completes with nulls when the level is null or incomplete (never a value with a null timestamp)', async () => {
        for (const level of [null, { available: 5, updatedAt: '' }]) {
            const t = setup({
                batches: [[row('a')]],
                shopify: { getInventoryLevel: vi.fn(async () => level as never) },
            });
            await runWorker(t.deps);
            expect(t.callsTo('complete_shopify_outbox')[0].args).toEqual({ p_id: 'a', p_available: null, p_shopify_updated_at: null });
        }
    });

    it('paused config makes no Shopify calls', async () => {
        const t = setup({ cfg: { ...config, syncPaused: true }, batches: [[row('a')]] });
        const res = await runWorker(t.deps);
        expect(res).toEqual({ sent: 0, retried: 0, failed: 0, needsReview: 0, released: 0, errors: 0, skipped: 'paused' });
        expect(t.shopify.assertScopes).not.toHaveBeenCalled();
        expect(t.shopify.adjustAvailable).not.toHaveBeenCalled();
        expect(t.callsTo('claim_shopify_outbox')).toEqual([]);
    });

    it('no config returns skipped no_config', async () => {
        const t = setup({ cfg: null });
        expect((await runWorker(t.deps)).skipped).toBe('no_config');
    });

    it('assertScopes failure pauses sync, raises scope_check_failed and claims nothing', async () => {
        const t = setup({
            batches: [[row('a')]],
            shopify: { assertScopes: vi.fn(async () => { throw new ShopifyScopeError('extra scope'); }) },
        });
        const res = await runWorker(t.deps);
        expect(res.skipped).toBe('scope');
        expect(t.callsTo('claim_shopify_outbox')).toEqual([]);
        expect(t.callsTo('set_shopify_sync_paused')[0].args).toEqual({ p_paused: true, p_reason: 'Unexpected Shopify permissions' });
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['scope_check_failed']);
        expect(t.inserts[0].row.emailed).toBe(false);
        expect(t.emails).toEqual(['RavenPOS Shopify sync: sync_paused']);
    });

    it('a pause is emailed every time, even when an email for the cause went out within the hour', async () => {
        const t = setup({
            rpc: (fn) => (fn === 'shopify_recent_alert_exists' ? true : undefined),
            shopify: { assertScopes: vi.fn(async () => { throw new ShopifyScopeError('extra scope'); }) },
        });
        await runWorker(t.deps);
        await runWorker(t.deps);
        expect(t.emails).toEqual(['RavenPOS Shopify sync: sync_paused', 'RavenPOS Shopify sync: sync_paused']);
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['scope_check_failed', 'scope_check_failed']);
    });

    it('no pause email when the pause RPC throws', async () => {
        const t = setup({
            rpc: (fn) => {
                if (fn === 'set_shopify_sync_paused') throw new Error('pause failed');
            },
            shopify: { assertScopes: vi.fn(async () => { throw new ShopifyScopeError('extra scope'); }) },
        });
        await runWorker(t.deps);
        expect(t.emails).toEqual([]);
    });

    it('the per-run alerter marks a kind emailed only when an email was attempted, and keeps dedupeInsert', async () => {
        const deduped = setup({ rpc: (fn) => (fn === 'shopify_recent_alert_exists' ? true : undefined) });
        const a1 = makeAlerter(deduped.deps);
        await a1('reconcile_failed', {}, { dedupeInsert: true });
        await a1('reconcile_failed', {}, { dedupeInsert: true });
        expect(deduped.inserts).toEqual([]);
        expect(deduped.emails).toEqual([]);

        const fresh = setup({});
        const a2 = makeAlerter(fresh.deps);
        await a2('reconcile_failed', {}, { dedupeInsert: true });
        await a2('reconcile_failed', {}, { dedupeInsert: true });
        expect(fresh.inserts.map((i) => i.row.emailed)).toEqual([true, false]);
        expect(fresh.emails).toHaveLength(1);
    });

    it('skips a row claimed more than 90 seconds ago without sending it', async () => {
        const t = setup({
            batches: [[row('stale', { claimed_at: new Date(NOW - 91_000).toISOString() }), row('fresh')]],
        });
        const res = await runWorker(t.deps);
        expect(t.shopify.adjustAvailable).toHaveBeenCalledTimes(1);
        expect(t.shopify.adjustAvailable).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'fresh' }));
        expect(res.sent).toBe(1);
        expect(res.released).toBe(1);
        expect(t.callsTo('release_shopify_outbox')[0].args).toEqual({ p_id: 'stale', p_claimed_at: new Date(NOW - 91_000).toISOString() });
        expect(t.callsTo('fail_shopify_outbox')).toEqual([]);
    });

    it('releases rows when the local clock is far ahead of claimed_at (skewed edge clock), sending none', async () => {
        const old = new Date(NOW - 10 * 60_000).toISOString();
        const t = setup({ batches: [[row('a', { claimed_at: old }), row('b', { claimed_at: old })]] });
        const res = await runWorker(t.deps);
        expect(t.shopify.adjustAvailable).not.toHaveBeenCalled();
        expect(res).toMatchObject({ sent: 0, released: 2 });
        expect(t.callsTo('fail_shopify_outbox')).toEqual([]);
    });

    it('releases a row when more than 90 s of local time passed since the claim returned', async () => {
        // claimed_at is null so only the local measure applies; the first send takes 91 s.
        let t0 = NOW;
        const t = setup({
            batches: [[row('a', { claimed_at: null }), row('b', { claimed_at: null })]],
            now: () => t0,
            shopify: { adjustAvailable: vi.fn(async () => { t0 += 91_000; }) },
        });
        const res = await runWorker(t.deps);
        expect(res).toMatchObject({ sent: 1, released: 1 });
        expect(t.shopify.adjustAvailable).toHaveBeenCalledTimes(1);
    });

    it('a null claimed_at is sent using only the local stale measure', async () => {
        const t = setup({ batches: [[row('a', { claimed_at: null })]] });
        const res = await runWorker(t.deps);
        expect(res.sent).toBe(1);
        expect(res.released).toBe(0);
    });

    it('treats a null claim result as empty', async () => {
        const t = setup({ rpc: (fn) => (fn === 'claim_shopify_outbox' ? null : undefined) });
        const res = await runWorker(t.deps);
        expect(res).toMatchObject({ sent: 0, released: 0, errors: 0, skipped: null });
    });

    it('when the budget runs out mid-batch, releases the rest, sends none of them, and never fails them', async () => {
        let t0 = NOW;
        const t = setup({
            batches: [[row('a'), row('b'), row('c')], [row('d')]],
            now: () => t0,
            shopify: { adjustAvailable: vi.fn(async () => { t0 += 46_000; }) },
        });
        const res = await runWorker(t.deps);
        expect(res).toMatchObject({ sent: 1, released: 2 });
        expect(t.shopify.adjustAvailable).toHaveBeenCalledTimes(1);
        expect(t.callsTo('release_shopify_outbox').map((c) => c.args?.p_id)).toEqual(['b', 'c']);
        expect(t.callsTo('fail_shopify_outbox')).toEqual([]);
        expect(t.callsTo('claim_shopify_outbox')).toHaveLength(1);
    });

    it('sends a row claimed exactly 90 seconds ago', async () => {
        const t = setup({ batches: [[row('edge', { claimed_at: new Date(NOW - 90_000).toISOString() })]] });
        expect((await runWorker(t.deps)).sent).toBe(1);
    });

    it('a voided row at completion raises outbox_needs_review and the batch continues', async () => {
        const t = setup({
            batches: [[row('a'), row('b')]],
            rpc: (fn, args) => {
                if (fn === 'complete_shopify_outbox' && args?.p_id === 'a') throw new Error('Outbox row is voided: a');
                return undefined;
            },
        });
        const res = await runWorker(t.deps);
        expect(res).toMatchObject({ sent: 1, needsReview: 1 });
        expect(t.inserts).toHaveLength(1);
        expect(t.inserts[0].row.kind).toBe('outbox_needs_review');
        expect(t.inserts[0].row.detail).toMatchObject({ outboxId: 'a', delta: -1 });
        expect(JSON.stringify(t.inserts[0].row.detail)).toMatch(/cancelled/);
    });

    it('detects a voided row by SQLSTATE SHV01 even when the message differs', async () => {
        const t = setup({
            batches: [[row('a'), row('b')]],
            rpc: (fn, args) => {
                if (fn === 'complete_shopify_outbox' && args?.p_id === 'a') throw new SyncDbError('something else entirely', 'SHV01');
                return undefined;
            },
        });
        const res = await runWorker(t.deps);
        expect(res).toMatchObject({ sent: 1, needsReview: 1, errors: 0 });
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['outbox_needs_review']);
    });

    it('counts non-voided complete and fail RPC failures and raises one summary alert', async () => {
        const t = setup({
            batches: [[row('a'), row('b'), row('c')]],
            shopify: {
                adjustAvailable: vi.fn(async (a: { idempotencyKey: string }) => {
                    if (a.idempotencyKey === 'c') throw new ShopifyDefinitiveError('nope');
                }),
            },
            rpc: (fn, args) => {
                if (fn === 'complete_shopify_outbox' && args?.p_id === 'a') throw new SyncDbError('connection reset', '08006');
                if (fn === 'fail_shopify_outbox') throw new Error('db down');
                return undefined;
            },
        });
        const res = await runWorker(t.deps);
        expect(res).toMatchObject({ sent: 1, errors: 2 });
        const alerts = t.inserts.filter((i) => i.row.kind === 'outbox_failed');
        expect(alerts).toHaveLength(1);
        expect(alerts[0].row.detail).toEqual({ errors: 2, firstError: 'connection reset' });
    });

    it('emails at most once per alert kind per run; later alerts are inserted without an email', async () => {
        const t = setup({
            batches: [[row('a'), row('b')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyUnknownOutcomeError('timeout'); }) },
            rpc: (fn) => (fn === 'fail_shopify_outbox' ? 'needs_review' : undefined),
        });
        await runWorker(t.deps);
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['outbox_needs_review', 'outbox_needs_review']);
        expect(t.emails).toHaveLength(1);
    });

    it('an RPC exception on one row does not abort the batch', async () => {
        const t = setup({
            batches: [[row('a'), row('b')]],
            shopify: {
                adjustAvailable: vi.fn(async (a: { idempotencyKey: string }) => {
                    if (a.idempotencyKey === 'a') throw new ShopifyDefinitiveError('nope');
                }),
            },
            rpc: (fn, args) => {
                if (fn === 'fail_shopify_outbox' && args?.p_id === 'a') throw new Error('db down');
                return undefined;
            },
        });
        const res = await runWorker(t.deps);
        expect(res.sent).toBe(1);
    });

    it('a claim failure on the second iteration still reports the first batch', async () => {
        let claims = 0;
        const t = setup({
            batches: [[row('a')]],
            rpc: (fn) => {
                if (fn === 'claim_shopify_outbox' && ++claims === 2) throw new Error('claim exploded');
                return undefined;
            },
        });
        const res = await runWorker(t.deps);
        expect(res.sent).toBe(1);
        expect(claims).toBe(2);
    });

    it('a claim failure on the first iteration is rethrown', async () => {
        const t = setup({
            rpc: (fn) => {
                if (fn === 'claim_shopify_outbox') throw new Error('claim exploded');
                return undefined;
            },
        });
        await expect(runWorker(t.deps)).rejects.toThrow('claim exploded');
    });

    it('keeps claiming until a claim returns nothing', async () => {
        const t = setup({ batches: [[row('a')], [row('b')]] });
        const res = await runWorker(t.deps);
        expect(res.sent).toBe(2);
        expect(t.callsTo('claim_shopify_outbox')).toHaveLength(3);
        expect(t.callsTo('claim_shopify_outbox')[0].args).toEqual({ p_limit: 5 });
    });

    it('stops after a batch in which every row failed retryably', async () => {
        const t = setup({
            batches: [[row('a'), row('b')], [row('c')]],
            shopify: { adjustAvailable: vi.fn(async () => { throw new ShopifyRetryableError('throttled'); }) },
        });
        const res = await runWorker(t.deps);
        expect(res.retried).toBe(2);
        expect(t.callsTo('claim_shopify_outbox')).toHaveLength(1);
    });

    it('does not stop when only some rows failed retryably', async () => {
        const t = setup({
            batches: [[row('a'), row('b')], [row('c')]],
            shopify: {
                adjustAvailable: vi.fn(async (a: { idempotencyKey: string }) => {
                    if (a.idempotencyKey === 'a') throw new ShopifyRetryableError('throttled');
                }),
            },
        });
        const res = await runWorker(t.deps);
        expect(res.sent).toBe(2);
    });

    it('stops when the 45 second budget is used up', async () => {
        let t0 = NOW;
        const t = setup({
            batches: [[row('a')], [row('b')]],
            now: () => t0,
            shopify: { adjustAvailable: vi.fn(async () => { t0 += 46_000; }) },
        });
        const res = await runWorker(t.deps);
        expect(res.sent).toBe(1);
        expect(t.callsTo('claim_shopify_outbox')).toHaveLength(1);
    });
});

describe('raiseAlert', () => {
    const mk = (over: { rpc?: () => Promise<unknown>; sendEmail?: () => Promise<void> } = {}) => {
        const inserts: unknown[] = [];
        const sendEmail = vi.fn(over.sendEmail ?? (async () => {}));
        const db = {
            rpc: vi.fn(over.rpc ?? (async () => false)),
            insert: vi.fn(async (_t: string, r: Record<string, unknown>) => { inserts.push(r); }),
            getConfig: vi.fn(),
        };
        return { deps: { db: db as never, sendEmail }, inserts, sendEmail, db };
    };

    it('resolves and still inserts when sendEmail rejects', async () => {
        const m = mk({ sendEmail: async () => { throw new Error('resend down'); } });
        await expect(raiseAlert(m.deps, 'outbox_failed', { a: 1 })).resolves.toEqual({ inserted: true, emailAttempted: true });
        expect(m.inserts).toEqual([{ kind: 'outbox_failed', detail: { a: 1 }, emailed: true }]);
    });

    it('emails the kind plus pretty-printed detail', async () => {
        const m = mk();
        await raiseAlert(m.deps, 'outbox_failed', { a: 1 });
        const [subject, text] = m.sendEmail.mock.calls[0] as unknown as [string, string];
        expect(subject).toContain('outbox_failed');
        expect(text).toBe(`outbox_failed\n\n${JSON.stringify({ a: 1 }, null, 2)}`);
    });

    it('inserts but does not email when a recent unacknowledged alert of the kind exists', async () => {
        const m = mk({ rpc: async () => true });
        await raiseAlert(m.deps, 'outbox_failed', {});
        expect(m.db.rpc).toHaveBeenCalledWith('shopify_recent_alert_exists', { p_kind: 'outbox_failed' });
        expect(m.inserts).toHaveLength(1);
        expect(m.sendEmail).not.toHaveBeenCalled();
    });

    it('inserts before it emails', async () => {
        const order: string[] = [];
        const m = mk({ sendEmail: async () => { order.push('email'); } });
        m.db.insert.mockImplementation(async () => { order.push('insert'); });
        await raiseAlert(m.deps, 'outbox_failed', {});
        expect(order).toEqual(['insert', 'email']);
    });

    it('still emails when the insert throws, then rethrows the insert error', async () => {
        const m = mk();
        m.db.insert.mockImplementation(async () => { throw new Error('insert failed'); });
        await expect(raiseAlert(m.deps, 'outbox_failed', {})).rejects.toThrow('insert failed');
        expect(m.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('skipEmail inserts without checking dedupe or emailing', async () => {
        const m = mk();
        await raiseAlert(m.deps, 'outbox_failed', { a: 1 }, { skipEmail: true });
        expect(m.inserts).toHaveLength(1);
        expect(m.sendEmail).not.toHaveBeenCalled();
    });

    it('fails open when the dedupe check throws', async () => {
        const m = mk({ rpc: async () => { throw new Error('rpc down'); } });
        await raiseAlert(m.deps, 'outbox_failed', {});
        expect(m.inserts).toHaveLength(1);
        expect(m.sendEmail).toHaveBeenCalledTimes(1);
    });
});
