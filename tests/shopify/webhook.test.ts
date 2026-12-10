import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { handleInventoryWebhook, verifyHmac } from '../../supabase/functions/_shared/shopifySync/webhook.ts';
import { shopDomain } from '../../supabase/functions/_shared/shopifySync/client.ts';
import { SyncDbError } from '../../supabase/functions/_shared/shopifySync/types.ts';

const SECRET = 'test-secret';
const NOW = Date.parse('2026-12-10T12:00:00Z');
const config = { storeName: 'demo', locationId: '777', consignorId: 'c', syncPaused: false, webhookSubscriptionId: null };
const sign = (body: string, secret = SECRET) => createHmac('sha256', secret).update(body).digest('base64');

const payload = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ inventory_item_id: 555, location_id: 777, available: 7, updated_at: '2026-12-10T10:00:00Z', ...over });

function setup(opts: { cfg?: typeof config | null; rpc?: (args: Record<string, unknown>) => unknown; secret?: string; failUpdate?: (values: Record<string, unknown>) => boolean } = {}) {
    const events = new Map<string, Record<string, unknown>>();
    const rpcCalls: Record<string, unknown>[] = [];
    const db = {
        rpc: vi.fn(async (fn: string, args?: Record<string, unknown>) => {
            expect(fn).toBe('apply_shopify_inventory_level');
            rpcCalls.push(args ?? {});
            if (opts.rpc) return opts.rpc(args ?? {});
            return { outcome: 'applied' };
        }),
        insert: vi.fn(async (table: string, row: Record<string, unknown>) => {
            expect(table).toBe('shopify_webhook_events');
            if (events.has(row.webhook_id as string)) throw new SyncDbError('duplicate key', '23505');
            events.set(row.webhook_id as string, { ...row });
        }),
        update: vi.fn(async (_t: string, match: Record<string, unknown>, values: Record<string, unknown>) => {
            if (opts.failUpdate?.(values)) throw new SyncDbError('update failed', 'XX000');
            Object.assign(events.get(match.webhook_id as string)!, values);
        }),
        selectOne: vi.fn(async (_t: string, match: Record<string, unknown>) => events.get(match.webhook_id as string) ?? null),
        getConfig: vi.fn(async () => (opts.cfg === undefined ? config : opts.cfg)),
    };
    const deps = { db: db as never, clientSecret: opts.secret ?? SECRET, now: () => NOW };
    const send = (body: string, over: Record<string, string | undefined> = {}) =>
        handleInventoryWebhook(deps, {
            rawBody: body,
            headers: {
                'x-shopify-hmac-sha256': sign(body),
                'x-shopify-shop-domain': 'demo.myshopify.com',
                'x-shopify-webhook-id': 'wh-1',
                'x-shopify-topic': 'inventory_levels/update',
                ...over,
            },
        });
    return { db, events, rpcCalls, send };
}

describe('verifyHmac', () => {
    it('accepts a correct signature and rejects wrong, empty, malformed, and wrong-length headers', async () => {
        expect(await verifyHmac('abc', sign('abc'), SECRET)).toBe(true);
        expect(await verifyHmac('abd', sign('abc'), SECRET)).toBe(false);
        expect(await verifyHmac('abc', sign('abc', 'other'), SECRET)).toBe(false);
        expect(await verifyHmac('abc', null, SECRET)).toBe(false);
        expect(await verifyHmac('abc', '', SECRET)).toBe(false);
        expect(await verifyHmac('abc', '!!!not base64!!!', SECRET)).toBe(false);
        expect(await verifyHmac('abc', 'QUJD', SECRET)).toBe(false);
    });
    it('never verifies against an empty secret', async () => {
        expect(await verifyHmac('abc', sign('abc', ''), '')).toBe(false);
    });
    it('shopDomain validates the raw name and does not normalise it', () => {
        expect(shopDomain('demo')).toBe('demo.myshopify.com');
        expect(() => shopDomain(' Demo ')).toThrow();
    });
});

describe('handleInventoryWebhook', () => {
    it('applies a valid webhook through the RPC', async () => {
        const t = setup();
        const res = await t.send(payload());
        expect(res).toEqual({ status: 200, outcome: 'applied' });
        expect(t.rpcCalls).toEqual([
            { p_inventory_item_id: '555', p_available: 7, p_shopify_updated_at: '2026-12-10T10:00:00Z', p_source: 'webhook' },
        ]);
        expect(t.events.get('wh-1')).toMatchObject({
            outcome: 'applied',
            topic: 'inventory_levels/update',
            shop_domain: 'demo.myshopify.com',
            inventory_item_id: '555',
            location_id: '777',
            available: 7,
            shopify_updated_at: '2026-12-10T10:00:00Z',
        });
    });

    it('rejects a tampered body with 401 and no insert', async () => {
        const t = setup();
        const res = await t.send(payload({ available: 8 }), { 'x-shopify-hmac-sha256': sign(payload()) });
        expect(res).toEqual({ status: 401, outcome: 'bad_signature' });
        expect(t.db.insert).not.toHaveBeenCalled();
        expect(t.db.getConfig).not.toHaveBeenCalled();
    });

    it('fails every request when the secret is empty', async () => {
        const t = setup({ secret: '' });
        const body = payload();
        const res = await t.send(body, { 'x-shopify-hmac-sha256': sign(body, '') });
        expect(res.status).toBe(401);
        expect(t.db.insert).not.toHaveBeenCalled();
    });

    it('401s on a header that is not base64 without throwing', async () => {
        const t = setup();
        expect(await t.send(payload(), { 'x-shopify-hmac-sha256': '%%%%' })).toEqual({ status: 401, outcome: 'bad_signature' });
    });

    it('401s on a missing webhook id', async () => {
        const t = setup();
        expect((await t.send(payload(), { 'x-shopify-webhook-id': undefined })).status).toBe(401);
        expect(t.db.insert).not.toHaveBeenCalled();
    });

    it('401s on the wrong shop and accepts a shop differing only by case', async () => {
        const t = setup();
        expect(await t.send(payload(), { 'x-shopify-shop-domain': 'other.myshopify.com' })).toEqual({ status: 401, outcome: 'wrong_shop' });
        expect(t.db.insert).not.toHaveBeenCalled();
        expect((await t.send(payload(), { 'x-shopify-shop-domain': ' DEMO.MyShopify.com ' })).outcome).toBe('applied');
    });

    it('a stored store name that fails validation is treated as no usable config (200 no_config), after the signature check', async () => {
        const t = setup({ cfg: { ...config, storeName: 'Bad Name.example/x' } });
        expect(await t.send(payload())).toEqual({ status: 200, outcome: 'no_config' });
        expect(t.db.insert).not.toHaveBeenCalled();
        expect(await t.send(payload(), { 'x-shopify-hmac-sha256': 'bm9wZQ==' })).toEqual({ status: 401, outcome: 'bad_signature' });
    });

    it('answers 200 no_config and inserts nothing without an active config', async () => {
        const t = setup({ cfg: null });
        expect(await t.send(payload())).toEqual({ status: 200, outcome: 'no_config' });
        expect(t.db.insert).not.toHaveBeenCalled();
    });

    it('answers duplicate for a repeated webhook id and runs the RPC once', async () => {
        const t = setup();
        await t.send(payload());
        expect(await t.send(payload())).toEqual({ status: 200, outcome: 'duplicate' });
        expect(t.rpcCalls).toHaveLength(1);
    });

    it('answers untracked for available null without the RPC', async () => {
        const t = setup();
        expect(await t.send(payload({ available: null }))).toEqual({ status: 200, outcome: 'untracked' });
        expect(t.rpcCalls).toHaveLength(0);
        expect(t.events.get('wh-1')!.available).toBeNull();
    });

    it('answers wrong_location for another location without the RPC', async () => {
        const t = setup();
        expect(await t.send(payload({ location_id: 778 }))).toEqual({ status: 200, outcome: 'wrong_location' });
        expect(t.rpcCalls).toHaveLength(0);
    });

    it('answers paused without the RPC when sync is paused', async () => {
        const t = setup({ cfg: { ...config, syncPaused: true } });
        expect(await t.send(payload())).toEqual({ status: 200, outcome: 'paused' });
        expect(t.rpcCalls).toHaveLength(0);
    });

    it('passes the RPC outcome through (deferred, unknown_item)', async () => {
        const t = setup({ rpc: () => ({ outcome: 'deferred' }) });
        expect(await t.send(payload())).toEqual({ status: 200, outcome: 'deferred' });
        const u = setup({ rpc: () => ({ outcome: 'unknown_item' }) });
        expect(await u.send(payload())).toEqual({ status: 200, outcome: 'unknown_item' });
        expect(u.events.get('wh-1')!.outcome).toBe('unknown_item');
    });

    it('ignores other topics', async () => {
        const t = setup();
        expect(await t.send(payload(), { 'x-shopify-topic': 'products/update' })).toEqual({ status: 200, outcome: 'ignored_topic' });
        expect(t.rpcCalls).toHaveLength(0);
    });

    it('answers bad_payload for invalid JSON, missing fields, or an unparseable date', async () => {
        const bodies = [
            'not json',
            '[]',
            JSON.stringify({ location_id: 777, available: 1, updated_at: '2026-12-10T10:00:00Z' }),
            payload({ updated_at: undefined }),
            payload({ updated_at: 'yesterday' }),
            payload({ inventory_item_id: 1.5 }),
        ];
        for (const body of bodies) {
            const t = setup();
            expect(await t.send(body)).toEqual({ status: 200, outcome: 'bad_payload' });
            expect(t.rpcCalls).toHaveLength(0);
            expect(t.events.get('wh-1')!.outcome).toBe('bad_payload');
        }
    });

    it('passes a large inventory_item_id as the exact digit string', async () => {
        const t = setup();
        await t.send('{"inventory_item_id":49012345678901,"location_id":777,"available":3,"updated_at":"2026-12-10T10:00:00Z"}');
        expect(t.rpcCalls[0].p_inventory_item_id).toBe('49012345678901');
    });

    it('returns 500 and records error when the RPC throws, then reprocesses the same webhook id', async () => {
        let fail = true;
        const t = setup({
            rpc: () => {
                if (fail) throw new SyncDbError('boom', 'XX000');
                return { outcome: 'applied' };
            },
        });
        expect(await t.send(payload())).toEqual({ status: 500, outcome: 'error' });
        expect(t.events.get('wh-1')!.outcome).toBe('error');
        fail = false;
        expect(await t.send(payload())).toEqual({ status: 200, outcome: 'applied' });
        expect(t.events.get('wh-1')!.outcome).toBe('applied');
        expect(t.rpcCalls).toHaveLength(2);
    });

    it('answers duplicate for a fresh received row without calling the RPC', async () => {
        const t = setup();
        t.events.set('wh-1', { webhook_id: 'wh-1', outcome: 'received', received_at: new Date(NOW - 30_000).toISOString() });
        expect(await t.send(payload())).toEqual({ status: 200, outcome: 'duplicate' });
        expect(t.rpcCalls).toHaveLength(0);
    });

    it('reprocesses a received row older than 2 minutes and refreshes received_at', async () => {
        const t = setup();
        t.events.set('wh-1', { webhook_id: 'wh-1', outcome: 'received', received_at: new Date(NOW - 121_000).toISOString() });
        expect(await t.send(payload())).toEqual({ status: 200, outcome: 'applied' });
        expect(t.rpcCalls).toHaveLength(1);
        expect(t.events.get('wh-1')!.received_at).toBe(new Date(NOW).toISOString());
    });

    it('stores the parsed payload columns before calling the RPC', async () => {
        let seen: Record<string, unknown> | undefined;
        const t = setup();
        t.db.rpc.mockImplementationOnce(async () => {
            seen = { ...t.events.get('wh-1') };
            return { outcome: 'applied' };
        });
        await t.send(payload());
        expect(seen).toMatchObject({ inventory_item_id: '555', location_id: '777', available: 7, outcome: 'received' });
    });

    it('returns 500 and attempts outcome error when the final outcome update throws', async () => {
        const t = setup({ failUpdate: (v) => v.outcome === 'applied' });
        expect(await t.send(payload())).toEqual({ status: 500, outcome: 'error' });
        expect(t.events.get('wh-1')!.outcome).toBe('error');
    });

    it('still returns 500 when the error update itself throws', async () => {
        const t = setup({ failUpdate: (v) => v.outcome === 'applied' || v.outcome === 'error' });
        expect(await t.send(payload())).toEqual({ status: 500, outcome: 'error' });
    });

    it('returns 500 when the RPC returns no usable outcome', async () => {
        for (const r of [null, {}, { outcome: 5 }, 'applied']) {
            const t = setup({ rpc: () => r });
            expect(await t.send(payload())).toEqual({ status: 500, outcome: 'error' });
            expect(t.events.get('wh-1')!.outcome).toBe('error');
        }
    });

    it('answers bad_payload for available as string, float or beyond int32, and ids above 2^53', async () => {
        const bodies = [
            payload({ available: '7' }),
            payload({ available: 7.5 }),
            payload({ available: 2147483648 }),
            payload({ available: -2147483649 }),
            '{"inventory_item_id":9007199254740993,"location_id":777,"available":1,"updated_at":"2026-12-10T10:00:00Z"}',
            payload({ updated_at: '2026-12-10' }),
            payload({ updated_at: 'Dec 10 2026' }),
        ];
        for (const body of bodies) {
            const t = setup();
            expect(await t.send(body)).toEqual({ status: 200, outcome: 'bad_payload' });
        }
        const ok = setup();
        expect((await ok.send(payload({ available: -2147483648, updated_at: '2026-12-10T10:00:00.123+02:00' }))).outcome).toBe('applied');
    });

    it('answers wrong_location for a null location and ignored_topic for a missing topic', async () => {
        expect((await setup().send(payload({ location_id: null }))).outcome).toBe('wrong_location');
        expect((await setup().send(payload(), { 'x-shopify-topic': undefined })).outcome).toBe('ignored_topic');
    });

    it('401s on a duplicated or whitespace-padded HMAC header (rejected, not trimmed)', async () => {
        const t = setup();
        const sig = sign(payload());
        expect((await t.send(payload(), { 'x-shopify-hmac-sha256': `${sig}, ${sig}` })).status).toBe(401);
        expect((await t.send(payload(), { 'x-shopify-hmac-sha256': ` ${sig} ` })).status).toBe(401);
        expect(t.db.insert).not.toHaveBeenCalled();
    });

    it('401s with a whitespace-only secret', async () => {
        const t = setup({ secret: '   ' });
        const body = payload();
        expect((await t.send(body, { 'x-shopify-hmac-sha256': sign(body, '   ') })).status).toBe(401);
    });
});
