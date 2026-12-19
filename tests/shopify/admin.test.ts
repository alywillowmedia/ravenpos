import { describe, expect, it, vi } from 'vitest';
import {
    ADMIN_ACTIONS,
    AdminActionError,
    ENABLE_BUDGET_MS,
    adminLogLine,
    validateAdminRequest,
    MAX_BODY_BYTES,
    handleAdminAction,
    parseAdminBody,
    previewHashOf,
    readBodyLimited,
    type AdminDeps,
} from '../../supabase/functions/_shared/shopifySync/admin.ts';
import { normalizeStoreName } from '../../supabase/functions/_shared/shopifySync/types.ts';
import { isAdminCaller } from '../../supabase/functions/_shared/shopifySync/auth.ts';
import type { ShopifyClient } from '../../supabase/functions/_shared/shopifySync/client.ts';
import {
    ALYWILLOW_CONSIGNOR_ID,
    ShopifyScopeError,
    SyncDbError,
    assertInLimit,
    syncDbErrorFrom,
    type SelectQuery,
    type ShopifyVariantRow,
    type SyncConfig,
} from '../../supabase/functions/_shared/shopifySync/types.ts';

const CALLBACK = 'https://proj.supabase.co/functions/v1/shopify-webhook';
const config: SyncConfig = {
    storeName: 'alywillow-test',
    locationId: '111',
    consignorId: ALYWILLOW_CONSIGNOR_ID,
    syncPaused: true,
    webhookSubscriptionId: null,
};

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BATCH = id(900);
const OTHER_VENDOR_ITEM = id(77);

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

const item = (n: number, over: Row = {}): Row => ({
    id: id(n),
    consignor_id: ALYWILLOW_CONSIGNOR_ID,
    sku: `SKU${n}`,
    name: `Item ${n}`,
    quantity: 5,
    shopify_inventory_item_id: null,
    sync_enabled: false,
    ...over,
});
const variant = (n: number, over: Partial<ShopifyVariantRow> = {}): ShopifyVariantRow => ({
    productId: `p${n}`,
    variantId: `v${n}`,
    inventoryItemId: `inv${n}`,
    barcode: `SKU${n}`,
    sku: `SKU${n}`,
    title: `Variant ${n}`,
    tracked: true,
    available: 9,
    levelUpdatedAt: '2026-12-10T10:00:00Z',
    pack: null,
    multiComponent: false, isBundle: false,
    ...over,
});

function matches(row: Row, q: SelectQuery): boolean {
    for (const [k, v] of Object.entries(q.eq ?? {})) if (row[k] !== v) return false;
    for (const [k, v] of Object.entries(q.in ?? {})) if (!v.includes(row[k])) return false;
    for (const [k, v] of Object.entries(q.gte ?? {})) if (!((row[k] as string) >= v)) return false;
    for (const [k, v] of Object.entries(q.lt ?? {})) if (!((row[k] as string) < v)) return false;
    return true;
}

type Setup = {
    config?: SyncConfig | null;
    tables?: Tables;
    variants?: ShopifyVariantRow[];
    rpc?: (fn: string, args?: Record<string, unknown>) => unknown;
    shopify?: Partial<ShopifyClient>;
    webhooks?: { id: string; topic: string; callbackUrl: string }[];
    createWebhookFails?: boolean;
    sendEmail?: (subject: string, text: string) => Promise<void>;
};

function setup(o: Setup = {}) {
    const log: string[] = [];
    const rpcCalls: { fn: string; args: Record<string, unknown> | undefined }[] = [];
    const inserts: { table: string; row: Row }[] = [];
    const updates: { table: string; match: Row; values: Row }[] = [];
    const selects: { table: string; q: SelectQuery }[] = [];
    const tables: Tables = { items: [], shopify_outbox: [], shopify_sync_snapshots: [], ...o.tables };
    const cfg = o.config === undefined ? config : o.config;

    const db = {
        rpc: vi.fn(async (fn: string, args?: Record<string, unknown>) => {
            log.push(`db:rpc:${fn}`);
            rpcCalls.push({ fn, args });
            const r = o.rpc?.(fn, args);
            if (r === undefined && fn === 'snapshot_shopify_sync') return 'snap-batch';
            return r === undefined ? null : r;
        }),
        insert: vi.fn(async (table: string, row: Row) => {
            log.push(`db:insert:${table}`);
            inserts.push({ table, row });
        }),
        update: vi.fn(async (table: string, match: Row, values: Row) => {
            log.push(`db:update:${table}`);
            updates.push({ table, match, values });
        }),
        selectOne: vi.fn(async (table: string, match: Row) => {
            log.push(`db:selectOne:${table}`);
            return (tables[table] ?? []).find((r) => matches(r, { eq: match })) ?? null;
        }),
        select: vi.fn(async (table: string, q: SelectQuery) => {
            log.push(`db:select:${table}`);
            selects.push({ table, q });
            return (tables[table] ?? []).filter((r) => matches(r, q));
        }),
        getConfig: vi.fn(async () => {
            log.push('db:getConfig');
            return cfg;
        }),
    };
    const userDb = {
        rpc: vi.fn(async (fn: string) => {
            log.push(`userDb:rpc:${fn}`);
            return o.rpc?.(fn) ?? null;
        }),
    };
    const getUserDb = vi.fn(() => userDb);
    const shopify = {
        assertScopes: vi.fn(async () => {
            log.push('shopify:assertScopes');
        }),
        listLocations: vi.fn(async () => {
            log.push('shopify:listLocations');
            return [{ id: '111', name: 'Shop' }];
        }),
        listVariants: vi.fn(async () => {
            log.push('shopify:listVariants');
            return o.variants ?? [];
        }),
        getInventoryLevel: vi.fn(),
        adjustAvailable: vi.fn(),
        listWebhookSubscriptions: vi.fn(async () => {
            log.push('shopify:listWebhooks');
            return o.webhooks ?? [];
        }),
        createInventoryWebhook: vi.fn(async () => {
            log.push('shopify:createWebhook');
            if (o.createWebhookFails) throw new Error('shopify down');
            return 'w-new';
        }),
        ...o.shopify,
    } as unknown as ShopifyClient;
    const createShopify = vi.fn((storeName: string) => {
        log.push(`createShopify:${storeName}`);
        return shopify;
    });
    const emails: { subject: string; text: string }[] = [];
    const sendEmail = vi.fn(async (subject: string, text: string) => {
        log.push('email');
        emails.push({ subject, text });
        await o.sendEmail?.(subject, text);
    });
    let clock = 0;
    const clockRef = { set: (v: number) => (clock = v), advance: (v: number) => (clock += v) };
    const deps: AdminDeps = {
        db: db as unknown as AdminDeps['db'],
        getUserDb: getUserDb as unknown as AdminDeps['getUserDb'],
        createShopify,
        reconcileDeps: (c) => ({
            db: { ...(db as unknown as AdminDeps['db']), getConfig: async () => c },
            shopify,
            alerts: { db: db as unknown as AdminDeps['db'], sendEmail },
            now: () => clock,
            webhookCallbackUrl: CALLBACK,
        }),
        alerts: { db: db as unknown as AdminDeps['db'], sendEmail },
        now: () => clock,
    };
    const calls = (fn: string) => rpcCalls.filter((c) => c.fn === fn);
    const nothingTouched = () => log.length === 0;
    return { deps, db, userDb, getUserDb, shopify, createShopify, log, rpcCalls, calls, inserts, updates, selects, emails, sendEmail, clock: clockRef, nothingTouched, tables };
}

const run = (t: ReturnType<typeof setup>, action: string, params: Record<string, unknown> = {}) => handleAdminAction(t.deps, action, params);
const adminError = async (p: Promise<unknown>) => {
    try {
        await p;
    } catch (e) {
        expect(e).toBeInstanceOf(AdminActionError);
        return e as AdminActionError;
    }
    throw new Error('expected AdminActionError');
};

describe('authorisation helper', () => {
    it('accepts an admin and refuses the cron secret and no match', () => {
        expect(isAdminCaller('admin')).toBe(true);
        expect(isAdminCaller('cron')).toBe(false);
        expect(isAdminCaller(null)).toBe(false);
    });
});

describe('request body', () => {
    const stream = (text: string) => new Response(text).body;
    it('reads a body within the cap', async () => {
        expect(await readBodyLimited(stream('{"a":1}'))).toBe('{"a":1}');
        expect(await readBodyLimited(null)).toBe('');
    });
    it('refuses a body over the cap (256 KB by default)', async () => {
        expect(MAX_BODY_BYTES).toBe(256 * 1024);
        expect(await readBodyLimited(stream('x'.repeat(MAX_BODY_BYTES + 1)))).toBeNull();
        expect(await readBodyLimited(stream('x'.repeat(MAX_BODY_BYTES)))).toHaveLength(MAX_BODY_BYTES);
        expect(await readBodyLimited(stream('x'.repeat(11)), 10)).toBeNull();
    });
    it('parses action and params, and rejects anything else with a 400', () => {
        expect(parseAdminBody('{"action":"pause","reason":"r"}')).toEqual({ action: 'pause', params: { reason: 'r' } });
        for (const bad of ['', 'not json', '[]', 'null', '"x"', '{"action":5}', '{}']) {
            expect(() => parseAdminBody(bad), bad).toThrowError(AdminActionError);
        }
    });
});

describe('input validation rejects before any database or Shopify call', () => {
    const ok = {
        storeName: 'alywillow-test',
        locationId: '111',
        locationName: 'Shop',
        batchId: id(1),
        previewHash: 'a'.repeat(64),
        itemIds: [id(1)],
        ids: [id(1)],
        id: id(1),
        reason: 'because',
        resolution: 'delivered',
        from: '2026-12-01T00:00:00Z',
        to: '2026-12-10T00:00:00Z',
        voidPending: false,
    };
    const pick = (...keys: (keyof typeof ok)[]) => Object.fromEntries(keys.map((k) => [k, ok[k]])) as Record<string, unknown>;
    const withOverride = (keys: (keyof typeof ok)[], over: Record<string, unknown>) => ({ ...pick(...keys), ...over });
    const longStore = 'a'.repeat(61);
    const manyIds = Array.from({ length: 601 }, (_, i) => id(i + 1));

    const cases: [string, string | undefined, Record<string, unknown>][] = [
        ['unknown action', 'drop_tables', {}],
        ['missing action', undefined, {}],
        ...['', '-x', 'a.b', 'evil.com/x', 'a b', 'a?b', 'x#y', 'ab@cd', longStore].map(
            (s): [string, string, Record<string, unknown>] => [`locations storeName ${JSON.stringify(s.slice(0, 20))}`, 'locations', { storeName: s }],
        ),
        ['locations storeName number', 'locations', { storeName: 5 }],
        ['locations storeName missing', 'locations', {}],
        ...['abc', '12 3', '', 'gid://shopify/Product/1', '123456789012345678901', '-1'].map(
            (l): [string, string, Record<string, unknown>] => [`save_config locationId ${JSON.stringify(l)}`, 'save_config', withOverride(['storeName', 'locationName'], { locationId: l })],
        ),
        ['save_config locationName empty', 'save_config', withOverride(['storeName', 'locationId'], { locationName: '  ' })],
        ['save_config locationName long', 'save_config', withOverride(['storeName', 'locationId'], { locationName: 'x'.repeat(201) })],
        ['save_config locationName missing', 'save_config', pick('storeName', 'locationId')],
        ['save_config bad store', 'save_config', withOverride(['locationId', 'locationName'], { storeName: 'a.b' })],
        ['link batchId not uuid', 'link', withOverride(['previewHash'], { batchId: 'nope' })],
        ['link previewHash short', 'link', withOverride(['batchId'], { previewHash: 'abc' })],
        ['link previewHash upper-case', 'link', withOverride(['batchId'], { previewHash: 'A'.repeat(64) })],
        ['link previewHash missing', 'link', pick('batchId')],
        ['enable_items empty', 'enable_items', { itemIds: [] }],
        ['enable_items not an array', 'enable_items', { itemIds: id(1) }],
        ['enable_items 601 ids', 'enable_items', { itemIds: manyIds }],
        ['enable_items duplicates', 'enable_items', { itemIds: [id(1), id(1)] }],
        ['enable_items duplicates differing in case', 'enable_items', { itemIds: [id(1), id(1).toUpperCase().replace(/^/, '')] }],
        ['enable_items non-uuid', 'enable_items', { itemIds: [id(1), 'x'] }],
        ['enable_items non-string', 'enable_items', { itemIds: [5] }],
        ['reversal_confirm empty', 'reversal_confirm', { ids: [] }],
        ['reversal_confirm 601 ids', 'reversal_confirm', { ids: manyIds }],
        ['reversal_confirm duplicates', 'reversal_confirm', { ids: [id(2), id(2)] }],
        ['pause reason missing', 'pause', {}],
        ['pause reason blank', 'pause', { reason: '   ' }],
        ['pause reason 201 chars', 'pause', { reason: 'x'.repeat(201) }],
        ['pause reason number', 'pause', { reason: 5 }],
        ['void_outbox reason missing', 'void_outbox', pick('id')],
        ['void_outbox id bad', 'void_outbox', withOverride(['reason'], { id: 'x' })],
        ['retry_outbox id bad', 'retry_outbox', { id: '123' }],
        ['resolve_outbox resolution unknown', 'resolve_outbox', withOverride(['id'], { resolution: 'void' })],
        ['resolve_outbox resolution missing', 'resolve_outbox', pick('id')],
        ['resolve_outbox id bad', 'resolve_outbox', withOverride(['resolution'], { id: 'x' })],
        ['reversal_preview from not ISO', 'reversal_preview', withOverride(['to'], { from: 'yesterday' })],
        ['reversal_preview from date only', 'reversal_preview', withOverride(['to'], { from: '2026-12-01' })],
        ['reversal_preview to missing', 'reversal_preview', pick('from')],
        ['reversal_preview impossible date', 'reversal_preview', withOverride(['to'], { from: '2026-13-45T00:00:00Z' })],
        ['reversal_preview from after to', 'reversal_preview', { from: ok.to, to: ok.from }],
        ['reversal_preview from equals to', 'reversal_preview', { from: ok.from, to: ok.from }],
        ['reversal_preview span 32 days', 'reversal_preview', { from: '2026-11-01T00:00:00Z', to: '2026-12-03T00:00:00Z' }],
        ['reversal_preview itemId bad', 'reversal_preview', withOverride(['from', 'to'], { itemId: 'x' })],
        ['restore voidPending string', 'restore', withOverride(['batchId'], { voidPending: 'true' })],
        ['restore voidPending missing', 'restore', pick('batchId')],
        ['restore batchId bad', 'restore', withOverride(['voidPending'], { batchId: 'x' })],
        ['resume_confirm hash missing', 'resume_confirm', {}],
        ['resume_confirm hash short', 'resume_confirm', { previewHash: 'abc' }],
        ['resume_confirm hash upper-case', 'resume_confirm', { previewHash: 'A'.repeat(64) }],
        ['resume_confirm hash not a string', 'resume_confirm', { previewHash: 5 }],
        ['acknowledge_alerts empty', 'acknowledge_alerts', { ids: [] }],
        ['acknowledge_alerts 201 ids', 'acknowledge_alerts', { ids: Array.from({ length: 201 }, (_, i) => id(i + 1)) }],
        ['acknowledge_alerts not an array', 'acknowledge_alerts', { ids: id(1) }],
        ['acknowledge_alerts non-uuid', 'acknowledge_alerts', { ids: [id(1), 'x'] }],
        ['acknowledge_alerts duplicates', 'acknowledge_alerts', { ids: [id(1), id(1)] }],
        ['acknowledge_alerts ids missing', 'acknowledge_alerts', {}],
    ];

    it.each(cases)('%s', async (_name, action, params) => {
        const t = setup();
        const err = await adminError(handleAdminAction(t.deps, action as string, params));
        expect(err.status).toBe(400);
        expect(t.log).toEqual([]);
        expect(t.emails).toEqual([]);
    });

    it('accepts the boundary values', async () => {
        const t = setup({ rpc: (fn) => (fn === 'restore_shopify_sync_snapshot' ? {} : undefined) });
        await run(t, 'pause', { reason: ` ${'x'.repeat(200)} ` });
        expect(t.calls('set_shopify_sync_paused')[0].args).toEqual({ p_paused: true, p_reason: 'x'.repeat(200) });
        await run(t, 'restore', { batchId: id(1), voidPending: true });
        const spanOk = setup({ tables: {} });
        await run(spanOk, 'reversal_preview', { from: '2026-11-01T00:00:00Z', to: '2026-12-02T00:00:00Z' });
        expect(spanOk.selects.length).toBeGreaterThan(0);
    });

    it('lists the actions the screen needs', () => {
        expect([...ADMIN_ACTIONS].sort()).toEqual(
            ['acknowledge_alerts', 'enable_items', 'link', 'link_preview', 'locations', 'pause', 'resolve_outbox', 'restore', 'resume_confirm', 'resume_preview',
                'retry_outbox', 'reversal_confirm', 'reversal_preview', 'save_config', 'snapshot', 'status', 'void_outbox'].sort(),
        );
    });
});

describe('unknown action', () => {
    it('throws Error("Unknown action") with a 400', async () => {
        const err = await adminError(run(setup(), 'nope'));
        expect(err.message).toBe('Unknown action');
        expect(err.status).toBe(400);
    });
});

describe('locations', () => {
    it('builds the client for the validated store param (no config needed) and lists locations', async () => {
        const t = setup({ config: null });
        expect(await run(t, 'locations', { storeName: 'new-shop' })).toEqual({ scopesOk: true, locations: [{ id: '111', name: 'Shop' }] });
        expect(t.createShopify).toHaveBeenCalledWith('new-shop');
        expect(t.log).toEqual(['createShopify:new-shop', 'shopify:assertScopes', 'shopify:listLocations']);
    });
    it('a scope failure returns scopesOk false without throwing and without listing', async () => {
        const t = setup({
            shopify: {
                assertScopes: vi.fn(async () => {
                    throw new ShopifyScopeError('mismatch');
                }),
            },
        });
        expect(await run(t, 'locations', { storeName: 'new-shop' })).toEqual({ scopesOk: false, locations: [] });
        expect(t.shopify.listLocations).not.toHaveBeenCalled();
    });
    it('other Shopify failures are not turned into a 400', async () => {
        const t = setup({
            shopify: {
                assertScopes: vi.fn(async () => {
                    throw new Error('network');
                }),
            },
        });
        await expect(run(t, 'locations', { storeName: 'new-shop' })).rejects.not.toBeInstanceOf(AdminActionError);
    });
});

describe('store name normalisation', () => {
    it.each([
        ['Alywillow', 'alywillow'],
        [' alywillow.myshopify.com ', 'alywillow'],
        ['https://alywillow.myshopify.com/', 'alywillow'],
        ['HTTP://Alywillow.MyShopify.com/admin/settings', 'alywillow'],
        ['alywillow', 'alywillow'],
        ['bad name!', 'bad name!'],
        ['evil.example/x#', 'evil.example'],
    ])('%j -> %j', (input, output) => {
        expect(normalizeStoreName(input)).toBe(output);
    });

    it('save_config stores the normalised name', async () => {
        const t = setup({ config: null });
        await run(t, 'save_config', { storeName: ' Alywillow.myshopify.com ', locationId: '1', locationName: 'L' });
        expect(t.inserts[0].row.store_name).toBe('alywillow');
    });

    it('locations builds the client for the normalised name', async () => {
        const t = setup({ config: null });
        await run(t, 'locations', { storeName: 'https://Alywillow.myshopify.com/' });
        expect(t.createShopify).toHaveBeenCalledWith('alywillow');
    });

    it('a name that is still invalid after normalising is a 400 before any call', async () => {
        const t = setup();
        await adminError(run(t, 'locations', { storeName: 'bad name!' }));
        await adminError(run(t, 'save_config', { storeName: 'evil.example/x#', locationId: '1', locationName: 'L' }));
        expect(t.log).toEqual([]);
    });
});

describe('save_config', () => {
    const params = { storeName: 'new-shop', locationId: '222', locationName: 'New Shop' };

    it('inserts the first config with the Alywillow id and sync_paused true, ignoring a consignorId param', async () => {
        const t = setup({ config: null });
        await run(t, 'save_config', { ...params, consignorId: OTHER_VENDOR_ITEM, syncPaused: false, sync_paused: false });
        expect(t.inserts).toHaveLength(1);
        expect(t.inserts[0].table).toBe('shopify_config');
        expect(t.inserts[0].row).toMatchObject({
            store_name: 'new-shop',
            location_id: '222',
            location_name: 'New Shop',
            consignor_id: ALYWILLOW_CONSIGNOR_ID,
            is_active: true,
            sync_paused: true,
        });
        expect(t.updates).toEqual([]);
    });

    it('pauses a running sync through set_shopify_sync_paused (alert row in SQL) and emails, before writing the row', async () => {
        const t = setup({ config: { ...config, syncPaused: false } });
        await run(t, 'save_config', params);
        expect(t.calls('set_shopify_sync_paused')[0].args).toEqual({ p_paused: true, p_reason: 'Configuration saved' });
        expect(t.emails).toHaveLength(1);
        expect(t.emails[0].subject).toBe('RavenPOS Shopify sync: sync_paused');
        expect(t.log.indexOf('db:rpc:set_shopify_sync_paused')).toBeLessThan(t.log.indexOf('db:update:shopify_config'));
        expect(t.updates[0].values).not.toHaveProperty('paused_reason');
        expect(t.updates[0].values).not.toHaveProperty('paused_at');
    });

    it('does not pause or email when the sync is already paused, nor on the first insert', async () => {
        const already = setup();
        await run(already, 'save_config', params);
        expect(already.calls('set_shopify_sync_paused')).toEqual([]);
        expect(already.emails).toEqual([]);
        const first = setup({ config: null });
        await run(first, 'save_config', params);
        expect(first.calls('set_shopify_sync_paused')).toEqual([]);
        expect(first.emails).toEqual([]);
    });

    it('does not write the config when pausing fails', async () => {
        const t = setup({
            config: { ...config, syncPaused: false },
            rpc: (fn) => {
                if (fn === 'set_shopify_sync_paused') throw new SyncDbError('down', '08006', 'down');
            },
        });
        await expect(run(t, 'save_config', params)).rejects.toBeInstanceOf(SyncDbError);
        expect(t.updates).toEqual([]);
        expect(t.emails).toEqual([]);
    });

    it('updates the one active row in place (consignor constant, paused, stored webhook id cleared for a new store)', async () => {
        const t = setup({ config: { ...config, syncPaused: false } });
        await run(t, 'save_config', { ...params, consignorId: OTHER_VENDOR_ITEM });
        expect(t.inserts).toEqual([]);
        expect(t.updates).toHaveLength(1);
        expect(t.updates[0].match).toEqual({ is_active: true });
        expect(t.updates[0].values).toMatchObject({
            store_name: 'new-shop',
            location_id: '222',
            consignor_id: ALYWILLOW_CONSIGNOR_ID,
            sync_paused: true,
            webhook_subscription_id: null,
        });
    });

    it('refuses to change the store or the location while an item is sync-enabled', async () => {
        const tables = { items: [item(1, { sync_enabled: true, shopify_inventory_item_id: 'inv1' })] };
        for (const p of [params, { ...params, storeName: config.storeName }, { storeName: 'new-shop', locationId: config.locationId, locationName: 'x' }]) {
            const t = setup({ tables });
            const err = await adminError(run(t, 'save_config', p));
            expect(err.message).toBe('Pause and roll back item sync before changing the store or location');
            expect(t.updates).toEqual([]);
            expect(t.inserts).toEqual([]);
        }
    });

    it('allows saving identical values while an item is sync-enabled, and keeps the webhook id', async () => {
        const t = setup({ tables: { items: [item(1, { sync_enabled: true })] } });
        await run(t, 'save_config', { storeName: config.storeName, locationId: config.locationId, locationName: 'Renamed' });
        expect(t.updates).toHaveLength(1);
        expect(t.updates[0].values).toMatchObject({ location_name: 'Renamed', consignor_id: ALYWILLOW_CONSIGNOR_ID, sync_paused: true });
        expect(t.updates[0].values).not.toHaveProperty('webhook_subscription_id');
    });

    it('reduces a location gid to its digits', async () => {
        const t = setup({ config: null });
        await run(t, 'save_config', { ...params, locationId: 'gid://shopify/Location/333' });
        expect(t.inserts[0].row.location_id).toBe('333');
    });
});

describe('link_preview, snapshot and link', () => {
    const tables = (): Tables => ({
        items: [
            item(1), // matches variant 1
            item(2), // matches variant 2
            item(3, { sku: 'DUP' }), // duplicate barcode in Shopify
            item(4, { sku: 'ONLYRAVEN' }),
            item(50, { consignor_id: id(555), sku: 'SKU50' }), // another vendor's item: never read
        ],
        shopify_sync_snapshots: [{ batch_id: BATCH, item_id: id(1) }, { batch_id: BATCH, item_id: id(2) }],
    });
    const variants = [variant(1), variant(2), variant(3, { barcode: 'DUP' }), variant(33, { barcode: 'DUP' }), variant(50)];

    it('link_preview returns the preview, the csv and the hash; items are read for the configured consignor only', async () => {
        const t = setup({ tables: tables(), variants });
        const res = (await run(t, 'link_preview')) as { preview: { matched: unknown[] }; csv: string; previewHash: string };
        expect(res.preview.matched).toHaveLength(2); // SKU1 and SKU2; SKU50 belongs to another vendor and is never read
        expect(res.csv.split('\n')[0]).toBe('category,sku,barcode,name,ravenpos_qty,shopify_available');
        expect(res.previewHash).toMatch(/^[0-9a-f]{64}$/);
        const itemSelect = t.selects.find((s) => s.table === 'items')!;
        expect(itemSelect.q.eq).toEqual({ consignor_id: ALYWILLOW_CONSIGNOR_ID });
        expect(t.createShopify).toHaveBeenCalledWith(config.storeName);
        expect(t.shopify.listVariants).toHaveBeenCalledWith(config.locationId);
    });

    it('the hash is SHA-256 of the sorted itemId:inventoryItemId pairs and ignores order', async () => {
        const a = { item: { id: id(2), sku: 'b', name: 'b', quantity: 1 }, variant: variant(2) };
        const b = { item: { id: id(1), sku: 'a', name: 'a', quantity: 1 }, variant: variant(1) };
        const h1 = await previewHashOf([a, b]);
        expect(await previewHashOf([b, a])).toBe(h1);
        const { createHash } = await import('node:crypto');
        expect(h1).toBe(createHash('sha256').update(`${id(1)}:inv1\n${id(2)}:inv2`).digest('hex'));
        expect(await previewHashOf([a])).not.toBe(h1);
    });

    it('requires a configuration', async () => {
        const t = setup({ config: null });
        expect((await adminError(run(t, 'link_preview'))).message).toBe('Shopify is not configured yet');
    });

    it('snapshot works before anything is linked: levels come from the matched pairs', async () => {
        const t = setup({
            tables: tables(),
            variants,
            rpc: (fn) => (fn === 'snapshot_shopify_sync' ? BATCH : undefined),
        });
        t.tables.shopify_sync_snapshots.push({ batch_id: BATCH, item_id: id(3) });
        const res = await run(t, 'snapshot');
        expect(t.calls('snapshot_shopify_sync')[0].args).toEqual({
            p_levels: [
                { item_id: id(1), available: 9 },
                { item_id: id(2), available: 9 },
            ],
        });
        expect(res).toEqual({ batchId: BATCH, items: 3, levelsRecorded: 2 });
    });

    const hashOfFixture = async () => {
        const t = setup({ tables: tables(), variants });
        return ((await run(t, 'link_preview')) as { previewHash: string }).previewHash;
    };

    it('link with a stale hash is rejected and link_shopify_items is not called', async () => {
        const t = setup({ tables: tables(), variants });
        const err = await adminError(run(t, 'link', { batchId: BATCH, previewHash: 'f'.repeat(64) }));
        expect(err.message).toBe('Preview is out of date');
        expect(err.status).toBe(400);
        expect(t.calls('link_shopify_items')).toEqual([]);
    });

    it('link with an unknown batch id is rejected before Shopify is read and without an RPC', async () => {
        const t = setup({ tables: tables(), variants });
        const err = await adminError(run(t, 'link', { batchId: id(901), previewHash: await hashOfFixture() }));
        expect(err.message).toBe('Snapshot batch not found');
        expect(t.calls('link_shopify_items')).toEqual([]);
        expect(t.shopify.listVariants).not.toHaveBeenCalled();
    });

    it('link passes exactly the matched pairs (the duplicate-barcode item is absent)', async () => {
        const hash = await hashOfFixture();
        const t = setup({ tables: tables(), variants, rpc: (fn) => (fn === 'link_shopify_items' ? 2 : undefined) });
        const res = await run(t, 'link', { batchId: BATCH, previewHash: hash });
        expect(res).toEqual({ linked: 2, linkedPacks: 0 });
        const args = t.calls('link_shopify_items')[0].args as { p_batch_id: string; p_links: { item_id: string }[] };
        expect(args.p_batch_id).toBe(BATCH);
        expect(args.p_links.map((l) => l.item_id).sort()).toEqual([id(1), id(2)]);
        expect(args.p_links).toContainEqual({
            item_id: id(1),
            shopify_product_id: 'p1',
            shopify_variant_id: 'v1',
            shopify_inventory_item_id: 'inv1',
        });
        expect(args.p_links.map((l) => l.item_id)).not.toContain(id(3));
    });

    it('a database message written for the admin comes back as a 400 with that message', async () => {
        const hash = await hashOfFixture();
        const t = setup({
            tables: tables(),
            variants,
            rpc: (fn) => {
                if (fn === 'link_shopify_items') throw new SyncDbError('link_shopify_items failed: Item has open Shopify sync changes', 'P0001', 'Item has open Shopify sync changes');
            },
        });
        const err = await adminError(run(t, 'link', { batchId: BATCH, previewHash: hash }));
        expect(err).toMatchObject({ message: 'Item has open Shopify sync changes', status: 400 });
    });

    it('any other database error is not a 400', async () => {
        const hash = await hashOfFixture();
        const t = setup({
            tables: tables(),
            variants,
            rpc: (fn) => {
                if (fn === 'link_shopify_items') throw new SyncDbError('link_shopify_items failed: connection reset', '08006', 'connection reset');
            },
        });
        const e = await run(t, 'link', { batchId: BATCH, previewHash: hash }).catch((x) => x);
        expect(e).toBeInstanceOf(SyncDbError);
        expect(e).not.toBeInstanceOf(AdminActionError);
    });
});

describe('enable_items', () => {
    const linked = (n: number, over: Row = {}) => item(n, { shopify_inventory_item_id: `inv${n}`, ...over });
    const enableRpc = (fn: string) => (fn === 'enable_shopify_item_sync' ? { outcome: 'applied', sync_enabled: true } : undefined);
    const hook = { id: 'w1', topic: 'INVENTORY_LEVELS_UPDATE', callbackUrl: CALLBACK };

    it('creates the webhook subscription when none exists (even with no item enabled yet), before reading items', async () => {
        const t = setup({ tables: { items: [linked(1)] }, variants: [variant(1)], rpc: enableRpc });
        const res = (await run(t, 'enable_items', { itemIds: [id(1)] })) as { enabled: string[] };
        expect(t.shopify.createInventoryWebhook).toHaveBeenCalledWith(CALLBACK);
        expect(res.enabled).toEqual([id(1)]);
        expect(t.log.indexOf('shopify:createWebhook')).toBeLessThan(t.log.indexOf('db:select:items'));
        expect(t.log.indexOf('shopify:createWebhook')).toBeLessThan(t.log.indexOf('db:rpc:enable_shopify_item_sync'));
    });

    it('does not create one when it exists', async () => {
        const t = setup({ tables: { items: [linked(1)] }, variants: [variant(1)], rpc: enableRpc, webhooks: [hook] });
        await run(t, 'enable_items', { itemIds: [id(1)] });
        expect(t.shopify.createInventoryWebhook).not.toHaveBeenCalled();
    });

    it('when the webhook cannot be ensured nothing is enabled and an error is returned', async () => {
        const t = setup({ tables: { items: [linked(1)] }, variants: [variant(1)], rpc: enableRpc, createWebhookFails: true });
        const err = await adminError(run(t, 'enable_items', { itemIds: [id(1)] }));
        expect(err.status).toBe(502);
        expect(err.message).toMatch(/nothing was enabled/);
        expect(t.calls('enable_shopify_item_sync')).toEqual([]);
        expect(t.shopify.listVariants).not.toHaveBeenCalled();
    });

    it('passes the level and Shopify timestamp to the RPC', async () => {
        const t = setup({ tables: { items: [linked(1)] }, variants: [variant(1, { available: 4, levelUpdatedAt: '2026-12-10T09:00:00Z' })], rpc: enableRpc, webhooks: [hook] });
        await run(t, 'enable_items', { itemIds: [id(1)] });
        expect(t.calls('enable_shopify_item_sync')[0].args).toEqual({ p_item_id: id(1), p_available: 4, p_shopify_updated_at: '2026-12-10T09:00:00Z' });
    });

    it('skips wrong_vendor, not_linked, no_count and already_enabled; reads items for the configured consignor only', async () => {
        const t = setup({
            tables: {
                items: [
                    linked(1),
                    item(2), // not linked
                    linked(3), // level null
                    linked(4, { consignor_id: id(555) }), // another vendor's
                    linked(5, { sync_enabled: true }),
                    linked(6), // level timestamp null
                    linked(7), // not tracked in Shopify, but Shopify holds a count: enabled like any other
                    linked(8), // not in Shopify at all
                ],
            },
            variants: [variant(1), variant(3, { available: null }), variant(5), variant(6, { levelUpdatedAt: null }), variant(7, { tracked: false })],
            rpc: enableRpc,
            webhooks: [hook],
        });
        const res = (await run(t, 'enable_items', { itemIds: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(id) })) as { enabled: string[]; skipped: { itemId: string; reason: string }[] };
        expect(res.enabled).toEqual([id(1), id(7)]);
        expect(res.skipped).toEqual([
            { itemId: id(2), reason: 'not_linked' },
            { itemId: id(4), reason: 'wrong_vendor' },
            { itemId: id(5), reason: 'already_enabled' },
            { itemId: id(9), reason: 'wrong_vendor' }, // does not exist
            { itemId: id(3), reason: 'no_count' },
            { itemId: id(6), reason: 'no_count' },
            { itemId: id(8), reason: 'missing_in_shopify' },
        ]);
        expect(t.calls('enable_shopify_item_sync')).toHaveLength(2);
        for (const s of t.selects.filter((x) => x.table === 'items')) expect(s.q.eq).toEqual({ consignor_id: ALYWILLOW_CONSIGNOR_ID });
    });

    it('an item Shopify does not track takes Shopify\'s stored count, negative included, and is in the recovery point', async () => {
        const t = setup({
            tables: { items: [linked(1), linked(2)] },
            variants: [variant(1, { tracked: false, available: -86 }), variant(2, { tracked: false, available: 0 })],
            rpc: enableRpc,
            webhooks: [hook],
        });
        const res = (await run(t, 'enable_items', { itemIds: [id(1), id(2)] })) as { enabled: string[] };
        expect(res.enabled).toEqual([id(1), id(2)]);
        expect(t.calls('snapshot_shopify_sync')[0].args).toEqual({
            p_levels: [{ item_id: id(1), available: -86 }, { item_id: id(2), available: 0 }],
            p_note: 'pre-enable',
        });
        expect(t.calls('enable_shopify_item_sync').map((c) => c.args!.p_available)).toEqual([-86, 0]);
    });

    it('records whether Shopify tracks each item before any item is enabled, only for the items it will try', async () => {
        const t = setup({
            tables: { items: [linked(1), linked(2), linked(3), linked(4)] },
            variants: [variant(1), variant(2, { tracked: false, available: -3 }), variant(3, { tracked: false, available: null })],
            rpc: enableRpc,
            webhooks: [hook],
        });
        await run(t, 'enable_items', { itemIds: [1, 2, 3, 4].map(id) });
        expect(t.calls('shopify_set_tracked_flags')).toHaveLength(1);
        expect(t.calls('shopify_set_tracked_flags')[0].args).toEqual({
            p_flags: [
                { inventory_item_id: 'inv1', tracked: true },
                { inventory_item_id: 'inv2', tracked: false },
            ],
        });
        const order = t.log.filter((l) => l === 'db:rpc:shopify_set_tracked_flags' || l === 'db:rpc:enable_shopify_item_sync' || l === 'db:rpc:snapshot_shopify_sync');
        // Flags first: if they cannot be recorded, no recovery point is left behind for a stage that never started.
        expect(order).toEqual([
            'db:rpc:shopify_set_tracked_flags',
            'db:rpc:snapshot_shopify_sync',
            'db:rpc:enable_shopify_item_sync',
            'db:rpc:enable_shopify_item_sync',
        ]);
    });

    it('enables nothing when the tracked flags cannot be recorded', async () => {
        const t = setup({
            tables: { items: [linked(1)] },
            variants: [variant(1, { tracked: false, available: -2 })],
            webhooks: [hook],
            rpc: (fn) => {
                if (fn === 'shopify_set_tracked_flags') throw new Error('flags failed');
                return enableRpc(fn);
            },
        });
        await expect(run(t, 'enable_items', { itemIds: [id(1)] })).rejects.toThrow('flags failed');
        expect(t.calls('enable_shopify_item_sync')).toEqual([]);
        expect(t.calls('snapshot_shopify_sync')).toEqual([]);
    });

    it('reads Shopify once for the whole batch', async () => {
        const ids = Array.from({ length: 250 }, (_, i) => i + 1);
        const t = setup({
            tables: { items: ids.map((n) => linked(n)) },
            variants: ids.map((n) => variant(n)),
            rpc: enableRpc,
            webhooks: [hook],
        });
        const res = (await run(t, 'enable_items', { itemIds: ids.map(id) })) as { enabled: string[] };
        expect(res.enabled).toHaveLength(250);
        expect(t.shopify.listVariants).toHaveBeenCalledTimes(1);
        expect(t.shopify.getInventoryLevel).not.toHaveBeenCalled();
        // The id list is chunked so the query string stays small.
        expect(Math.max(...t.selects.filter((s) => s.table === 'items').map((s) => (s.q.in?.id ?? []).length))).toBeLessThanOrEqual(100);
    });

    it('an item whose RPC raises for the admin is skipped with that message and the rest continue', async () => {
        const t = setup({
            tables: { items: [linked(1), linked(2)] },
            variants: [variant(1), variant(2)],
            webhooks: [hook],
            rpc: (fn, args) => {
                if (fn !== 'enable_shopify_item_sync') return undefined;
                if (args!.p_item_id === id(1)) throw new SyncDbError('x failed: Item has open Shopify sync changes', 'P0001', 'Item has open Shopify sync changes');
                return { outcome: 'applied', sync_enabled: true };
            },
        });
        const res = await run(t, 'enable_items', { itemIds: [id(1), id(2)] });
        expect(res).toEqual({ enabled: [id(2)], skipped: [{ itemId: id(1), reason: 'Item has open Shopify sync changes' }], snapshotBatchId: 'snap-batch' });
    });

    it('an outcome other than enabled (deferred, stale) is skipped with the outcome as the reason', async () => {
        const t = setup({
            tables: { items: [linked(1)] },
            variants: [variant(1)],
            webhooks: [hook],
            rpc: (fn) => (fn === 'enable_shopify_item_sync' ? { outcome: 'deferred' } : undefined),
        });
        expect(await run(t, 'enable_items', { itemIds: [id(1)] })).toEqual({ enabled: [], skipped: [{ itemId: id(1), reason: 'deferred' }], snapshotBatchId: 'snap-batch' });
    });

    it('a database error other than a message for the admin stops the run and is not a 400', async () => {
        const t = setup({
            tables: { items: [linked(1)] },
            variants: [variant(1)],
            webhooks: [hook],
            rpc: (fn) => {
                if (fn === 'enable_shopify_item_sync') throw new SyncDbError('boom', '08006', 'boom');
            },
        });
        await expect(run(t, 'enable_items', { itemIds: [id(1)] })).rejects.not.toBeInstanceOf(AdminActionError);
    });

    it('stops after 100 seconds of work and returns the rest as not_attempted', async () => {
        expect(ENABLE_BUDGET_MS).toBe(100_000);
        const ids = [1, 2, 3, 4, 5, 6];
        const t: ReturnType<typeof setup> = setup({
            tables: { items: ids.map((n) => linked(n)) },
            variants: ids.map((n) => variant(n)),
            webhooks: [hook],
            rpc: (fn) => {
                if (fn !== 'enable_shopify_item_sync') return undefined;
                t.clock.advance(30_000);
                return { outcome: 'applied', sync_enabled: true };
            },
        });
        t.clock.set(1_000_000);
        const res = (await run(t, 'enable_items', { itemIds: ids.map(id) })) as { enabled: string[]; skipped: { itemId: string; reason: string }[] };
        // started at 1_000_000; checks at +0, +30s, +60s, +90s run; +120s is over budget.
        expect(res.enabled).toEqual([1, 2, 3, 4].map(id));
        expect(res.skipped).toEqual([5, 6].map((n) => ({ itemId: id(n), reason: 'not_attempted' })));
    });

    it('does not unpause the sync', async () => {
        const t = setup({ tables: { items: [linked(1)] }, variants: [variant(1)], rpc: enableRpc, webhooks: [hook] });
        await run(t, 'enable_items', { itemIds: [id(1)] });
        expect(t.calls('set_shopify_sync_paused')).toEqual([]);
    });
});

describe('enable_items: budget, safety snapshot', () => {
    const linked = (n: number) => item(n, { shopify_inventory_item_id: `inv${n}` });
    const hook = { id: 'w1', topic: 'INVENTORY_LEVELS_UPDATE', callbackUrl: CALLBACK };
    const enableRpc = (fn: string) => (fn === 'enable_shopify_item_sync' ? { outcome: 'applied', sync_enabled: true } : undefined);

    it('the 100 second budget starts on entry: a slow webhook check and location read use it up', async () => {
        const t: ReturnType<typeof setup> = setup({
            tables: { items: [linked(1), linked(2)] },
            webhooks: [hook],
            rpc: enableRpc,
            shopify: {
                listVariants: vi.fn(async () => {
                    t.clock.advance(ENABLE_BUDGET_MS + 1);
                    return [variant(1), variant(2)];
                }),
            },
        });
        const res = await run(t, 'enable_items', { itemIds: [id(1), id(2)] });
        expect(res).toMatchObject({ enabled: [], skipped: [{ itemId: id(1), reason: 'not_attempted' }, { itemId: id(2), reason: 'not_attempted' }] });
        expect(t.calls('enable_shopify_item_sync')).toEqual([]);
        expect(t.calls('snapshot_shopify_sync')).toEqual([]);
    });

    it('takes its own snapshot after the webhook check and the level read, before the first enable', async () => {
        const t = setup({ tables: { items: [linked(1), linked(2)] }, variants: [variant(1), variant(2, { available: null })], rpc: enableRpc });
        const res = (await run(t, 'enable_items', { itemIds: [id(1), id(2)] })) as { snapshotBatchId: string; enabled: string[] };
        const order = ['shopify:createWebhook', 'shopify:listVariants', 'db:rpc:snapshot_shopify_sync', 'db:rpc:enable_shopify_item_sync'].map((e) => t.log.indexOf(e));
        expect(order.every((i) => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        // Created already labelled, in one step: nothing relabels the point afterwards.
        expect(t.calls('snapshot_shopify_sync')[0].args).toEqual({ p_levels: [{ item_id: id(1), available: 9 }], p_note: 'pre-enable' });
        expect(t.updates.filter((u) => u.table === 'shopify_sync_snapshots')).toEqual([]);
        expect(res.snapshotBatchId).toBe('snap-batch');
        expect(res.enabled).toEqual([id(1)]);
    });

    it('when the snapshot fails nothing is enabled and the action errors', async () => {
        const t = setup({
            tables: { items: [linked(1)] },
            variants: [variant(1)],
            webhooks: [hook],
            rpc: (fn) => {
                if (fn === 'snapshot_shopify_sync') throw new SyncDbError('snapshot failed', '08006', 'snapshot failed');
            },
        });
        await expect(run(t, 'enable_items', { itemIds: [id(1)] })).rejects.toBeInstanceOf(SyncDbError);
        expect(t.calls('enable_shopify_item_sync')).toEqual([]);
    });

    it('takes no snapshot when no item is eligible', async () => {
        const t = setup({ tables: { items: [item(1)] }, webhooks: [hook] });
        const res = (await run(t, 'enable_items', { itemIds: [id(1)] })) as { snapshotBatchId: string | null };
        expect(t.calls('snapshot_shopify_sync')).toEqual([]);
        expect(res.snapshotBatchId).toBeNull();
    });
});

describe('link when the preview changes in between', () => {
    it('a variant whose barcode changed after link_preview makes link fail with no RPC', async () => {
        const items = [item(1), item(2)];
        const variants = [variant(1), variant(2)];
        const tables = { items, shopify_sync_snapshots: [{ batch_id: BATCH, item_id: id(1) }] };
        const before = setup({ tables, variants });
        const { previewHash } = (await run(before, 'link_preview')) as { previewHash: string };
        variants[1] = variant(2, { barcode: 'CHANGED' });
        const t = setup({ tables, variants });
        const err = await adminError(run(t, 'link', { batchId: BATCH, previewHash }));
        expect(err.message).toBe('Preview is out of date');
        expect(t.calls('link_shopify_items')).toEqual([]);
    });
});

describe('acknowledge_alerts', () => {
    const alert = (n: number, acknowledged: string | null) => ({ id: id(n), kind: 'sync_paused', acknowledged_at: acknowledged });

    it('stamps acknowledged_at on open alerts only and returns how many', async () => {
        const t = setup({ tables: { shopify_sync_alerts: [alert(1, null), alert(2, '2026-12-01T00:00:00.000Z'), alert(3, null)] } });
        t.clock.set(Date.parse('2026-12-10T12:00:00Z'));
        const res = await run(t, 'acknowledge_alerts', { ids: [id(1), id(2), id(3)] });
        expect(res).toEqual({ acknowledged: 2 });
        expect(t.updates).toEqual([
            { table: 'shopify_sync_alerts', match: { id: id(1), acknowledged_at: null }, values: { acknowledged_at: '2026-12-10T12:00:00.000Z' } },
            { table: 'shopify_sync_alerts', match: { id: id(3), acknowledged_at: null }, values: { acknowledged_at: '2026-12-10T12:00:00.000Z' } },
        ]);
    });

    it('does not re-stamp alerts that are already acknowledged, and ignores unknown ids', async () => {
        const t = setup({ tables: { shopify_sync_alerts: [alert(1, '2026-12-01T00:00:00.000Z')] } });
        expect(await run(t, 'acknowledge_alerts', { ids: [id(1), id(9)] })).toEqual({ acknowledged: 0 });
        expect(t.updates).toEqual([]);
    });

    it('accepts 200 ids (read in chunks of at most 100) and changes nothing else', async () => {
        const rows = Array.from({ length: 200 }, (_, i) => alert(i + 1, null));
        const t = setup({ tables: { shopify_sync_alerts: rows } });
        const res = await run(t, 'acknowledge_alerts', { ids: rows.map((r) => r.id as string) });
        expect(res).toEqual({ acknowledged: 200 });
        expect(t.selects.every((s) => (s.q.in?.id.length ?? 0) <= 100)).toBe(true);
        expect(t.rpcCalls).toEqual([]);
        expect(t.inserts).toEqual([]);
        expect(t.updates.every((u) => u.table === 'shopify_sync_alerts')).toBe(true);
        expect(t.emails).toEqual([]);
    });

    it('does not need a configuration and does not touch Shopify', async () => {
        const t = setup({ config: null, tables: { shopify_sync_alerts: [alert(1, null)] } });
        expect(await run(t, 'acknowledge_alerts', { ids: [id(1)] })).toEqual({ acknowledged: 1 });
        expect(t.createShopify).not.toHaveBeenCalled();
    });
});

describe('log line', () => {
    it('contains the validated action and user id, plus the reason for pause and void_outbox only', () => {
        expect(adminLogLine(validateAdminRequest('pause', { reason: ' maintenance ' }), 'u1')).toBe('shopify-sync-admin action=pause user=u1 reason="maintenance"');
        expect(adminLogLine(validateAdminRequest('void_outbox', { id: id(1), reason: 'stranded' }), 'u1')).toBe('shopify-sync-admin action=void_outbox user=u1 reason="stranded"');
        expect(adminLogLine(validateAdminRequest('enable_items', { itemIds: [id(1)], reason: 'sneaky' }), 'u1')).toBe('shopify-sync-admin action=enable_items user=u1');
        expect(() => validateAdminRequest('pause', { reason: '' })).toThrowError(AdminActionError);
    });
});

describe('database error helpers', () => {
    it('keeps only the database message for an error written for the admin (P0001)', () => {
        const e = syncDbErrorFrom('insert into x failed', { message: 'Item has open Shopify sync changes', code: 'P0001' });
        expect(e.message).toBe('Item has open Shopify sync changes');
        expect(e.detail).toBe('Item has open Shopify sync changes');
        const other = syncDbErrorFrom('insert into x failed', { message: 'duplicate key', code: '23505' });
        expect(other.message).toBe('insert into x failed: duplicate key');
        expect(other.code).toBe('23505');
    });
    it('refuses an in-list longer than 100 values', () => {
        expect(() => assertInLimit({ in: { id: Array.from({ length: 101 }, (_, i) => String(i)) } })).toThrow();
        expect(() => assertInLimit({ in: { id: Array.from({ length: 100 }, (_, i) => String(i)) } })).not.toThrow();
        expect(() => assertInLimit({ eq: { a: 1 } })).not.toThrow();
    });
});

describe('pause and restore', () => {
    it('pause calls the RPC, then emails once', async () => {
        const t = setup();
        expect(await run(t, 'pause', { reason: ' manual check ' })).toEqual({ paused: true });
        expect(t.calls('set_shopify_sync_paused')[0].args).toEqual({ p_paused: true, p_reason: 'manual check' });
        expect(t.emails).toHaveLength(1);
        expect(t.emails[0].subject).toBe('RavenPOS Shopify sync: sync_paused');
        expect(t.emails[0].text).toContain('manual check');
        expect(t.log).toEqual(['db:rpc:set_shopify_sync_paused', 'email']);
    });

    it('pause does not email when the RPC throws', async () => {
        const t = setup({
            rpc: (fn) => {
                if (fn === 'set_shopify_sync_paused') throw new SyncDbError('down', '08006', 'down');
            },
        });
        await expect(run(t, 'pause', { reason: 'x' })).rejects.toBeInstanceOf(SyncDbError);
        expect(t.emails).toEqual([]);
    });

    it('a failing email does not fail the pause', async () => {
        const t = setup({
            sendEmail: async () => {
                throw new Error('resend down');
            },
        });
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(await run(t, 'pause', { reason: 'x' })).toEqual({ paused: true });
        spy.mockRestore();
    });

    it('there is no plain resume action', async () => {
        expect((await adminError(run(setup(), 'resume', { reason: 'x' }))).message).toBe('Unknown action');
    });

    it('restore returns the jsonb unchanged and emails the pause', async () => {
        const result = { restored: 3, unvoided: 1, voided: 2, pre_restore_batch_id: id(950) };
        const t = setup({ rpc: (fn) => (fn === 'restore_shopify_sync_snapshot' ? result : undefined) });
        expect(await run(t, 'restore', { batchId: BATCH, voidPending: true })).toBe(result);
        expect(t.calls('restore_shopify_sync_snapshot')[0].args).toEqual({ p_batch_id: BATCH, p_void_pending: true });
        expect(t.emails).toHaveLength(1);
        expect(t.emails[0].subject).toBe('RavenPOS Shopify sync: sync_paused');
        expect(JSON.parse(t.emails[0].text.split('\n\n')[1])).toEqual({ reason: 'Snapshot restored', batchId: BATCH });
    });

    it('restore does not email when the RPC refuses, and the message reaches the admin', async () => {
        const t = setup({
            rpc: (fn) => {
                if (fn === 'restore_shopify_sync_snapshot') throw new SyncDbError('x', 'P0001', 'Shopify sync changes are being sent; try again in a moment');
            },
        });
        const err = await adminError(run(t, 'restore', { batchId: BATCH, voidPending: false }));
        expect(err.message).toBe('Shopify sync changes are being sent; try again in a moment');
        expect(t.emails).toEqual([]);
    });
});

describe('packs', () => {
    const linked = (n: number, over: Row = {}) => item(n, { shopify_inventory_item_id: `inv${n}`, ...over });
    const hook = { id: 'w1', topic: 'INVENTORY_LEVELS_UPDATE', callbackUrl: CALLBACK };
    const enableRpc = (fn: string) => (fn === 'enable_shopify_item_sync' ? { outcome: 'applied', sync_enabled: true } : undefined);
    const bundle = (n: number, over: Partial<ShopifyVariantRow> = {}) =>
        variant(n, { available: null, levelUpdatedAt: null, isBundle: true, pack: { componentInventoryItemId: 'inv1', quantity: 12 }, ...over });
    const packSetup = (singleSynced: boolean, bundleOver: Partial<ShopifyVariantRow> = {}) =>
        setup({
            tables: { items: [linked(1, { sync_enabled: singleSynced }), linked(2)] },
            variants: [variant(1, { available: 30, levelUpdatedAt: '2026-12-10T09:00:00Z' }), bundle(2, bundleOver)],
            rpc: enableRpc,
            webhooks: [hook],
        });

    it("enabling a pack uses the single's count", async () => {
        const t = packSetup(true);
        const res = (await run(t, 'enable_items', { itemIds: [id(2)] })) as { enabled: string[] };
        expect(res.enabled).toEqual([id(2)]);
        expect(t.calls('enable_shopify_item_sync')[0].args).toEqual({ p_item_id: id(2), p_available: 2, p_shopify_updated_at: '2026-12-10T09:00:00Z' });
        const packs = t.calls('shopify_sync_packs');
        expect(packs).toHaveLength(1);
        expect(packs[0].args).toMatchObject({ p_dry_run: false });
        expect(packs[0].args?.p_bundles).toEqual([{ inventory_item_id: 'inv2', component_inventory_item_id: 'inv1', pack_size: 12, multi_component: false }]);
        expect(t.log.indexOf('db:rpc:shopify_sync_packs')).toBeGreaterThan(t.log.indexOf('db:rpc:enable_shopify_item_sync'));
    });

    it('floors a negative single count', async () => {
        const t = setup({
            tables: { items: [linked(1, { sync_enabled: true }), linked(2)] },
            variants: [variant(1, { available: -1, levelUpdatedAt: '2026-12-10T09:00:00Z' }), bundle(2)],
            rpc: enableRpc,
            webhooks: [hook],
        });
        await run(t, 'enable_items', { itemIds: [id(2)] });
        expect(t.calls('enable_shopify_item_sync')[0].args?.p_available).toBe(-1);
    });

    it('enabling a pack whose single is not synced is skipped', async () => {
        const t = packSetup(false);
        const res = (await run(t, 'enable_items', { itemIds: [id(2)] })) as { skipped: { itemId: string; reason: string }[] };
        expect(res.skipped).toEqual([{ itemId: id(2), reason: 'pack_single_not_synced' }]);
        expect(t.calls('enable_shopify_item_sync')).toEqual([]);
        expect(t.calls('shopify_sync_packs')).toEqual([]);
    });

    it('a multi-component or malformed bundle is skipped as pack_unsupported', async () => {
        for (const over of [{ pack: null, multiComponent: true }, { pack: null }]) {
            const t = packSetup(true, over);
            const res = (await run(t, 'enable_items', { itemIds: [id(2)] })) as { skipped: { reason: string }[] };
            expect(res.skipped.map((s) => s.reason)).toEqual(['pack_unsupported']);
            expect(t.calls('enable_shopify_item_sync')).toEqual([]);
        }
    });

    it('a pack listed before its single in the same request is enabled too', async () => {
        const t = packSetup(false);
        const res = (await run(t, 'enable_items', { itemIds: [id(2), id(1)] })) as {
            enabled: string[];
            skipped: { itemId: string; reason: string }[];
        };
        expect(res.skipped).toEqual([]);
        expect([...res.enabled].sort()).toEqual([id(1), id(2)].sort());
        // The single is enabled first, with its own count; then the pack, from the single's count.
        expect(t.calls('enable_shopify_item_sync').map((c) => c.args)).toEqual([
            { p_item_id: id(1), p_available: 30, p_shopify_updated_at: '2026-12-10T09:00:00Z' },
            { p_item_id: id(2), p_available: 2, p_shopify_updated_at: '2026-12-10T09:00:00Z' },
        ]);
        expect(t.calls('shopify_sync_packs')).toHaveLength(1);
    });

    it('shopify_sync_packs runs once for several packs', async () => {
        const t = setup({
            tables: { items: [linked(1, { sync_enabled: true }), linked(2), linked(3)] },
            variants: [variant(1, { available: 30, levelUpdatedAt: '2026-12-10T09:00:00Z' }), bundle(2), bundle(3)],
            rpc: enableRpc,
            webhooks: [hook],
        });
        await run(t, 'enable_items', { itemIds: [id(2), id(3)] });
        expect(t.calls('enable_shopify_item_sync')).toHaveLength(2);
        expect(t.calls('shopify_sync_packs')).toHaveLength(1);
    });

    const linkSetup = (packOver: Row = {}) =>
        setup({
            tables: {
                items: [item(1, { shopify_inventory_item_id: 'inv1' }), item(2, packOver)],
                shopify_sync_snapshots: [{ batch_id: BATCH, item_id: id(1) }, { batch_id: BATCH, item_id: id(2) }],
            },
            variants: [variant(1), bundle(2)],
            rpc: (fn) => (fn === 'link_shopify_items' ? 2 : undefined),
        });
    const linkHash = async () => previewHashOf([{ item: { id: id(1), sku: 'SKU1', name: '', quantity: 5 }, variant: variant(1) }]);

    it('linking writes the link for a pack entry', async () => {
        const t = linkSetup();
        const res = await run(t, 'link', { batchId: BATCH, previewHash: await linkHash() });
        expect(res).toEqual({ linked: 2, linkedPacks: 1 });
        const links = t.calls('link_shopify_items')[0].args?.p_links as Row[];
        expect(links).toContainEqual({ item_id: id(2), shopify_product_id: 'p2', shopify_variant_id: 'v2', shopify_inventory_item_id: 'inv2' });
    });

    it('a pack already linked to the same variant is not re-linked', async () => {
        const t = linkSetup({ shopify_inventory_item_id: 'inv2' });
        const res = await run(t, 'link', { batchId: BATCH, previewHash: await linkHash() });
        expect(res).toMatchObject({ linkedPacks: 0 });
        const links = t.calls('link_shopify_items')[0].args?.p_links as Row[];
        expect(links.map((l) => l.item_id)).not.toContain(id(2));
    });

    it('resume_preview returns packChanges', async () => {
        const row = { item_id: id(2), sku: 'SKU2', name: 'Set', change: 'became_pack', old_quantity: 4, new_quantity: 2, pack_size: 12, single_item_id: id(1), voided_rows: 0, reason: null };
        const t = setup({
            variants: [variant(1), bundle(2)],
            rpc: (fn) => (fn === 'shopify_reconcile_candidates' ? [] : fn === 'shopify_sync_packs' ? [row] : undefined),
        });
        const res = (await run(t, 'resume_preview')) as { packChanges: { itemId: string; change: string }[] };
        expect(res.packChanges).toMatchObject([{ itemId: id(2), change: 'became_pack' }]);
    });

    it('status adds packs and unsupported packs from items', async () => {
        const t = setup({
            tables: {
                items: [
                    item(1, { shopify_tracked: true }),
                    item(2, { quantity: 2, pack_of_item_id: id(1), pack_size: 12, pack_unsupported_reason: null }),
                    item(3, { pack_unsupported_reason: 'multi_component' }),
                    item(4, { consignor_id: id(555), pack_of_item_id: id(1), pack_size: 2 }),
                ],
            },
            rpc: (fn) => (fn === 'shopify_sync_status' ? { linked: 3 } : undefined),
        });
        expect(await run(t, 'status')).toEqual({
            linked: 3,
            packs: [{ itemId: id(2), sku: 'SKU2', name: 'Item 2', packSize: 12, singleSku: 'SKU1', singleTracked: true, quantity: 2 }],
            unsupportedPacks: [{ itemId: id(3), sku: 'SKU3', reason: 'multi_component' }],
        });
    });
});

describe('resume, status and outbox repair', () => {
    it('resume_preview runs reconcile in preview mode and returns its result', async () => {
        const t = setup({
            variants: [variant(1)],
            rpc: (fn) => (fn === 'shopify_reconcile_candidates' ? [] : undefined),
        });
        const res = (await run(t, 'resume_preview')) as { corrections: unknown[]; stopped: unknown };
        expect(res.corrections).toEqual([]);
        expect(t.calls('shopify_reconcile_candidates')).toHaveLength(1);
        expect(t.calls('set_shopify_sync_paused')).toEqual([]);
        expect(t.calls('apply_shopify_inventory_level')).toEqual([]);
    });

    const oneCandidate = { item_id: id(1), sku: 'SKU1', name: 'n', shopify_inventory_item_id: 'inv1', ravenpos_quantity: 1, shopify_available: 9, undelivered: 0, expected: 9, busy: false, missing_in_shopify: false };
    const resumeSetup = (candidates: unknown[] = [oneCandidate]) =>
        setup({
            variants: [variant(1, { inventoryItemId: 'inv1' })],
            rpc: (fn) => {
                if (fn === 'shopify_reconcile_candidates') return candidates;
                if (fn === 'apply_shopify_inventory_level') return { outcome: 'applied' };
            },
        });

    it('resume_preview returns a fingerprint of the corrections', async () => {
        const res = (await run(resumeSetup(), 'resume_preview')) as { previewHash: string };
        expect(res.previewHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('resume_confirm with the previewed fingerprint applies the corrections, then unpauses', async () => {
        const { previewHash } = (await run(resumeSetup(), 'resume_preview')) as { previewHash: string };
        const t = resumeSetup();
        const res = (await run(t, 'resume_confirm', { previewHash })) as { applied: number };
        expect(res.applied).toBe(1);
        expect(t.calls('set_shopify_sync_paused').map((c) => c.args)).toEqual([{ p_paused: false, p_reason: null }]);
    });

    it('resume_confirm with a stale fingerprint is refused: nothing applied, still paused, no alert', async () => {
        const { previewHash } = (await run(resumeSetup(), 'resume_preview')) as { previewHash: string };
        const t = resumeSetup([{ ...oneCandidate, ravenpos_quantity: 4 }]);
        const err = await adminError(run(t, 'resume_confirm', { previewHash }));
        expect(err.message).toBe('Preview is out of date \u2014 preview again');
        expect(err.status).toBe(400);
        expect(t.calls('apply_shopify_inventory_level')).toEqual([]);
        expect(t.calls('set_shopify_sync_paused')).toEqual([]);
        expect(t.inserts).toEqual([]);
        expect(t.emails).toEqual([]);
    });

    it('resume needs a configuration', async () => {
        const t = setup({ config: null });
        await adminError(run(t, 'resume_preview'));
        await adminError(run(t, 'resume_confirm', { previewHash: 'a'.repeat(64) }));
    });

    it('status asks as the calling admin (the RPC checks is_admin) and returns the result, stranded count included', async () => {
        const status = { linked: 3, enabled: 1, stranded: 2 };
        const t = setup({ rpc: (fn) => (fn === 'shopify_sync_status' ? status : undefined) });
        expect(await run(t, 'status')).toMatchObject(status);
        expect(t.log[0]).toBe('userDb:rpc:shopify_sync_status');
        expect(t.getUserDb).toHaveBeenCalledTimes(1);
    });

    it('status that comes back empty is an error, not a silent null', async () => {
        await expect(run(setup(), 'status')).rejects.toThrow();
    });

    it('only status builds the caller-JWT client', async () => {
        const t = setup();
        await run(t, 'pause', { reason: 'x' });
        expect(t.getUserDb).not.toHaveBeenCalled();
    });

    const outboxTables = (): Tables => ({
        items: [item(1), item(50, { consignor_id: id(555) })],
        shopify_outbox: [
            { id: id(5), item_id: id(1) },
            { id: id(6), item_id: id(1) },
            { id: id(7), item_id: id(1) },
            { id: id(8), item_id: id(50) },
            { id: id(9), item_id: null },
        ],
    });

    it.each([
        ['retry_outbox', {}, 'retry_shopify_outbox'],
        ['resolve_outbox', { resolution: 'delivered' }, 'resolve_shopify_outbox'],
        ['void_outbox', { reason: 'r' }, 'void_shopify_outbox'],
    ])('%s refuses a row of another vendor or an unknown row, with no RPC', async (action, extra, rpcName) => {
        for (const n of [8, 999]) {
            const t = setup({ tables: outboxTables() });
            const err = await adminError(run(t, action, { id: id(n), ...extra }));
            expect(err).toMatchObject({ message: 'Outbox row not found', status: 400 });
            expect(t.calls(rpcName)).toEqual([]);
        }
    });

    it('a row whose item was deleted can still be resolved or voided, but not retried', async () => {
        const t = setup({ tables: outboxTables() });
        await run(t, 'resolve_outbox', { id: id(9), resolution: 'delivered' });
        await run(t, 'void_outbox', { id: id(9), reason: 'item deleted' });
        expect(t.calls('resolve_shopify_outbox')).toHaveLength(1);
        expect(t.calls('void_shopify_outbox')).toHaveLength(1);
        const err = await adminError(run(t, 'retry_outbox', { id: id(9) }));
        expect(err.message).toBe('Outbox row not found');
        expect(t.calls('retry_shopify_outbox')).toEqual([]);
    });

    it('retry_outbox, resolve_outbox and void_outbox pass the id (and resolution) to their RPCs', async () => {
        const t = setup({ tables: outboxTables() });
        await run(t, 'retry_outbox', { id: id(5) });
        await run(t, 'resolve_outbox', { id: id(6), resolution: 'resend' });
        expect(await run(t, 'void_outbox', { id: id(7), reason: 'stranded by restore' })).toEqual({ voided: true });
        expect(t.calls('retry_shopify_outbox')[0].args).toEqual({ p_id: id(5) });
        expect(t.calls('resolve_shopify_outbox')[0].args).toEqual({ p_id: id(6), p_resolution: 'resend' });
        expect(t.calls('void_shopify_outbox')[0].args).toEqual({ p_id: id(7) });
    });

    it('a repair RPC that raises for the admin is a 400 with its message', async () => {
        const t = setup({
            tables: outboxTables(),
            rpc: () => {
                throw new SyncDbError('x', 'P0001', 'Only undelivered changes can be voided');
            },
        });
        const err = await adminError(run(t, 'void_outbox', { id: id(7), reason: 'r' }));
        expect(err).toMatchObject({ message: 'Only undelivered changes can be voided', status: 400 });
    });
});

describe('reversal_preview and reversal_confirm', () => {
    const range = { from: '2026-12-01T00:00:00Z', to: '2026-12-10T00:00:00Z' };
    const sent = (n: number, itemN: number, over: Row = {}): Row => ({
        id: id(n),
        item_id: id(itemN),
        status: 'sent',
        delta: -1,
        sent_at: `2026-12-05T10:00:${String(n % 60).padStart(2, '0')}Z`,
        reason: null,
        reverses_outbox_id: null,
        ...over,
    });

    it('lists sent rows in range of the configured vendor, minus rows that already have a non-voided reversal', async () => {
        const t = setup({
            tables: {
                items: [item(1, { sync_enabled: true }), item(2), item(50, { consignor_id: id(555) })],
                shopify_outbox: [
                    sent(101, 1), // plain
                    sent(102, 1), // already reversed
                    sent(103, 1), // reversal was voided: shown again
                    sent(104, 1, { sent_at: '2026-11-01T00:00:00Z' }), // out of range
                    sent(105, 1, { status: 'pending', sent_at: null }), // not sent
                    sent(106, 50), // another vendor
                    sent(107, 2),
                    { id: id(201), item_id: id(1), status: 'pending', delta: 1, reverses_outbox_id: id(102), reason: 'reversal' },
                    { id: id(202), item_id: id(1), status: 'voided', delta: 1, reverses_outbox_id: id(103), reason: 'reversal' },
                ],
            },
        });
        const res = (await run(t, 'reversal_preview', range)) as { rows: { id: string; sku: string }[]; truncated: boolean };
        expect(res.rows.map((r) => r.id)).toEqual([id(101), id(103), id(107)]);
        expect(res.rows[0].sku).toBe('SKU1');
        expect(res.truncated).toBe(false);
        expect(res.rows.map((r) => (r as { syncEnabled?: boolean }).syncEnabled)).toEqual([true, true, false]);
        for (const s of t.selects.filter((x) => x.table === 'items')) expect(s.q.eq?.consignor_id).toBe(ALYWILLOW_CONSIGNOR_ID);
    });

    it('can be limited to one item (still of the configured vendor)', async () => {
        const t = setup({ tables: { items: [item(1), item(2)], shopify_outbox: [sent(101, 1), sent(107, 2)] } });
        const res = (await run(t, 'reversal_preview', { ...range, itemId: id(2) })) as { rows: { id: string }[] };
        expect(res.rows.map((r) => r.id)).toEqual([id(107)]);
        const wrong = (await run(t, 'reversal_preview', { ...range, itemId: id(50) })) as { rows: unknown[] };
        expect(wrong.rows).toEqual([]);
    });

    it('returns at most 500 rows and says so when there are more', async () => {
        const rows = Array.from({ length: 501 }, (_, i) => sent(1000 + i, 1, { sent_at: `2026-12-05T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z` }));
        const t = setup({ tables: { items: [item(1)], shopify_outbox: rows } });
        const res = (await run(t, 'reversal_preview', range)) as { rows: unknown[]; truncated: boolean };
        expect(res.rows).toHaveLength(500);
        expect(res.truncated).toBe(true);
        const exactly = setup({ tables: { items: [item(1)], shopify_outbox: rows.slice(0, 500) } });
        const r2 = (await run(exactly, 'reversal_preview', range)) as { rows: unknown[]; truncated: boolean };
        expect(r2.rows).toHaveLength(500);
        expect(r2.truncated).toBe(false);
    });

    it('reversal_confirm reports each failure per id and carries on with the rest', async () => {
        const t = setup({
            tables: {
                items: [item(1), item(50, { consignor_id: id(555) })],
                shopify_outbox: [sent(101, 1), sent(102, 1), sent(103, 1), sent(104, 1), sent(106, 50)],
            },
            rpc: (fn, args) => {
                if (fn !== 'queue_shopify_reversal') return undefined;
                const [one] = args!.p_outbox_ids as string[];
                if (one === id(102)) throw new SyncDbError('x', 'P0001', 'Something written for the admin');
                if (one === id(103)) return 0;
                return 1;
            },
        });
        const res = await run(t, 'reversal_confirm', { ids: [id(101), id(102), id(103), id(104), id(106), id(999)] });
        expect(res).toEqual({
            queued: 2,
            failed: [
                { id: id(102), reason: 'Something written for the admin' },
                { id: id(103), reason: 'Not sent, or already reversed' },
                { id: id(106), reason: 'Not a change of the configured vendor' },
                { id: id(999), reason: 'Change not found' },
            ],
        });
        expect(t.calls('queue_shopify_reversal').map((c) => c.args)).toEqual([id(101), id(102), id(103), id(104)].map((x) => ({ p_outbox_ids: [x] })));
    });

    it('an unexpected error on one id is recorded generically and the rest carry on', async () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const t = setup({
            tables: { items: [item(1)], shopify_outbox: [sent(101, 1), sent(102, 1)] },
            rpc: (fn, args) => {
                if (fn === 'queue_shopify_reversal' && (args!.p_outbox_ids as string[])[0] === id(101)) throw new SyncDbError('secret detail', '08006', 'secret detail');
                return 1;
            },
        });
        const res = await run(t, 'reversal_confirm', { ids: [id(101), id(102)] });
        spy.mockRestore();
        expect(res).toEqual({ queued: 1, failed: [{ id: id(101), reason: 'unexpected error' }] });
    });
});
