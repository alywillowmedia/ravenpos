import {
    ALLOWED_OPERATIONS,
    ALLOWED_SCOPES,
    SHOPIFY_API_VERSION,
    ShopifyDefinitiveError,
    ShopifyRetryableError,
    ShopifyScopeError,
    ShopifyUnknownOutcomeError,
    type InventoryLevel,
    type ShopifyVariantRow,
} from './types.ts';

// The single module through which every Shopify call goes. Operations are
// restricted to ALLOWED_OPERATIONS; nothing here can remove or edit products.

export type ShopifyClientDeps = {
    storeName: string;
    clientId: string;
    clientSecret: string;
    fetch: typeof fetch;
};

export interface ShopifyClient {
    assertScopes(): Promise<void>;
    listLocations(): Promise<{ id: string; name: string }[]>;
    listVariants(locationId: string): Promise<ShopifyVariantRow[]>;
    getInventoryLevel(inventoryItemId: string, locationId: string): Promise<InventoryLevel | null>;
    adjustAvailable(a: { inventoryItemId: string; locationId: string; delta: number; idempotencyKey: string }): Promise<void>;
    listWebhookSubscriptions(): Promise<{ id: string; topic: string; callbackUrl: string }[]>;
    createInventoryWebhook(callbackUrl: string): Promise<string>;
    deleteWebhook(id: string): Promise<void>;
}

const REQUEST_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type GqlError = { message?: string; extensions?: { code?: string } };
type UserError = { code?: string | null; field?: string[] | null; message?: string };

const Q_ACCESS_SCOPES = `query AccessScopes { currentAppInstallation { accessScopes { handle } } }`;

const Q_LOCATIONS = `query Locations { locations(first: 250) { nodes { id name } } }`;

const Q_VARIANTS = `query Variants($first: Int!, $after: String, $locationId: ID!) {
  productVariants(first: $first, after: $after) {
    nodes {
      id
      barcode
      sku
      displayName
      product { id }
      inventoryItem {
        id
        tracked
        inventoryLevel(locationId: $locationId) {
          updatedAt
          quantities(names: ["available"]) { quantity }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

const Q_INVENTORY_LEVEL = `query InventoryLevel($inventoryItemId: ID!, $locationId: ID!) {
  inventoryItem(id: $inventoryItemId) {
    id
    inventoryLevel(locationId: $locationId) {
      updatedAt
      quantities(names: ["available"]) { quantity }
    }
  }
}`;

const Q_WEBHOOK_SUBSCRIPTIONS = `query WebhookSubscriptions {
  webhookSubscriptions(first: 100) {
    nodes {
      id
      topic
      endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } }
    }
  }
}`;

const M_INVENTORY_ADJUST = `mutation InventoryAdjust($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    userErrors { code field message }
  }
}`;

const M_WEBHOOK_CREATE = `mutation WebhookCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
    webhookSubscription { id }
    userErrors { field message }
  }
}`;

const M_WEBHOOK_DELETE = `mutation WebhookDelete($id: ID!) {
  webhookSubscriptionDelete(id: $id) {
    deletedWebhookSubscriptionId
    userErrors { field message }
  }
}`;

function toGid(kind: string, id: string): string {
    if (!/^\d+$/.test(id)) throw new Error(`Invalid Shopify ${kind} id`);
    return `gid://shopify/${kind}/${id}`;
}

function fromGid(gid: string): string {
    const idx = gid.lastIndexOf('/');
    return idx === -1 ? gid : gid.slice(idx + 1);
}

function throwOnUserErrors(userErrors: UserError[] | null | undefined): void {
    if (!userErrors || userErrors.length === 0) return;
    const summary = userErrors.map((e) => `${e.code ?? 'ERROR'}: ${e.message ?? ''}`).join('; ');
    if (userErrors.some((e) => e.code === 'IDEMPOTENCY_CONCURRENT_REQUEST')) {
        throw new ShopifyRetryableError(`Shopify idempotent request in progress: ${summary}`);
    }
    throw new ShopifyDefinitiveError(`Shopify rejected the request: ${summary}`);
}

type Runner = (operationName: string, query: string, variables: Record<string, unknown>) => Promise<Json>;

function isClassified(e: unknown): boolean {
    return (
        e instanceof ShopifyRetryableError ||
        e instanceof ShopifyDefinitiveError ||
        e instanceof ShopifyUnknownOutcomeError
    );
}

function makeRunner(deps: ShopifyClientDeps): Runner {
    const base = `https://${deps.storeName}.myshopify.com`;
    let token: string | null = null;

    // Runs one request under a 15s abort timer; the timer covers reading the body too.
    async function timedFetch<T>(url: string, init: RequestInit, readBody: (res: Response) => Promise<T>): Promise<T> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const res = await deps.fetch(url, { ...init, signal: controller.signal });
            return await readBody(res);
        } catch (e) {
            if (isClassified(e)) throw e;
            // Deliberately drop the original message: it could echo request details.
            throw new ShopifyUnknownOutcomeError('Shopify request failed or timed out');
        } finally {
            clearTimeout(timer);
        }
    }

    function classifyStatus(status: number, what: string): never {
        if (status === 429) throw new ShopifyRetryableError(`${what} rate limited (429)`);
        if (status >= 500) throw new ShopifyUnknownOutcomeError(`${what} server error (${status})`);
        throw new ShopifyDefinitiveError(`${what} rejected (${status})`);
    }

    function fetchToken(): Promise<string> {
        const body = new URLSearchParams({
            client_id: deps.clientId,
            client_secret: deps.clientSecret,
            grant_type: 'client_credentials',
        }).toString();
        return timedFetch(
            `${base}/admin/oauth/access_token`,
            { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body },
            async (res) => {
                if (res.status === 401) throw new ShopifyDefinitiveError('Shopify token request unauthorized (401): check client credentials');
                if (!res.ok) classifyStatus(res.status, 'Shopify token request');
                let parsed: Json;
                try {
                    parsed = JSON.parse(await res.text());
                } catch {
                    throw new ShopifyUnknownOutcomeError('Shopify token response was not JSON');
                }
                if (!parsed || typeof parsed.access_token !== 'string' || !parsed.access_token) {
                    throw new ShopifyDefinitiveError('Shopify token response had no access token');
                }
                return parsed.access_token as string;
            },
        );
    }

    type PostResult = { unauthorized: true } | { unauthorized: false; json: Json };

    function post(operationName: string, query: string, variables: Record<string, unknown>, accessToken: string): Promise<PostResult> {
        return timedFetch<PostResult>(
            `${base}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Shopify-Access-Token': accessToken },
                body: JSON.stringify({ query, variables, operationName }),
            },
            async (res) => {
                if (res.status === 401) return { unauthorized: true };
                if (!res.ok) classifyStatus(res.status, 'Shopify request');
                let json: Json;
                try {
                    json = JSON.parse(await res.text());
                } catch {
                    throw new ShopifyUnknownOutcomeError('Shopify response was not JSON');
                }
                return { unauthorized: false, json };
            },
        );
    }

    return async function run(operationName, query, variables) {
        if (!(ALLOWED_OPERATIONS as readonly string[]).includes(operationName)) {
            throw new Error('Shopify operation not allowed');
        }
        if (!token) token = await fetchToken();
        let result = await post(operationName, query, variables, token);
        if (result.unauthorized) {
            token = null;
            token = await fetchToken();
            result = await post(operationName, query, variables, token);
            if (result.unauthorized) {
                token = null;
                throw new ShopifyDefinitiveError('Shopify rejected the access token after refresh (401)');
            }
        }
        const json = result.json;
        const errors: GqlError[] | undefined = Array.isArray(json?.errors) ? json.errors : undefined;
        if (errors && errors.length > 0) {
            const summary = errors.map((e) => e.message ?? 'error').join('; ');
            if (errors.some((e) => e.extensions?.code === 'THROTTLED')) {
                throw new ShopifyRetryableError(`Shopify throttled: ${summary}`);
            }
            if (operationName === 'InventoryAdjust' && errors.some((e) => e.extensions?.code === 'INTERNAL_SERVER_ERROR')) {
                throw new ShopifyUnknownOutcomeError(`Shopify internal error, outcome unknown: ${summary}`);
            }
            throw new ShopifyDefinitiveError(`Shopify GraphQL error: ${summary}`);
        }
        if (!json || typeof json !== 'object' || json.data === undefined || json.data === null) {
            throw new ShopifyUnknownOutcomeError('Shopify response had no data');
        }
        return json.data;
    };
}

/** Test hook: runs an arbitrary operation name through the allow-list guard. */
export function __runForTest(
    deps: ShopifyClientDeps,
    operationName: string,
    query: string,
    variables: Record<string, unknown> = {},
): Promise<unknown> {
    return makeRunner(deps)(operationName, query, variables);
}

export function createShopifyClient(deps: ShopifyClientDeps): ShopifyClient {
    const run = makeRunner(deps);

    return {
        async assertScopes() {
            const data = await run('AccessScopes', Q_ACCESS_SCOPES, {});
            const granted = new Set<string>((data.currentAppInstallation?.accessScopes ?? []).map((s: { handle: string }) => s.handle));
            const allowed = new Set<string>(ALLOWED_SCOPES);
            const extra = [...granted].filter((s) => !allowed.has(s));
            const missing = [...allowed].filter((s) => !granted.has(s));
            if (extra.length || missing.length) {
                throw new ShopifyScopeError(`Shopify scopes mismatch. Unexpected: [${extra.join(', ')}]. Missing: [${missing.join(', ')}]`);
            }
        },

        async listLocations() {
            const data = await run('Locations', Q_LOCATIONS, {});
            return (data.locations?.nodes ?? []).map((n: { id: string; name: string }) => ({ id: fromGid(n.id), name: n.name }));
        },

        async listVariants(locationId) {
            const gidLocation = toGid('Location', locationId);
            const rows: ShopifyVariantRow[] = [];
            let after: string | null = null;
            for (;;) {
                const data: Json = await run('Variants', Q_VARIANTS, { first: PAGE_SIZE, after, locationId: gidLocation });
                const conn = data.productVariants;
                for (const v of conn?.nodes ?? []) {
                    const level = v.inventoryItem?.inventoryLevel;
                    const qty = level?.quantities?.[0]?.quantity;
                    rows.push({
                        productId: fromGid(v.product.id),
                        variantId: fromGid(v.id),
                        inventoryItemId: fromGid(v.inventoryItem.id),
                        barcode: v.barcode ?? null,
                        sku: v.sku ?? null,
                        title: v.displayName,
                        tracked: v.inventoryItem.tracked === true,
                        available: typeof qty === 'number' ? qty : null,
                        levelUpdatedAt: level?.updatedAt ?? null,
                    });
                }
                if (!conn?.pageInfo?.hasNextPage) break;
                after = conn.pageInfo.endCursor;
            }
            return rows;
        },

        async getInventoryLevel(inventoryItemId, locationId) {
            const data = await run('InventoryLevel', Q_INVENTORY_LEVEL, {
                inventoryItemId: toGid('InventoryItem', inventoryItemId),
                locationId: toGid('Location', locationId),
            });
            const level = data.inventoryItem?.inventoryLevel;
            const q = level?.quantities?.[0]?.quantity;
            if (typeof q !== 'number') return null;
            return { available: q, updatedAt: level.updatedAt };
        },

        async adjustAvailable({ inventoryItemId, locationId, delta, idempotencyKey }) {
            if (!Number.isInteger(delta) || delta === 0) throw new Error('Inventory delta must be a non-zero integer');
            if (!idempotencyKey) throw new Error('idempotencyKey is required');
            const data = await run('InventoryAdjust', M_INVENTORY_ADJUST, {
                idempotencyKey,
                input: {
                    name: 'available',
                    reason: 'correction',
                    referenceDocumentUri: `gid://ravenpos/ShopifyOutbox/${idempotencyKey}`,
                    changes: [
                        {
                            delta,
                            inventoryItemId: toGid('InventoryItem', inventoryItemId),
                            locationId: toGid('Location', locationId),
                            changeFromQuantity: null,
                        },
                    ],
                },
            });
            throwOnUserErrors(data.inventoryAdjustQuantities?.userErrors);
        },

        async listWebhookSubscriptions() {
            const data = await run('WebhookSubscriptions', Q_WEBHOOK_SUBSCRIPTIONS, {});
            return (data.webhookSubscriptions?.nodes ?? []).map((n: Json) => ({
                id: fromGid(n.id),
                topic: n.topic,
                callbackUrl: n.endpoint?.callbackUrl ?? '',
            }));
        },

        async createInventoryWebhook(callbackUrl) {
            const data = await run('WebhookCreate', M_WEBHOOK_CREATE, {
                topic: 'INVENTORY_LEVELS_UPDATE',
                webhookSubscription: { callbackUrl, format: 'JSON' },
            });
            const payload = data.webhookSubscriptionCreate;
            throwOnUserErrors(payload?.userErrors);
            const id = payload?.webhookSubscription?.id;
            if (!id) throw new ShopifyDefinitiveError('Shopify did not return a webhook id');
            return fromGid(id);
        },

        async deleteWebhook(id) {
            const data = await run('WebhookDelete', M_WEBHOOK_DELETE, { id: toGid('WebhookSubscription', id) });
            throwOnUserErrors(data.webhookSubscriptionDelete?.userErrors);
        },
    };
}
