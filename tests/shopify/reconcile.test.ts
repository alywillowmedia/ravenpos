import { describe, expect, it, vi } from 'vitest';
import {
    BREAKER_LIMIT,
    ensureInventoryWebhook,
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
            if (fn === 'shopify_recent_alert_exists') return false;
            return null;
        }),
        insert: vi.fn(async (table: string, row: Record<string, unknown>) => {
            inserts.push({ table, row });
        }),
        update: vi.fn(async (table: string, match: unknown, values: unknown) => {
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
        deleteWebhook: vi.fn(),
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
    return { deps, shopify, calls, callsTo, inserts, updates, events, alertKinds, shopifyCalls, emails, db };
}

const run = (t: ReturnType<typeof setup>, mode: ReconcileMode) => runReconcile(t.deps, mode);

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

    it('sends the variants as levels to the candidates RPC', async () => {
        const t = setup({ cands: [], variants: [variant(1), variant(2, { available: null }), variant(3, { tracked: false })] });
        await run(t, 'scheduled');
        expect(t.callsTo('shopify_reconcile_candidates')[0].args).toEqual({ p_levels: [{ inventory_item_id: 'inv-1', available: 5 }] });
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
        expect(t.alertKinds()).toEqual(['outbox_failed']);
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

    it('preview applies nothing, returns all rows, and calls no housekeeping, apply or pause', async () => {
        const t = setup({ cands: many(26), cfg: { ...baseConfig, syncPaused: true } });
        const res = await run(t, 'preview');
        expect(res.corrections).toHaveLength(26);
        expect(res).toMatchObject({ applied: 0, breakerTripped: false });
        for (const fn of ['shopify_outbox_housekeeping', 'apply_shopify_inventory_level', 'set_shopify_sync_paused']) {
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
        expect(t.alertKinds()).toEqual(['outbox_failed']);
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
        expect(t.updates).toEqual([]);
    });

    it('lists at most 50 SKUs with the total', async () => {
        const t = setup({
            cands: Array.from({ length: 80 }, (_, i) => cand(i + 1, { shopify_available: null, expected: null, missing_in_shopify: true })),
            variants: [variant(999)],
        });
        await run(t, 'preview');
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
        expect(t.alertKinds()).toEqual(['outbox_failed']);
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
