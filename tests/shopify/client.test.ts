import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    __runForTest,
    createShopifyClient,
    type ShopifyClientDeps,
} from '../../supabase/functions/_shared/shopifySync/client.ts';
import {
    ShopifyDefinitiveError,
    ShopifyRetryableError,
    ShopifyScopeError,
    ShopifyUnknownOutcomeError,
} from '../../supabase/functions/_shared/shopifySync/types.ts';

const SECRET = 'shpss_super_secret_value';
const TOKEN = 'shpat_access_token_value';

type Call = { url: string; init: RequestInit };
type Step = Response | Error | ((call: Call) => Response | Promise<Response>);

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
function tokenOk(): Response {
    return json({ access_token: TOKEN, scope: 'x' });
}

/** Scripted fake fetch: token endpoint answers from `tokens`, graphql from `gql`. */
function harness(gql: Step[], tokens: Step[] = [tokenOk(), tokenOk(), tokenOk()]) {
    const calls: Call[] = [];
    const tokenQueue = [...tokens];
    const gqlQueue = [...gql];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const call = { url, init: init ?? {} };
        calls.push(call);
        const queue = url.endsWith('/admin/oauth/access_token') ? tokenQueue : gqlQueue;
        const step = queue.shift();
        if (!step) throw new Error(`unscripted fetch to ${url}`);
        if (step instanceof Error) throw step;
        return typeof step === 'function' ? step(call) : step;
    }) as typeof fetch;
    const deps: ShopifyClientDeps = { storeName: 'demo', clientId: 'cid', clientSecret: SECRET, fetch: fakeFetch };
    return {
        calls,
        deps,
        client: createShopifyClient(deps),
        tokenCalls: () => calls.filter((c) => c.url.endsWith('/admin/oauth/access_token')),
        gqlCalls: () => calls.filter((c) => c.url.endsWith('/graphql.json')),
    };
}

const adjustArgs = { inventoryItemId: '123', locationId: '456', delta: -2, idempotencyKey: 'key-abc' };
const adjustOk = () => json({ data: { inventoryAdjustQuantities: { userErrors: [] } } });

afterEach(() => {
    vi.useRealTimers();
});

describe('token', () => {
    it('posts form-encoded client_credentials to the store token endpoint', async () => {
        const h = harness([adjustOk()]);
        await h.client.adjustAvailable(adjustArgs);
        const t = h.tokenCalls()[0];
        expect(t.url).toBe('https://demo.myshopify.com/admin/oauth/access_token');
        const params = new URLSearchParams(String(t.init.body));
        expect(params.get('client_id')).toBe('cid');
        expect(params.get('client_secret')).toBe(SECRET);
        expect(params.get('grant_type')).toBe('client_credentials');
    });

    it('caches the token across calls', async () => {
        const h = harness([adjustOk(), adjustOk()]);
        await h.client.adjustAvailable(adjustArgs);
        await h.client.adjustAvailable(adjustArgs);
        expect(h.tokenCalls()).toHaveLength(1);
    });

    it('401 on the token endpoint is definitive and does not leak the secret', async () => {
        const h = harness([], [new Response(`bad ${SECRET}`, { status: 401 })]);
        const err = await h.client.adjustAvailable(adjustArgs).catch((e) => e);
        expect(err).toBeInstanceOf(ShopifyDefinitiveError);
        expect(String(err.message)).not.toContain(SECRET);
        expect(h.gqlCalls()).toHaveLength(0);
    });

    it('a failed token request message never contains the secret or token', async () => {
        const h = harness([], [new Response(`oops ${SECRET} ${TOKEN}`, { status: 400 })]);
        const err = await h.client.adjustAvailable(adjustArgs).catch((e) => e);
        expect(err).toBeInstanceOf(ShopifyDefinitiveError);
        expect(err.message).not.toContain(SECRET);
        expect(err.message).not.toContain(TOKEN);
    });

    it('token endpoint fetch rejection hides the secret too', async () => {
        const h = harness([], [new Error(`connect failed for ${SECRET}`)]);
        const err = await h.client.adjustAvailable(adjustArgs).catch((e) => e);
        expect(err).toBeInstanceOf(ShopifyUnknownOutcomeError);
        expect(err.message).not.toContain(SECRET);
    });
});

describe('adjustAvailable', () => {
    it('sends the idempotent adjust request', async () => {
        const h = harness([adjustOk()]);
        await h.client.adjustAvailable(adjustArgs);
        const g = h.gqlCalls()[0];
        expect(g.url.endsWith('/admin/api/2026-10/graphql.json')).toBe(true);
        const body = String(g.init.body);
        expect(body).toContain('@idempotent(key: $idempotencyKey)');
        expect(body).toContain('"changeFromQuantity":null');
        expect(body).toContain('"delta":-2');
        expect(body).toContain('gid://shopify/InventoryItem/123');
        expect(body).toContain('gid://shopify/Location/456');
        expect(body).toContain('gid://ravenpos/ShopifyOutbox/key-abc');
        expect(body).toContain('"name":"available"');
        expect(body).toContain('"reason":"correction"');
        expect((g.init.headers as Record<string, string>)['X-Shopify-Access-Token']).toBe(TOKEN);
    });

    it('on 401 refreshes the token once and repeats the call', async () => {
        const h = harness([new Response('', { status: 401 }), adjustOk()]);
        await expect(h.client.adjustAvailable(adjustArgs)).resolves.toBeUndefined();
        expect(h.tokenCalls()).toHaveLength(2);
        expect(h.gqlCalls()).toHaveLength(2);
    });

    it('a second 401 after refreshing is definitive', async () => {
        const h = harness([new Response('', { status: 401 }), new Response('', { status: 401 })]);
        const err = await h.client.adjustAvailable(adjustArgs).catch((e) => e);
        expect(err).toBeInstanceOf(ShopifyDefinitiveError);
        expect(h.tokenCalls()).toHaveLength(2);
        expect(h.gqlCalls()).toHaveLength(2);
    });

    it('HTTP 429 is retryable', async () => {
        const h = harness([new Response('', { status: 429 })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyRetryableError);
    });

    it('THROTTLED body is retryable', async () => {
        const h = harness([json({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyRetryableError);
    });

    it('IDEMPOTENCY_CONCURRENT_REQUEST userError is retryable', async () => {
        const h = harness([json({ data: { inventoryAdjustQuantities: { userErrors: [{ code: 'IDEMPOTENCY_CONCURRENT_REQUEST', message: 'x' }] } } })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyRetryableError);
    });

    it('other userErrors are definitive', async () => {
        const h = harness([json({ data: { inventoryAdjustQuantities: { userErrors: [{ code: 'INVALID_QUANTITY_NEGATIVE', message: 'no' }] } } })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyDefinitiveError);
    });

    it('other 4xx is definitive', async () => {
        const h = harness([new Response('', { status: 404 })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyDefinitiveError);
    });

    it('fetch rejection is unknown outcome', async () => {
        const h = harness([new TypeError('network down')]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyUnknownOutcomeError);
    });

    it('HTTP 502 is unknown outcome', async () => {
        const h = harness([new Response('bad gateway', { status: 502 })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyUnknownOutcomeError);
    });

    it('a non-JSON 200 body is unknown outcome', async () => {
        const h = harness([new Response('<html>', { status: 200 })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyUnknownOutcomeError);
    });

    it('an AbortError rejection is unknown outcome', async () => {
        const h = harness([new DOMException('The operation was aborted', 'AbortError')]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyUnknownOutcomeError);
    });

    it('aborts a hung request after 15 seconds and reports unknown outcome', async () => {
        vi.useFakeTimers();
        const hang: Step = (call) =>
            new Promise<Response>((_resolve, reject) => {
                (call.init.signal as AbortSignal).addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            });
        const h = harness([hang]);
        const settled = h.client.adjustAvailable(adjustArgs).catch((e) => e);
        await vi.advanceTimersByTimeAsync(14_999);
        let done = false;
        void settled.then(() => (done = true));
        await vi.advanceTimersByTimeAsync(0);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(2);
        expect(await settled).toBeInstanceOf(ShopifyUnknownOutcomeError);
    });

    it('top-level GraphQL errors (HTTP 200) are definitive', async () => {
        const h = harness([json({ errors: [{ message: 'Field does not exist', extensions: { code: 'undefinedField' } }] })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyDefinitiveError);
    });

    it('INTERNAL_SERVER_ERROR on InventoryAdjust is unknown outcome', async () => {
        const h = harness([json({ errors: [{ message: 'Internal error', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] })]);
        await expect(h.client.adjustAvailable(adjustArgs)).rejects.toBeInstanceOf(ShopifyUnknownOutcomeError);
    });

    it('INTERNAL_SERVER_ERROR on a read query stays definitive', async () => {
        const h = harness([json({ errors: [{ message: 'Internal error', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] })]);
        await expect(h.client.listLocations()).rejects.toBeInstanceOf(ShopifyDefinitiveError);
    });

    it('rejects a zero or fractional delta without any request', async () => {
        const h = harness([]);
        await expect(h.client.adjustAvailable({ ...adjustArgs, delta: 0 })).rejects.toThrow();
        await expect(h.client.adjustAvailable({ ...adjustArgs, delta: 1.5 })).rejects.toThrow();
        expect(h.calls).toHaveLength(0);
    });
});

describe('assertScopes', () => {
    const scopes = (...handles: string[]) => json({ data: { currentAppInstallation: { accessScopes: handles.map((handle) => ({ handle })) } } });

    it('resolves for exactly the four allowed scopes, in any order', async () => {
        const h = harness([scopes('read_locations', 'write_inventory', 'read_inventory', 'read_products')]);
        await expect(h.client.assertScopes()).resolves.toBeUndefined();
    });

    it('rejects ShopifyScopeError when write_products is also granted', async () => {
        const h = harness([scopes('read_products', 'read_inventory', 'write_inventory', 'read_locations', 'write_products')]);
        await expect(h.client.assertScopes()).rejects.toBeInstanceOf(ShopifyScopeError);
    });

    it('rejects ShopifyScopeError when one is missing', async () => {
        const h = harness([scopes('read_products', 'read_inventory', 'write_inventory')]);
        await expect(h.client.assertScopes()).rejects.toBeInstanceOf(ShopifyScopeError);
    });
});

describe('listLocations', () => {
    it('returns numeric ids and names', async () => {
        const h = harness([json({ data: { locations: { nodes: [{ id: 'gid://shopify/Location/9', name: 'Shop' }] } } })]);
        await expect(h.client.listLocations()).resolves.toEqual([{ id: '9', name: 'Shop' }]);
    });
});

describe('listVariants', () => {
    const variant = (n: number, extra: Record<string, unknown> = {}) => ({
        id: `gid://shopify/ProductVariant/${n}`,
        barcode: `BC${n}`,
        sku: `SKU${n}`,
        displayName: `Item ${n}`,
        product: { id: `gid://shopify/Product/${n}0` },
        inventoryItem: {
            id: `gid://shopify/InventoryItem/${n}00`,
            tracked: true,
            inventoryLevel: { updatedAt: '2026-12-01T00:00:00Z', quantities: [{ quantity: n }] },
        },
        ...extra,
    });

    it('follows pageInfo.hasNextPage across pages and maps untracked variants', async () => {
        const untracked = variant(2, {
            barcode: null,
            sku: null,
            inventoryItem: { id: 'gid://shopify/InventoryItem/200', tracked: false, inventoryLevel: null },
        });
        const h = harness([
            json({ data: { productVariants: { nodes: [variant(1)], pageInfo: { hasNextPage: true, endCursor: 'CUR1' } } } }),
            json({ data: { productVariants: { nodes: [untracked], pageInfo: { hasNextPage: false, endCursor: null } } } }),
        ]);
        const rows = await h.client.listVariants('456');
        expect(rows).toEqual([
            { productId: '10', variantId: '1', inventoryItemId: '100', barcode: 'BC1', sku: 'SKU1', title: 'Item 1', tracked: true, available: 1, levelUpdatedAt: '2026-12-01T00:00:00Z' },
            { productId: '20', variantId: '2', inventoryItemId: '200', barcode: null, sku: null, title: 'Item 2', tracked: false, available: null, levelUpdatedAt: null },
        ]);
        const gql = h.gqlCalls();
        expect(gql).toHaveLength(2);
        const first = JSON.parse(String(gql[0].init.body));
        const second = JSON.parse(String(gql[1].init.body));
        expect(first.variables).toMatchObject({ first: 100, after: null, locationId: 'gid://shopify/Location/456' });
        expect(second.variables.after).toBe('CUR1');
    });
});

describe('getInventoryLevel', () => {
    it('returns available and updatedAt', async () => {
        const h = harness([json({ data: { inventoryItem: { id: 'x', inventoryLevel: { updatedAt: 'T', quantities: [{ quantity: 4 }] } } } })]);
        await expect(h.client.getInventoryLevel('123', '456')).resolves.toEqual({ available: 4, updatedAt: 'T' });
    });

    it('returns null when the inventory item does not exist', async () => {
        const h = harness([json({ data: { inventoryItem: null } })]);
        await expect(h.client.getInventoryLevel('123', '456')).resolves.toBeNull();
    });

    it('returns null when there is no level at that location', async () => {
        const h = harness([json({ data: { inventoryItem: { id: 'x', inventoryLevel: null } } })]);
        await expect(h.client.getInventoryLevel('123', '456')).resolves.toBeNull();
    });

    it('returns null when the level has no available quantity entry', async () => {
        const h = harness([json({ data: { inventoryItem: { id: 'x', inventoryLevel: { updatedAt: 'T', quantities: [] } } } })]);
        await expect(h.client.getInventoryLevel('123', '456')).resolves.toBeNull();
    });
});

describe('webhooks', () => {
    it('lists subscriptions with numeric ids', async () => {
        const h = harness([
            json({
                data: {
                    webhookSubscriptions: {
                        nodes: [{ id: 'gid://shopify/WebhookSubscription/5', topic: 'INVENTORY_LEVELS_UPDATE', endpoint: { __typename: 'WebhookHttpEndpoint', callbackUrl: 'https://x/y' } }],
                    },
                },
            }),
        ]);
        await expect(h.client.listWebhookSubscriptions()).resolves.toEqual([{ id: '5', topic: 'INVENTORY_LEVELS_UPDATE', callbackUrl: 'https://x/y' }]);
    });

    it('creates an INVENTORY_LEVELS_UPDATE webhook and returns the numeric id', async () => {
        const h = harness([json({ data: { webhookSubscriptionCreate: { webhookSubscription: { id: 'gid://shopify/WebhookSubscription/77' }, userErrors: [] } } })]);
        await expect(h.client.createInventoryWebhook('https://cb')).resolves.toBe('77');
        const body = JSON.parse(String(h.gqlCalls()[0].init.body));
        expect(body.variables.topic).toBe('INVENTORY_LEVELS_UPDATE');
        expect(body.variables.webhookSubscription.callbackUrl).toBe('https://cb');
    });

    it('create surfaces userErrors as definitive', async () => {
        const h = harness([json({ data: { webhookSubscriptionCreate: { webhookSubscription: null, userErrors: [{ message: 'taken' }] } } })]);
        await expect(h.client.createInventoryWebhook('https://cb')).rejects.toBeInstanceOf(ShopifyDefinitiveError);
    });

    it('deletes a webhook by gid', async () => {
        const h = harness([json({ data: { webhookSubscriptionDelete: { deletedWebhookSubscriptionId: 'gid://shopify/WebhookSubscription/5', userErrors: [] } } })]);
        await expect(h.client.deleteWebhook('5')).resolves.toBeUndefined();
        expect(String(h.gqlCalls()[0].init.body)).toContain('gid://shopify/WebhookSubscription/5');
    });
});

describe('operation allow-list', () => {
    it('rejects ProductDelete before any network call', async () => {
        const h = harness([]);
        await expect(
            __runForTest(h.deps, 'ProductDelete', 'mutation ProductDelete($id: ID!) { x }', { id: '1' }),
        ).rejects.toThrow('Shopify operation not allowed');
        expect(h.calls).toHaveLength(0);
    });
});
