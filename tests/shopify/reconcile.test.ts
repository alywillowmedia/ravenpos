import { describe, expect, it, vi } from 'vitest';
import {
    BREAKER_LIMIT,
    PreviewOutOfDateError,
    ensureInventoryWebhook,
    bundlesFromVariants,
    hashCorrections,
    previewHashFromBody,
    resolveReconcileMode,
    runReconcile,
    type ReconcileDeps,
    type ReconcileMode,
} from '../../supabase/functions/_shared/shopifySync/reconcile.ts';
import type { ShopifyClient } from '../../supabase/functions/_shared/shopifySync/client.ts';
import {
    ShopifyRetryableError,
    ShopifyScopeError,
    type ShopifyVariantRow,
} from '../../supabase/functions/_shared/shopifySync/types.ts';

const CALLBACK = 'https://proj.supabase.co/functions/v1/shopify-webhook';
const baseConfig = { storeName: 's', locationId: 'loc-1', consignorId: 'cons-1', syncPaused: false, webhookSubscriptionId: null };

type Cand = {
    item_id: string;
    sku: string;
    name: string;
    shopify_inventory_item_id: string;
    ravenpos_quantity: number;
    shopify_available: number | null;
    undelivered: number;
    expected: number | null;
    busy: boolean;
    missing_in_shopify: boolean;
};

const cand = (n: number, over: Partial<Cand> = {}): Cand => ({
    item_id: `item-${n}`,
    sku: `SKU-${n}`,
    name: `Item ${n}`,
    shopify_inventory_item_id: `inv-${n}`,
    ravenpos_quantity: 1,
    shopify_available: 5,
    undelivered: 0,
    expected: 5,
    busy: false,
    missing_in_shopify: false,
    ...over,
});
const many = (count: number) => Array.from({ length: count }, (_, i) => cand(i + 1));
const variant = (n: number, over: Partial<ShopifyVariantRow> = {}): ShopifyVariantRow => ({
    productId: 'p',
    variantId: `v-${n}`,
    inventoryItemId: `inv-${n}`,
    barcode: null,
    sku: `SKU-${n}`,
    title: 't',
    tracked: true,
    available: 5,
    levelUpdatedAt: '2026-12-10T11:00:00Z',
    pack: null,
    multiComponent: false, isBundle: false,
    ...over,
});

type Call = { fn: string; args: Record<string, unknown> | undefined };

function setup(opts: {
    cands?: Cand[];
    variants?: ShopifyVariantRow[];
    cfg?: typeof baseConfig | null;
    shopify?: Partial<ShopifyClient>;
    rpc?: (fn: string, args?: Record<string, unknown>) => unknown;
    enabledItem?: boolean;
    linked?: number;
    updateThrows?: boolean;
}) {
    const events: string[] = [];
    const calls: Call[] = [];
    const inserts: { table: string; row: Record<string, unknown> }[] = [];
    const updates: { table: string; match: unknown; values: unknown }[] = [];
    const db = {
        rpc: vi.fn(async (fn: string, args?: Record<string, unknown>) => {
            calls.push({ fn, args });
            events.push(`rpc:${fn}`);
            if (opts.rpc) {
                const r = opts.rpc(fn, args);
                if (r !== undefined) return r;
            }
            if (fn === 'shopify_reconcile_candidates') return opts.cands ?? [];
            if (fn === 'apply_shopify_inventory_level') return { outcome: 'applied' };
            if (fn === 'shopify_linked_item_count') return opts.linked ?? (opts.cands ?? []).length;
            if (fn === 'shopify_recent_alert_exists') return false;
            return null;
        }),
        insert: vi.fn(async (table: string, row: Record<string, unknown>) => {
            inserts.push({ table, row });
        }),
        update: vi.fn(async (table: string, match: unknown, values: unknown) => {
            if (opts.updateThrows) throw new Error('update failed');
            updates.push({ table, match, values });
        }),
        selectOne: vi.fn(async () => (opts.enabledItem === false ? null : { id: 'x' })),
        getConfig: vi.fn(async () => (opts.cfg === undefined ? baseConfig : opts.cfg)),
    };
    const shopify = {
        assertScopes: vi.fn(async () => {
            events.push('shopify:assertScopes');
        }),
        listLocations: vi.fn(),
        listVariants: vi.fn(async () => {
            events.push('shopify:listVariants');
            return opts.variants ?? (opts.cands ?? []).map((_, i) => variant(i + 1));
        }),
        getInventoryLevel: vi.fn(),
        adjustAvailable: vi.fn(),
        listWebhookSubscriptions: vi.fn(async () => {
            events.push('shopify:listWebhooks');
            return [{ id: 'w1', topic: 'INVENTORY_LEVELS_UPDATE', callbackUrl: CALLBACK }];
        }),
        createInventoryWebhook: vi.fn(async () => 'w-new'),
        ...opts.shopify,
    } as unknown as ShopifyClient;
    const emails: string[] = [];
    const deps: ReconcileDeps = {
        db: db as unknown as ReconcileDeps['db'],
        shopify,
        alerts: {
            db: db as unknown as ReconcileDeps['db'],
            sendEmail: vi.fn(async (s: string) => {
                emails.push(s);
            }),
        },
        now: () => 0,
        webhookCallbackUrl: CALLBACK,
    };
    const callsTo = (fn: string) => calls.filter((c) => c.fn === fn);
    const alertKinds = () => inserts.filter((i) => i.table === 'shopify_sync_alerts').map((i) => i.row.kind);
    const shopifyCalls = () => events.filter((e) => e.startsWith('shopify:'));
    // The fingerprint a preview of this exact situation would return (what the admin page sends back on confirm).
    const matchingHash = () => {
        const vs = opts.variants ?? (opts.cands ?? []).map((_, i) => variant(i + 1));
        return hashCorrections(
            (opts.cands ?? []).map((c) => ({
                itemId: c.item_id,
                ravenposQuantity: c.ravenpos_quantity,
                shopifyAvailable: c.shopify_available,
                expected: c.expected,
                missingInShopify: c.missing_in_shopify,
                levelUpdatedAt: vs.find((v) => v.inventoryItemId === c.shopify_inventory_item_id)?.levelUpdatedAt ?? null,
            })),
        );
    };
    return { deps, shopify, calls, callsTo, inserts, updates, events, alertKinds, shopifyCalls, emails, db, matchingHash };
}

const run = async (t: ReturnType<typeof setup>, mode: ReconcileMode) =>
    mode === 'confirmed' ? runReconcile(t.deps, mode, { previewHash: await t.matchingHash() }) : runReconcile(t.deps, mode);

describe('runReconcile corrections', () => {
    it('applies three quiet mismatches with source reconcile', async () => {
        const t = setup({ cands: many(3) });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ applied: 3, skipped: 0, errors: 0, breakerTripped: false });
        expect(t.callsTo('apply_shopify_inventory_level').map((c) => c.args)).toEqual([1, 2, 3].map((n) => ({
            p_inventory_item_id: `inv-${n}`,
            p_available: 5,
            p_shopify_updated_at: '2026-12-10T11:00:00Z',
            p_source: 'reconcile',
        })));
    });

    it('sends every variant with a count as a level to the candidates RPC, tracked in Shopify or not', async () => {
        const t = setup({ cands: [], variants: [variant(1), variant(2, { available: null }), variant(3, { tracked: false, available: -4 })] });
        await run(t, 'scheduled');
        expect(t.callsTo('shopify_reconcile_candidates')[0].args).toEqual({
            p_levels: [
                { inventory_item_id: 'inv-1', available: 5 },
                { inventory_item_id: 'inv-3', available: -4 },
            ],
        });
    });

    describe('tracked flags', () => {
        const variants = [variant(1), variant(2, { tracked: false }), variant(3, { tracked: false, available: null })];
        const flags = [
            { inventory_item_id: 'inv-1', tracked: true },
            { inventory_item_id: 'inv-2', tracked: false },
            { inventory_item_id: 'inv-3', tracked: false },
        ];

        it('a scheduled run records whether Shopify tracks each variant, after the read is judged sound and before any count is applied', async () => {
            const t = setup({ cands: [cand(1)], variants });
            await run(t, 'scheduled');
            expect(t.callsTo('shopify_set_tracked_flags').map((c) => c.args)).toEqual([{ p_flags: flags }]);
            const order = t.events.filter((e) => ['shopify:listVariants', 'rpc:shopify_set_tracked_flags', 'rpc:shopify_reconcile_candidates', 'rpc:apply_shopify_inventory_level'].includes(e));
            expect(order).toEqual(['shopify:listVariants', 'rpc:shopify_reconcile_candidates', 'rpc:shopify_set_tracked_flags', 'rpc:apply_shopify_inventory_level']);
        });

        it('a confirmed run records them too', async () => {
            const t = setup({ cands: [cand(1)], variants });
            await runReconcile(t.deps, 'confirmed', { previewHash: await t.matchingHash() });
            expect(t.callsTo('shopify_set_tracked_flags').map((c) => c.args)).toEqual([{ p_flags: flags }]);
        });

        it('a preview records nothing', async () => {
            const t = setup({ cands: [cand(1)], variants });
            await run(t, 'preview');
            expect(t.callsTo('shopify_set_tracked_flags')).toEqual([]);
        });

        it('a confirmation that no longer matches its preview records nothing', async () => {
            const t = setup({ cands: [cand(1)], variants, cfg: { ...baseConfig, syncPaused: true } });
            await expect(runReconcile(t.deps, 'confirmed', { previewHash: await hashCorrections([]) })).rejects.toBeInstanceOf(PreviewOutOfDateError);
            expect(t.callsTo('shopify_set_tracked_flags')).toEqual([]);
        });

        it('a read where every linked item is missing (wrong location) records nothing', async () => {
            const gone = (n: number) => cand(n, { missing_in_shopify: true, shopify_available: null, expected: null });
            const t = setup({ cands: [gone(1), gone(2)], variants, linked: 2 });
            const res = await run(t, 'scheduled');
            expect(res.stopped).toBe('all_missing');
            expect(t.callsTo('shopify_set_tracked_flags')).toEqual([]);
        });

        it('an empty Shopify read records nothing', async () => {
            const t = setup({ cands: [], variants: [] });
            await run(t, 'scheduled');
            expect(t.callsTo('shopify_set_tracked_flags')).toEqual([]);
        });

        it('a failure to record them is alerted and counted, and the corrections still run', async () => {
            const t = setup({
                cands: [cand(1)],
                variants,
                rpc: (fn) => {
                    if (fn === 'shopify_set_tracked_flags') throw new Error('flags failed');
                    return undefined;
                },
            });
            const res = await run(t, 'scheduled');
            expect(res.applied).toBe(1);
            expect(res.errors).toBe(1);
            const alert = t.inserts.find((i) => i.table === 'shopify_sync_alerts' && i.row.kind === 'reconcile_failed');
            expect(alert?.row.detail).toMatchObject({ source: 'tracked_flags', error: 'flags failed' });
        });
    });

    it('skips a busy row in scheduled mode', async () => {
        const t = setup({ cands: [cand(1, { busy: true }), cand(2)] });
        const res = await run(t, 'scheduled');
        expect(res.applied).toBe(1);
        expect(t.callsTo('apply_shopify_inventory_level')).toHaveLength(1);
    });

    it('only an applied outcome counts as applied; the rest are skipped', async () => {
        const t = setup({
            cands: many(4),
            rpc: (fn, args) => {
                if (fn !== 'apply_shopify_inventory_level') return undefined;
                const outcomes: Record<string, string> = { 'inv-1': 'applied', 'inv-2': 'deferred', 'inv-3': 'stale', 'inv-4': 'unknown_item' };
                return { outcome: outcomes[args!.p_inventory_item_id as string] };
            },
        });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ applied: 1, skipped: 3, errors: 0 });
    });

    it('one apply throwing does not stop the rest; one summary alert', async () => {
        const t = setup({
            cands: many(3),
            rpc: (fn, args) => {
                if (fn === 'apply_shopify_inventory_level' && args!.p_inventory_item_id === 'inv-2') throw new Error('db down');
            },
        });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ applied: 2, errors: 1 });
        expect(t.callsTo('apply_shopify_inventory_level')).toHaveLength(3);
        expect(t.alertKinds()).toEqual(['reconcile_failed']);
    });
});

describe('circuit breaker', () => {
    it('exactly BREAKER_LIMIT mismatches apply normally', async () => {
        expect(BREAKER_LIMIT).toBe(25);
        const t = setup({ cands: many(25) });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ applied: 25, breakerTripped: false });
        expect(t.callsTo('set_shopify_sync_paused')).toEqual([]);
    });

    it('26 in scheduled applies none and pauses with the count in the reason, no extra alert', async () => {
        const t = setup({ cands: many(26) });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ applied: 0, breakerTripped: true });
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
        expect(t.callsTo('set_shopify_sync_paused')).toHaveLength(1);
        expect(t.callsTo('set_shopify_sync_paused')[0].args).toEqual({ p_paused: true, p_reason: 'Reconcile found 26 mismatched items' });
        // set_shopify_sync_paused raises sync_paused itself in SQL: the code adds none.
        expect(t.alertKinds()).not.toContain('sync_paused');
    });

    it('busy and missing rows do not count towards the breaker', async () => {
        const t = setup({ cands: [...many(25), cand(26, { busy: true }), cand(27, { missing_in_shopify: true, shopify_available: null, expected: null })] });
        const res = await run(t, 'scheduled');
        expect(res.breakerTripped).toBe(false);
        expect(res.applied).toBe(25);
    });

    it('26 in confirmed applies all 26 (busy included) and unpauses', async () => {
        const t = setup({ cands: [...many(25), cand(26, { busy: true })], cfg: { ...baseConfig, syncPaused: true } });
        const res = await run(t, 'confirmed');
        expect(res).toMatchObject({ applied: 26, breakerTripped: false });
        expect(t.callsTo('set_shopify_sync_paused').map((c) => c.args)).toEqual([{ p_paused: false, p_reason: null }]);
    });

    it('confirmed with one apply throwing stays paused and reports errors', async () => {
        const t = setup({
            cands: many(3),
            cfg: { ...baseConfig, syncPaused: true },
            rpc: (fn, args) => {
                if (fn === 'apply_shopify_inventory_level' && args!.p_inventory_item_id === 'inv-2') throw new Error('boom');
            },
        });
        const res = await run(t, 'confirmed');
        expect(res).toMatchObject({ applied: 2, errors: 1 });
        expect(t.callsTo('set_shopify_sync_paused')).toEqual([]);
    });

    it('preview applies nothing, returns all rows, and calls no apply or pause (housekeeping does run, see below)', async () => {
        const t = setup({ cands: many(26), cfg: { ...baseConfig, syncPaused: true } });
        const res = await run(t, 'preview');
        expect(res.corrections).toHaveLength(26);
        expect(res).toMatchObject({ applied: 0, breakerTripped: false });
        for (const fn of ['apply_shopify_inventory_level', 'set_shopify_sync_paused']) {
            expect(t.callsTo(fn)).toEqual([]);
        }
        expect(t.shopify.assertScopes).not.toHaveBeenCalled();
        expect(t.shopify.listWebhookSubscriptions).not.toHaveBeenCalled();
    });
});

describe('ordering and early exits', () => {
    it('scheduled while paused makes no Shopify call', async () => {
        const t = setup({ cands: many(3), cfg: { ...baseConfig, syncPaused: true } });
        const res = await run(t, 'scheduled');
        expect(res.stopped).toBe('paused');
        expect(t.shopifyCalls()).toEqual([]);
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
    });

    it('scheduled checks scopes, then housekeeping, then reads Shopify, then candidates', async () => {
        const t = setup({ cands: many(1) });
        await run(t, 'scheduled');
        const order = t.events.filter((e) => ['shopify:assertScopes', 'rpc:shopify_outbox_housekeeping', 'shopify:listVariants', 'rpc:shopify_reconcile_candidates'].includes(e));
        expect(order).toEqual(['shopify:assertScopes', 'rpc:shopify_outbox_housekeeping', 'shopify:listVariants', 'rpc:shopify_reconcile_candidates']);
    });

    it('scope failure pauses, alerts and applies nothing', async () => {
        const t = setup({ cands: many(3), shopify: { assertScopes: vi.fn(async () => { throw new ShopifyScopeError('extra'); }) } });
        const res = await run(t, 'scheduled');
        expect(res.stopped).toBe('scope');
        expect(t.callsTo('set_shopify_sync_paused')[0].args).toEqual({ p_paused: true, p_reason: 'Unexpected Shopify permissions' });
        expect(t.alertKinds()).toEqual(['scope_check_failed']);
        expect(t.shopify.listVariants).not.toHaveBeenCalled();
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
    });
});

describe('failed reads', () => {
    it('listVariants throwing applies nothing, raises no alert, leaves pause alone and rethrows', async () => {
        const t = setup({
            cands: many(3),
            shopify: { listVariants: vi.fn(async () => { throw new ShopifyRetryableError('throttled'); }) },
        });
        await expect(run(t, 'scheduled')).rejects.toBeInstanceOf(ShopifyRetryableError);
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
        expect(t.callsTo('set_shopify_sync_paused')).toEqual([]);
        expect(t.alertKinds()).toEqual([]);
        expect(t.shopify.listWebhookSubscriptions).not.toHaveBeenCalled();
    });

    it('listVariants throwing in confirmed mode also leaves the sync paused', async () => {
        const t = setup({
            cands: many(3),
            cfg: { ...baseConfig, syncPaused: true },
            shopify: { listVariants: vi.fn(async () => { throw new Error('network'); }) },
        });
        await expect(run(t, 'confirmed')).rejects.toThrow('network');
        expect(t.callsTo('set_shopify_sync_paused')).toEqual([]);
    });

    it('zero variants with linked items is a failed read: one alert, no variant_missing, nothing applied', async () => {
        const t = setup({
            variants: [],
            cands: many(3).map((c) => ({ ...c, shopify_available: null, expected: null, missing_in_shopify: true })),
        });
        await expect(run(t, 'scheduled')).rejects.toThrow();
        expect(t.alertKinds()).toEqual(['reconcile_failed']);
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
        expect(t.callsTo('set_shopify_sync_paused')).toEqual([]);
    });

    it('zero variants and no linked items is simply a quiet run', async () => {
        const t = setup({ variants: [], cands: [] });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ applied: 0, errors: 0 });
        expect(t.alertKinds()).toEqual([]);
    });
});

describe('missing variants', () => {
    it('raises one variant_missing alert, applies nothing for them, never unlinks', async () => {
        const t = setup({
            cands: [cand(1, { shopify_available: null, expected: null, missing_in_shopify: true })],
            variants: [variant(9)],
        });
        const res = await run(t, 'scheduled');
        expect(res.applied).toBe(0);
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
        expect(t.alertKinds()).toEqual(['variant_missing']);
        expect(t.inserts[0].row.detail).toEqual({ total: 1, skus: ['SKU-1'] });
        expect(t.updates.filter((u) => u.table === 'items')).toEqual([]);
    });

    it('lists at most 50 SKUs with the total', async () => {
        const t = setup({
            cands: Array.from({ length: 80 }, (_, i) => cand(i + 1, { shopify_available: null, expected: null, missing_in_shopify: true })),
            variants: [variant(999)],
            linked: 100,
        });
        await run(t, 'scheduled');
        const detail = t.inserts[0].row.detail as { total: number; skus: string[] };
        expect(detail.total).toBe(80);
        expect(detail.skus).toHaveLength(50);
        expect(JSON.stringify(detail)).not.toMatch(/Item \d/);
    });
});

describe('webhook check', () => {
    it('creates the subscription when absent, stores the id and raises webhook_recreated', async () => {
        const t = setup({ cands: [], shopify: { listWebhookSubscriptions: vi.fn(async () => []) } });
        const res = await run(t, 'scheduled');
        expect(res.webhookRecreated).toBe(true);
        expect(t.shopify.createInventoryWebhook).toHaveBeenCalledWith(CALLBACK);
        expect(t.updates).toEqual([{ table: 'shopify_config', match: { is_active: true }, values: { webhook_subscription_id: 'w-new' } }]);
        expect(t.alertKinds()).toEqual(['webhook_recreated']);
    });

    it('does nothing when a matching subscription exists', async () => {
        const t = setup({ cands: [] });
        const res = await run(t, 'scheduled');
        expect(res.webhookRecreated).toBe(false);
        expect(t.shopify.createInventoryWebhook).not.toHaveBeenCalled();
    });

    it('treats a trailing slash difference as a match', async () => {
        const t = setup({
            shopify: { listWebhookSubscriptions: vi.fn(async () => [{ id: 'w', topic: 'INVENTORY_LEVELS_UPDATE', callbackUrl: `${CALLBACK}/` }]) },
        });
        expect(await ensureInventoryWebhook(t.deps)).toEqual({ recreated: false });
        expect(t.shopify.createInventoryWebhook).not.toHaveBeenCalled();
    });

    it('a subscription for another topic or URL does not match', async () => {
        const t = setup({
            shopify: {
                listWebhookSubscriptions: vi.fn(async () => [
                    { id: 'a', topic: 'ORDERS_CREATE', callbackUrl: CALLBACK },
                    { id: 'b', topic: 'INVENTORY_LEVELS_UPDATE', callbackUrl: 'https://other.example/hook' },
                ]),
            },
        });
        expect(await ensureInventoryWebhook(t.deps)).toEqual({ recreated: true });
        expect(t.shopify.createInventoryWebhook).toHaveBeenCalledTimes(1);
    });

    it('with force it creates the subscription even when no item is sync-enabled yet (the admin enabling the first items)', async () => {
        const t = setup({ cands: [], enabledItem: false, shopify: { listWebhookSubscriptions: vi.fn(async () => []) } });
        expect(await ensureInventoryWebhook(t.deps, { force: true })).toEqual({ recreated: true });
        expect(t.shopify.createInventoryWebhook).toHaveBeenCalledTimes(1);
    });

    it('is skipped entirely when no item is sync-enabled', async () => {
        const t = setup({ cands: [], enabledItem: false });
        await run(t, 'scheduled');
        expect(t.shopify.listWebhookSubscriptions).not.toHaveBeenCalled();
        expect(t.shopify.createInventoryWebhook).not.toHaveBeenCalled();
    });

    it('a list failure is counted and alerted but corrections still apply', async () => {
        const t = setup({
            cands: many(2),
            shopify: { listWebhookSubscriptions: vi.fn(async () => { throw new Error('webhooks down'); }) },
        });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ applied: 2, errors: 1, webhookRecreated: false });
        expect(t.alertKinds()).toEqual(['reconcile_failed']);
    });

    it('a create failure is counted and creates at most one', async () => {
        const t = setup({
            shopify: {
                listWebhookSubscriptions: vi.fn(async () => []),
                createInventoryWebhook: vi.fn(async () => { throw new Error('no'); }),
            },
        });
        const res = await run(t, 'scheduled');
        expect(res.errors).toBe(1);
        expect(t.shopify.createInventoryWebhook).toHaveBeenCalledTimes(1);
    });
});

describe('breaker notification', () => {
    it('a tripped breaker emails once and inserts no row from code', async () => {
        const t = setup({ cands: many(26) });
        await run(t, 'scheduled');
        expect(t.emails).toEqual(['RavenPOS Shopify sync: sync_paused']);
        expect(t.inserts).toEqual([]);
    });

    it('no email when the pause RPC throws', async () => {
        const t = setup({
            cands: many(26),
            rpc: (fn) => {
                if (fn === 'set_shopify_sync_paused') throw new Error('pause failed');
            },
        });
        await expect(run(t, 'scheduled')).rejects.toThrow('pause failed');
        expect(t.emails).toEqual([]);
    });

    it('scope failure ends in one code-written alert row and one email', async () => {
        const t = setup({ cands: many(3), shopify: { assertScopes: vi.fn(async () => { throw new ShopifyScopeError('extra'); }) } });
        await run(t, 'scheduled');
        expect(t.inserts).toHaveLength(1);
        expect(t.inserts[0].row).toMatchObject({ kind: 'scope_check_failed', emailed: false });
        expect(t.emails).toEqual(['RavenPOS Shopify sync: sync_paused']);
    });
});

describe('webhook_recreated is a discrete event', () => {
    it('two re-creations within the hour record two rows but email once', async () => {
        const t: ReturnType<typeof setup> = setup({
            shopify: { listWebhookSubscriptions: vi.fn(async () => []) },
            rpc: (fn) => (fn === 'shopify_recent_alert_exists' ? t.inserts.some((i) => i.row.emailed === true) : undefined),
        });
        await ensureInventoryWebhook(t.deps);
        await ensureInventoryWebhook(t.deps);
        expect(t.inserts.map((i) => i.row.kind)).toEqual(['webhook_recreated', 'webhook_recreated']);
        expect(t.emails).toHaveLength(1);
    });
});

describe('preview is read-only', () => {
    it('raises no alert and inserts nothing even with missing rows', async () => {
        const t = setup({
            cands: [cand(1, { shopify_available: null, expected: null, missing_in_shopify: true }), cand(2)],
            variants: [variant(2)],
            linked: 10,
        });
        const res = await run(t, 'preview');
        expect(res.corrections).toHaveLength(2);
        expect(t.inserts).toEqual([]);
        expect(t.emails).toEqual([]);
    });
});

describe('rows without a Shopify level timestamp', () => {
    it('are never applied and count as skipped', async () => {
        const t = setup({ cands: many(3), variants: [variant(1), variant(2, { levelUpdatedAt: null }), variant(3)] });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ applied: 2, skipped: 1 });
        expect(t.callsTo('apply_shopify_inventory_level').map((c) => c.args!.p_inventory_item_id)).toEqual(['inv-1', 'inv-3']);
    });
});

describe('every linked item missing', () => {
    const gone = (n: number) => cand(n, { shopify_available: null, expected: null, missing_in_shopify: true });

    it('is a failed read: reconcile_failed, nothing applied, no variant_missing, no throw', async () => {
        const t = setup({ cands: [gone(1), gone(2), gone(3)], variants: [variant(99)], linked: 3 });
        const res = await run(t, 'scheduled');
        expect(res.applied).toBe(0);
        expect(t.alertKinds()).toEqual(['reconcile_failed']);
        expect(t.inserts[0].row.detail).toMatchObject({ source: 'reconcile', reason: 'all_linked_items_missing', linked: 3 });
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
        expect(t.callsTo('set_shopify_sync_paused')).toEqual([]);
    });

    it('confirmed does not unpause in that case', async () => {
        const t = setup({ cands: [gone(1), gone(2)], variants: [variant(99)], linked: 2, cfg: { ...baseConfig, syncPaused: true } });
        await run(t, 'confirmed');
        expect(t.callsTo('set_shopify_sync_paused')).toEqual([]);
    });

    it('1 of 5 missing still raises variant_missing and applies the other corrections', async () => {
        const t = setup({ cands: [gone(1), cand(2), cand(3)], variants: [variant(2), variant(3)], linked: 5 });
        const res = await run(t, 'scheduled');
        expect(res.applied).toBe(2);
        expect(t.alertKinds()).toEqual(['variant_missing']);
    });

    it('2 of 5 missing is a report, not a failed read', async () => {
        const t = setup({ cands: [gone(1), gone(2)], variants: [variant(99)], linked: 5 });
        await run(t, 'scheduled');
        expect(t.alertKinds()).toEqual(['variant_missing']);
    });
});

describe('confirmed ordering and scope', () => {
    it('checks scopes, then housekeeping, then reads Shopify', async () => {
        const t = setup({ cands: many(1), cfg: { ...baseConfig, syncPaused: true } });
        await run(t, 'confirmed');
        const order = t.events.filter((e) => ['shopify:assertScopes', 'rpc:shopify_outbox_housekeeping', 'shopify:listVariants'].includes(e));
        expect(order).toEqual(['shopify:assertScopes', 'rpc:shopify_outbox_housekeeping', 'shopify:listVariants']);
    });

    it('scope failure keeps it paused and applies nothing', async () => {
        const t = setup({
            cands: many(2),
            cfg: { ...baseConfig, syncPaused: true },
            shopify: { assertScopes: vi.fn(async () => { throw new ShopifyScopeError('extra'); }) },
        });
        const res = await run(t, 'confirmed');
        expect(res.stopped).toBe('scope');
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
        expect(t.callsTo('set_shopify_sync_paused').map((c) => c.args!.p_paused)).toEqual([true]);
    });
});

describe('stored webhook id', () => {
    it('is repaired when a matching subscription has a different id, without an alert', async () => {
        const t = setup({ cfg: { ...baseConfig, webhookSubscriptionId: 'old' } });
        expect(await ensureInventoryWebhook(t.deps)).toEqual({ recreated: false });
        expect(t.updates).toEqual([{ table: 'shopify_config', match: { is_active: true }, values: { webhook_subscription_id: 'w1' } }]);
        expect(t.inserts).toEqual([]);
    });

    it('is repaired when none is stored', async () => {
        const t = setup({});
        await ensureInventoryWebhook(t.deps);
        expect(t.updates).toHaveLength(1);
    });

    it('is left alone when it already matches', async () => {
        const t = setup({ cfg: { ...baseConfig, webhookSubscriptionId: 'w1' } });
        await ensureInventoryWebhook(t.deps);
        expect(t.updates).toEqual([]);
    });

    it('create succeeds but storing the id fails: recreated, error counted; next run repairs without creating', async () => {
        const t = setup({
            cands: [],
            updateThrows: true,
            shopify: { listWebhookSubscriptions: vi.fn(async () => []) },
        });
        const res = await run(t, 'scheduled');
        expect(res).toMatchObject({ webhookRecreated: true, errors: 1 });

        const t2 = setup({ cands: [] });
        const res2 = await run(t2, 'scheduled');
        expect(res2).toMatchObject({ webhookRecreated: false, errors: 0 });
        expect(t2.shopify.createInventoryWebhook).not.toHaveBeenCalled();
        expect(t2.updates).toHaveLength(1);
    });
});

describe('resolveReconcileMode', () => {
    it('cron always gets scheduled, whatever the body says', () => {
        for (const body of ['', 'not json', '{"mode":"confirmed"}', '{"mode":"preview"}']) {
            expect(resolveReconcileMode('cron', body)).toEqual({ mode: 'scheduled' });
        }
    });

    it('admin may pick each valid mode', () => {
        for (const mode of ['scheduled', 'preview', 'confirmed']) {
            expect(resolveReconcileMode('admin', JSON.stringify({ mode }))).toEqual({ mode });
        }
    });

    it('admin with invalid JSON, an empty body, an unknown or non-string mode gets an error', () => {
        for (const body of ['{oops', '', '{}', '{"mode":"nuke"}', '{"mode":1}', 'null', '[]']) {
            expect(resolveReconcileMode('admin', body)).toHaveProperty('error');
        }
    });
});

describe('hashCorrections', () => {
    const row = (n: number, over: Record<string, unknown> = {}) => ({
        itemId: `item-${n}`, ravenposQuantity: 1, shopifyAvailable: 5, expected: 5, missingInShopify: false, levelUpdatedAt: '2026-12-10T11:00:00Z', ...over,
    });

    it('is the same for the same corrections in a different order', async () => {
        expect(await hashCorrections([row(1), row(2), row(3)])).toBe(await hashCorrections([row(3), row(1), row(2)]));
    });

    it('changes when one value differs (RavenPOS count, target, or which rows are skipped)', async () => {
        const base = await hashCorrections([row(1), row(2)]);
        expect(await hashCorrections([row(1), row(2, { ravenposQuantity: 2 })])).not.toBe(base);
        expect(await hashCorrections([row(1), row(2, { shopifyAvailable: 6, expected: 6 })])).not.toBe(base);
        expect(await hashCorrections([row(1), row(2, { expected: 7 })])).not.toBe(base);
        expect(await hashCorrections([row(1), row(2, { missingInShopify: true })])).not.toBe(base);
        expect(await hashCorrections([row(1), row(2, { levelUpdatedAt: null })])).not.toBe(base);
        expect(await hashCorrections([row(1), row(3)])).not.toBe(base);
        expect(await hashCorrections([row(1)])).not.toBe(base);
    });

    it('does not depend on the Shopify timestamp itself', async () => {
        expect(await hashCorrections([row(1, { levelUpdatedAt: '2026-12-10T12:00:00Z' })])).toBe(await hashCorrections([row(1)]));
    });

    it('has a defined hash for no corrections, different from any non-empty set', async () => {
        const empty = await hashCorrections([]);
        expect(empty).toMatch(/^[0-9a-f]{64}$/);
        expect(empty).toBe(await hashCorrections([]));
        expect(empty).not.toBe(await hashCorrections([row(1)]));
    });
});

describe('confirmed run is tied to its preview', () => {
    it('preview returns the fingerprint the confirm needs', async () => {
        const t = setup({ cands: many(3), cfg: { ...baseConfig, syncPaused: true } });
        const res = await runReconcile(t.deps, 'preview');
        expect(res.previewHash).toBe(await t.matchingHash());
        const empty = setup({ cands: [] });
        expect((await runReconcile(empty.deps, 'preview')).previewHash).toBe(await hashCorrections([]));
    });

    it('a matching fingerprint applies exactly those corrections and resumes', async () => {
        const t = setup({ cands: many(3), cfg: { ...baseConfig, syncPaused: true } });
        const hash = (await runReconcile(setup({ cands: many(3) }).deps, 'preview')).previewHash!;
        const res = await runReconcile(t.deps, 'confirmed', { previewHash: hash });
        expect(res.applied).toBe(3);
        expect(t.callsTo('set_shopify_sync_paused').map((c) => c.args)).toEqual([{ p_paused: false, p_reason: null }]);
    });

    it('a stale fingerprint applies nothing, stays paused and raises no alert', async () => {
        const t = setup({ cands: [...many(2), cand(3, { missing_in_shopify: true, shopify_available: null, expected: null })], cfg: { ...baseConfig, syncPaused: true }, linked: 3 });
        const stale = await hashCorrections([]);
        await expect(runReconcile(t.deps, 'confirmed', { previewHash: stale })).rejects.toBeInstanceOf(PreviewOutOfDateError);
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
        expect(t.callsTo('set_shopify_sync_paused')).toEqual([]);
        expect(t.alertKinds()).toEqual([]);
        expect(t.inserts).toEqual([]);
        expect(t.emails).toEqual([]);
        expect(t.callsTo('shopify_mark_reconcile_run')).toEqual([]);
        expect(t.shopify.listWebhookSubscriptions).not.toHaveBeenCalled();
    });

    it('a changed RavenPOS count since the preview makes the confirmation stale', async () => {
        const previewed = setup({ cands: many(2) });
        const hash = (await runReconcile(previewed.deps, 'preview')).previewHash!;
        const now = setup({ cands: [cand(1), cand(2, { ravenpos_quantity: 0 })], cfg: { ...baseConfig, syncPaused: true } });
        await expect(runReconcile(now.deps, 'confirmed', { previewHash: hash })).rejects.toBeInstanceOf(PreviewOutOfDateError);
        expect(now.callsTo('apply_shopify_inventory_level')).toEqual([]);
    });

    it('a missing fingerprint is refused before anything is applied', async () => {
        const t = setup({ cands: many(2), cfg: { ...baseConfig, syncPaused: true } });
        await expect(runReconcile(t.deps, 'confirmed')).rejects.toBeInstanceOf(PreviewOutOfDateError);
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
    });

    it('with nothing to correct, resuming still needs a preview', async () => {
        const t = setup({ cands: [], cfg: { ...baseConfig, syncPaused: true } });
        await expect(runReconcile(t.deps, 'confirmed')).rejects.toBeInstanceOf(PreviewOutOfDateError);
        const ok = await runReconcile(t.deps, 'confirmed', { previewHash: await hashCorrections([]) });
        expect(ok.applied).toBe(0);
        expect(t.callsTo('set_shopify_sync_paused').map((c) => c.args)).toEqual([{ p_paused: false, p_reason: null }]);
    });

    it('scheduled runs ignore any fingerprint and are unchanged', async () => {
        const t = setup({ cands: many(3) });
        const res = await runReconcile(t.deps, 'scheduled');
        expect(res.applied).toBe(3);
        expect(res.previewHash).toBeNull();
    });
});

describe('previewHashFromBody', () => {
    it('reads a valid fingerprint from an admin body and nothing else', () => {
        const hash = 'a'.repeat(64);
        expect(previewHashFromBody(JSON.stringify({ mode: 'confirmed', previewHash: hash }))).toBe(hash);
        for (const body of ['', 'nope', '{}', '{"previewHash":5}', '{"previewHash":"abc"}', `{"previewHash":"${'A'.repeat(64)}"}`]) {
            expect(previewHashFromBody(body)).toBeUndefined();
        }
    });
});

describe('the last completed check is stamped', () => {
    it('a completed scheduled run marks once, after the corrections', async () => {
        const t = setup({ cands: many(2) });
        await run(t, 'scheduled');
        expect(t.callsTo('shopify_mark_reconcile_run')).toHaveLength(1);
        expect(t.events.indexOf('rpc:shopify_mark_reconcile_run')).toBeGreaterThan(t.events.lastIndexOf('rpc:apply_shopify_inventory_level'));
    });

    it('a completed confirmed run marks once', async () => {
        const t = setup({ cands: many(2), cfg: { ...baseConfig, syncPaused: true } });
        await run(t, 'confirmed');
        expect(t.callsTo('shopify_mark_reconcile_run')).toHaveLength(1);
    });

    it('a run with nothing to correct still counts as a completed check', async () => {
        const t = setup({ cands: [] });
        await run(t, 'scheduled');
        expect(t.callsTo('shopify_mark_reconcile_run')).toHaveLength(1);
    });

    it('does not mark on a preview, on a paused scheduled run, or when Shopify could not be read', async () => {
        const preview = setup({ cands: many(2) });
        await run(preview, 'preview');
        expect(preview.callsTo('shopify_mark_reconcile_run')).toEqual([]);
        const paused = setup({ cands: many(2), cfg: { ...baseConfig, syncPaused: true } });
        await run(paused, 'scheduled');
        expect(paused.callsTo('shopify_mark_reconcile_run')).toEqual([]);
        const failing = setup({ cands: many(2), shopify: { listVariants: vi.fn(async () => { throw new Error('network'); }) } });
        await expect(run(failing, 'scheduled')).rejects.toThrow('network');
        expect(failing.callsTo('shopify_mark_reconcile_run')).toEqual([]);
    });

    it('does not mark when the run stops on the scope check or on the all-missing guard', async () => {
        const scope = setup({ cands: many(2), shopify: { assertScopes: vi.fn(async () => { throw new ShopifyScopeError('extra'); }) } });
        await run(scope, 'scheduled');
        expect(scope.callsTo('shopify_mark_reconcile_run')).toEqual([]);
        const gone = (n: number) => cand(n, { missing_in_shopify: true, shopify_available: null, expected: null });
        const missing = setup({ cands: [gone(1), gone(2)], variants: [variant(99)], linked: 2 });
        await run(missing, 'scheduled');
        expect(missing.callsTo('shopify_mark_reconcile_run')).toEqual([]);
    });

    it('a failing stamp does not fail the run', async () => {
        const t = setup({ cands: many(1), rpc: (fn) => { if (fn === 'shopify_mark_reconcile_run') throw new Error('db'); } });
        const res = await run(t, 'scheduled');
        expect(res.applied).toBe(1);
    });
});

describe('preview and confirm see the same state', () => {
    it('preview runs the housekeeping before the candidates are read', async () => {
        const t = setup({ cands: many(2), cfg: { ...baseConfig, syncPaused: true } });
        await run(t, 'preview');
        const order = t.events.filter((e) => ['rpc:shopify_outbox_housekeeping', 'shopify:listVariants', 'rpc:shopify_reconcile_candidates'].includes(e));
        expect(order).toEqual(['rpc:shopify_outbox_housekeeping', 'shopify:listVariants', 'rpc:shopify_reconcile_candidates']);
        expect(t.callsTo('shopify_mark_reconcile_run')).toEqual([]);
    });

    it('a preview followed at once by a confirm matches when an abandoned sending row exists', async () => {
        // The database requeues an abandoned `sending` row in the housekeeping, which changes the expected count of its item.
        let requeued = false;
        const t = setup({
            cands: [],
            cfg: { ...baseConfig, syncPaused: true },
            rpc: (fn) => {
                if (fn === 'shopify_outbox_housekeeping') {
                    requeued = true;
                    return null;
                }
                if (fn === 'shopify_reconcile_candidates') return [cand(1, { undelivered: requeued ? -2 : 0, expected: requeued ? 8 : 10, busy: !requeued })];
            },
            variants: [variant(1)],
        });
        const preview = await runReconcile(t.deps, 'preview');
        const confirmed = await runReconcile(t.deps, 'confirmed', { previewHash: preview.previewHash! });
        expect(confirmed.applied).toBe(1);
        expect(t.callsTo('set_shopify_sync_paused')).toHaveLength(1);
    });
});

describe('packs in reconcile', () => {
    const change = (over: Record<string, unknown> = {}) => ({
        item_id: 'item-9', sku: 'SKU-9', name: 'Case', change: 'became_pack', old_quantity: 1, new_quantity: 12,
        pack_size: 12, single_item_id: 'item-1', voided_rows: 0, reason: null, ...over,
    });
    const bundle = variant(9, { isBundle: true, pack: { componentInventoryItemId: 'inv-1', quantity: 12 } });
    const packRpc = (changes: unknown[]) => (fn: string) => (fn === 'shopify_sync_packs' ? changes : undefined);

    it('bundlesFromVariants includes every bundle row, malformed ones with nulls', () => {
        expect(bundlesFromVariants([variant(1), bundle, variant(8, { isBundle: true, multiComponent: true })])).toEqual([
            { inventory_item_id: 'inv-9', component_inventory_item_id: 'inv-1', pack_size: 12, multi_component: false },
            { inventory_item_id: 'inv-8', component_inventory_item_id: null, pack_size: null, multi_component: true },
        ]);
    });

    it('preview dry-runs packs and hides bundle parents from corrections', async () => {
        const t = setup({ cands: [cand(1), cand(9, { missing_in_shopify: true, shopify_available: null, expected: null })], variants: [variant(1), bundle], rpc: packRpc([change()]) });
        const res = await runReconcile(t.deps, 'preview');
        expect(t.callsTo('shopify_sync_packs').map((c) => c.args?.p_dry_run)).toEqual([true]);
        expect(res.packChanges).toHaveLength(1);
        expect(res.packChanges[0]).toMatchObject({ itemId: 'item-9', change: 'became_pack', packSize: 12, singleItemId: 'item-1' });
        expect(res.corrections.map((r) => r.itemId)).toEqual(['item-1']);
        expect(t.alertKinds()).not.toContain('variant_missing');
        expect(res.previewHash).toBe(await hashCorrections(res.corrections, res.packChanges));
    });

    it('scheduled run applies packs before candidates', async () => {
        const t = setup({ cands: [cand(1)], rpc: packRpc([]) });
        await runReconcile(t.deps, 'scheduled');
        expect(t.callsTo('shopify_sync_packs').map((c) => c.args?.p_dry_run)).toEqual([false]);
        const order = t.events.filter((e) => ['rpc:shopify_sync_packs', 'rpc:shopify_reconcile_candidates'].includes(e));
        expect(order).toEqual(['rpc:shopify_sync_packs', 'rpc:shopify_reconcile_candidates']);
    });

    it('scheduled run continues without packs when the pack sync fails, and alerts', async () => {
        const t = setup({
            cands: [cand(1), cand(9, { missing_in_shopify: true, shopify_available: null, expected: null })],
            variants: [variant(1), bundle],
            linked: 1,
            rpc: (fn) => { if (fn === 'shopify_sync_packs') throw new Error('boom'); },
        });
        const res = await runReconcile(t.deps, 'scheduled');
        expect(res.applied).toBe(1);
        expect(res.corrections.map((r) => r.itemId)).toEqual(['item-1']);
        expect(t.alertKinds()).not.toContain('variant_missing');
        expect(t.inserts.find((i) => i.row.kind === 'reconcile_failed')?.row.detail).toMatchObject({ source: 'packs' });
    });

    it('preview propagates a pack sync failure', async () => {
        const t = setup({ cands: [cand(1)], rpc: (fn) => { if (fn === 'shopify_sync_packs') throw new Error('boom'); } });
        await expect(runReconcile(t.deps, 'preview')).rejects.toThrow('boom');
    });

    it('confirmed run dry-runs, checks the hash, then applies packs', async () => {
        const mk = () => setup({ cands: [cand(1)], variants: [variant(1), bundle], rpc: packRpc([change()]), cfg: { ...baseConfig, syncPaused: true } });
        const hash = (await runReconcile(mk().deps, 'preview')).previewHash!;
        const t = mk();
        const res = await runReconcile(t.deps, 'confirmed', { previewHash: hash });
        expect(t.callsTo('shopify_sync_packs').map((c) => c.args?.p_dry_run)).toEqual([true, false]);
        const order = t.events.filter((e) => ['rpc:shopify_sync_packs', 'rpc:shopify_reconcile_candidates', 'rpc:apply_shopify_inventory_level'].includes(e));
        expect(order).toEqual(['rpc:shopify_sync_packs', 'rpc:shopify_reconcile_candidates', 'rpc:shopify_sync_packs', 'rpc:apply_shopify_inventory_level']);
        expect(res.packChanges).toHaveLength(1);
    });

    it('a preview with different pack changes is out of date and the real pack run never happens', async () => {
        const other = setup({ cands: [cand(1)], variants: [variant(1), bundle], rpc: packRpc([change({ change: 'size_changed' })]) });
        const hash = (await runReconcile(other.deps, 'preview')).previewHash!;
        const t = setup({ cands: [cand(1)], variants: [variant(1), bundle], rpc: packRpc([change()]), cfg: { ...baseConfig, syncPaused: true } });
        await expect(runReconcile(t.deps, 'confirmed', { previewHash: hash })).rejects.toBeInstanceOf(PreviewOutOfDateError);
        expect(t.callsTo('shopify_sync_packs').map((c) => c.args?.p_dry_run)).toEqual([true]);
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
    });

    it('unsupported packs raise pack_unsupported', async () => {
        const t = setup({ cands: [cand(1)], rpc: packRpc([change({ change: 'unsupported', reason: 'single_not_synced' })]) });
        await runReconcile(t.deps, 'scheduled');
        const alerts = t.inserts.filter((i) => i.row.kind === 'pack_unsupported');
        expect(alerts).toHaveLength(1);
        expect(alerts[0].row.detail).toEqual({ total: 1, items: [{ sku: 'SKU-9', reason: 'single_not_synced' }] });
        expect(t.callsTo('shopify_recent_alert_exists').length).toBeGreaterThan(0);
    });

    it('the wrong-location guard still fires with a pack linked and every single missing', async () => {
        const miss = (n: number) => cand(n, { missing_in_shopify: true, shopify_available: null, expected: null });
        const t = setup({ cands: [miss(1), miss(2), miss(9)], variants: [variant(5), bundle], linked: 2, rpc: packRpc([]) });
        const res = await runReconcile(t.deps, 'scheduled');
        expect(res.stopped).toBe('all_missing');
        expect(t.alertKinds()).toEqual(['reconcile_failed']);
        expect(t.callsTo('apply_shopify_inventory_level')).toEqual([]);
    });

    it('the guard does not fire when one single is present', async () => {
        const miss = (n: number) => cand(n, { missing_in_shopify: true, shopify_available: null, expected: null });
        const t = setup({ cands: [cand(1), miss(2), miss(3), miss(9)], variants: [variant(1), bundle], linked: 3, rpc: packRpc([]) });
        const res = await runReconcile(t.deps, 'scheduled');
        expect(res.stopped).toBeNull();
        expect(t.alertKinds()).toContain('variant_missing');
    });

    it('hashCorrections changes when pack changes differ', async () => {
        const row = { itemId: 'item-1', ravenposQuantity: 1, shopifyAvailable: 5, expected: 5, missingInShopify: false, levelUpdatedAt: 'x' };
        const a = await hashCorrections([row], [{ itemId: 'item-9', change: 'became_pack', packSize: 12 }]);
        const b = await hashCorrections([row], [{ itemId: 'item-9', change: 'became_pack', packSize: 6 }]);
        expect(a).not.toBe(b);
        expect(await hashCorrections([row])).toBe(await hashCorrections([row], []));
        expect(a).not.toBe(await hashCorrections([row]));
    });
});
