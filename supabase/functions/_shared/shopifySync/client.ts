import {
    ALLOWED_OPERATIONS,
    ALLOWED_SCOPES,
    SHOPIFY_API_VERSION,
    ShopifyDefinitiveError,
    ShopifyIdempotencyError,
    ShopifyRetryableError,
    ShopifyScopeError,
    ShopifyUnknownOutcomeError,
    STORE_NAME_PATTERN,
    type AllowedOperation,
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
    /** Waits between page retries; defaults to a setTimeout-based sleep. */
    sleep?: (ms: number) => Promise<void>;
};

export interface ShopifyClient {
    assertScopes(): Promise<void>;
    listLocations(): Promise<{ id: string; name: string }[]>;
    listVariants(locationId: string): Promise<ShopifyVariantRow[]>;
    getInventoryLevel(inventoryItemId: string, locationId: string): Promise<InventoryLevel | null>;
    adjustAvailable(a: { inventoryItemId: string; locationId: string; delta: number; idempotencyKey: string }): Promise<void>;
    listWebhookSubscriptions(): Promise<{ id: string; topic: string; callbackUrl: string }[]>;
    createInventoryWebhook(callbackUrl: string): Promise<string>;
}

const REQUEST_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 200;
const MAX_PAGE_RETRIES = 3;
const PAGE_RETRY_BASE_MS = 2000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type GqlError = { message?: string; extensions?: { code?: string } };
type UserError = { code?: string | null; field?: string[] | null; message?: string };

// The only GraphQL documents this module can send, keyed by operation name.
// No function in this module accepts query text from a caller.
const DOCUMENTS: Readonly<Record<AllowedOperation, string>> = {
    AccessScopes: `query AccessScopes { currentAppInstallation { accessScopes { handle } } }`,

    Locations: `query Locations($first: Int!, $after: String) {
  locations(first: $first, after: $after) {
    nodes { id name }
    pageInfo { hasNextPage endCursor }
  }
}`,

    Variants: `query Variants($first: Int!, $after: String, $locationId: ID!) {
  productVariants(first: $first, after: $after) {
    nodes {
      id
      barcode
      sku
      displayName
      product { id }
      requiresComponents
      productVariantComponents(first: 2) {
        nodes { quantity productVariant { inventoryItem { id } } }
      }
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
}`,

    InventoryLevel: `query InventoryLevel($inventoryItemId: ID!, $locationId: ID!) {
  inventoryItem(id: $inventoryItemId) {
    id
    inventoryLevel(locationId: $locationId) {
      updatedAt
      quantities(names: ["available"]) { quantity }
    }
  }
}`,

    WebhookSubscriptions: `query WebhookSubscriptions($first: Int!, $after: String) {
  webhookSubscriptions(first: $first, after: $after) {
    nodes { id topic uri }
    pageInfo { hasNextPage endCursor }
  }
}`,

    InventoryAdjust: `mutation InventoryAdjust($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    userErrors { code field message }
  }
}`,

    WebhookCreate: `mutation WebhookCreate($uri: String!) {
  webhookSubscriptionCreate(topic: INVENTORY_LEVELS_UPDATE, webhookSubscription: { uri: $uri, format: JSON }) {
    webhookSubscription { id }
    userErrors { field message }
  }
}`,
};

/** Test hook: read-only description of each document (key, kind, declared operation names). Cannot run anything. */
export function __operationNamesForTest(): { key: string; kind: string; name: string; topLevelBlocks: number }[] {
    return Object.entries(DOCUMENTS).map(([key, doc]) => {
        const head = /^\s*(\w+)\s+(\w+)/.exec(doc);
        // Count top-level { } blocks: more than one means more than one operation in the document.
        let depth = 0;
        let topLevelBlocks = 0;
        for (const ch of doc) {
            if (ch === '{') depth++;
            if (ch === '}' && --depth === 0) topLevelBlocks++;
        }
        return { key, kind: head?.[1] ?? '', name: head?.[2] ?? '', topLevelBlocks };
    });
}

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
    const codes = userErrors.map((e) => e.code);
    const first = userErrors[0].code ?? undefined;
    const idem = codes.find((c) => c === 'IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED' || c === 'IDEMPOTENCY_KEY_PARAMETER_MISMATCH');
    if (idem) throw new ShopifyIdempotencyError(`Shopify idempotency problem: ${summary}`, idem);
    const transient = codes.find((c) => c === 'IDEMPOTENCY_CONCURRENT_REQUEST' || c === 'SERVICE_UNAVAILABLE');
    if (transient) throw new ShopifyRetryableError(`Shopify transient condition: ${summary}`, transient);
    throw new ShopifyDefinitiveError(`Shopify rejected the request: ${summary}`, first);
}

function requirePayload(data: Json, key: string): Json {
    const payload = data?.[key];
    if (payload === null || payload === undefined) {
        throw new ShopifyUnknownOutcomeError(`Shopify returned no ${key} payload`);
    }
    return payload;
}

/** Throws (before any request) unless the name is a plain store handle; it ends up in a host name. */
function assertStoreName(storeName: string): string {
    if (typeof storeName !== 'string' || !STORE_NAME_PATTERN.test(storeName)) {
        throw new ShopifyDefinitiveError('Invalid Shopify store name');
    }
    return storeName;
}

/** The shop's canonical host name, for comparing against the webhook shop-domain header. */
export function shopDomain(storeName: string): string {
    return `${assertStoreName(storeName)}.myshopify.com`;
}

type Runner = (operationName: string, variables: Record<string, unknown>) => Promise<Json>;

function isClassified(e: unknown): boolean {
    return (
        e instanceof ShopifyRetryableError ||
        e instanceof ShopifyDefinitiveError ||
        e instanceof ShopifyUnknownOutcomeError ||
        e instanceof ShopifyIdempotencyError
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
        if (status === 429) throw new ShopifyRetryableError(`${what} rate limited (429)`, '429');
        if (status >= 500) throw new ShopifyUnknownOutcomeError(`${what} server error (${status})`, String(status));
        throw new ShopifyDefinitiveError(`${what} rejected (${status})`, String(status));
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
                if (res.status === 401) throw new ShopifyDefinitiveError('Shopify token request unauthorized (401): check client credentials', '401');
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

    return async function run(operationName, variables) {
        if (!(ALLOWED_OPERATIONS as readonly string[]).includes(operationName)) {
            throw new Error('Shopify operation not allowed');
        }
        const query = DOCUMENTS[operationName as AllowedOperation];
        if (!token) token = await fetchToken();
        let result = await post(operationName, query, variables, token);
        if (result.unauthorized) {
            token = null;
            token = await fetchToken();
            result = await post(operationName, query, variables, token);
            if (result.unauthorized) {
                token = null;
                throw new ShopifyDefinitiveError('Shopify rejected the access token after refresh (401)', '401');
            }
        }
        const json = result.json;
        const errors: GqlError[] | undefined = Array.isArray(json?.errors) ? json.errors : undefined;
        if (errors && errors.length > 0) {
            const summary = errors.map((e) => e.message ?? 'error').join('; ');
            const code = errors.find((e) => e.extensions?.code)?.extensions?.code;
            if (errors.some((e) => e.extensions?.code === 'THROTTLED')) {
                throw new ShopifyRetryableError(`Shopify throttled: ${summary}`, 'THROTTLED');
            }
            if (operationName === 'InventoryAdjust') {
                // The resolver may have run: the change may or may not have been applied.
                if (errors.some((e) => e.extensions?.code === 'INTERNAL_SERVER_ERROR') || json?.data?.inventoryAdjustQuantities != null) {
                    throw new ShopifyUnknownOutcomeError(`Shopify error, outcome unknown: ${summary}`, code);
                }
            }
            throw new ShopifyDefinitiveError(`Shopify GraphQL error: ${summary}`, code);
        }
        if (!json || typeof json !== 'object' || json.data === undefined || json.data === null) {
            throw new ShopifyUnknownOutcomeError('Shopify response had no data');
        }
        return json.data;
    };
}

/** Test hook: runs a named operation (name only, never query text) through the allow-list guard. */
export function __runForTest(deps: ShopifyClientDeps, operationName: string, variables: Record<string, unknown> = {}): Promise<unknown> {
    return makeRunner(deps)(operationName, variables);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createShopifyClient(deps: ShopifyClientDeps): ShopifyClient {
    assertStoreName(deps.storeName);
    const run = makeRunner(deps);
    const sleep = deps.sleep ?? defaultSleep;

    // Retries a read page when throttled: wait 2000ms x attempt, up to 3 retries. Never used for mutations.
    async function runPage(operationName: AllowedOperation, variables: Record<string, unknown>): Promise<Json> {
        for (let attempt = 1; ; attempt++) {
            try {
                return await run(operationName, variables);
            } catch (e) {
                if (!(e instanceof ShopifyRetryableError) || attempt > MAX_PAGE_RETRIES) throw e;
                await sleep(PAGE_RETRY_BASE_MS * attempt);
            }
        }
    }

    // Walks a connection until exhausted; guards against cursors that do not advance.
    async function paginate<T>(
        operationName: AllowedOperation,
        variables: Record<string, unknown>,
        field: string,
        map: (node: Json) => T,
    ): Promise<T[]> {
        const out: T[] = [];
        let after: string | null = null;
        for (let page = 1; ; page++) {
            if (page > MAX_PAGES) throw new ShopifyUnknownOutcomeError('Shopify pagination did not advance');
            const data: Json = await runPage(operationName, { ...variables, first: PAGE_SIZE, after });
            const conn = data?.[field];
            for (const node of conn?.nodes ?? []) out.push(map(node));
            if (!conn?.pageInfo?.hasNextPage) return out;
            const next: string | null | undefined = conn.pageInfo.endCursor;
            if (!next || next === after) throw new ShopifyUnknownOutcomeError('Shopify pagination did not advance');
            after = next;
        }
    }

    return {
        async assertScopes() {
            const data = await run('AccessScopes', {});
            const granted = new Set<string>((data.currentAppInstallation?.accessScopes ?? []).map((s: { handle: string }) => s.handle));
            const allowed = new Set<string>(ALLOWED_SCOPES);
            const extra = [...granted].filter((s) => !allowed.has(s));
            const missing = [...allowed].filter((s) => !granted.has(s));
            if (extra.length || missing.length) {
                throw new ShopifyScopeError(`Shopify scopes mismatch. Unexpected: [${extra.join(', ')}]. Missing: [${missing.join(', ')}]`);
            }
        },

        listLocations() {
            return paginate('Locations', {}, 'locations', (n: { id: string; name: string }) => ({ id: fromGid(n.id), name: n.name }));
        },

        listVariants(locationId) {
            return paginate('Variants', { locationId: toGid('Location', locationId) }, 'productVariants', (v: Json): ShopifyVariantRow => {
                const level = v.inventoryItem?.inventoryLevel;
                const qty = level?.quantities?.[0]?.quantity;
                const components: Json[] = v.requiresComponents === true ? (v.productVariantComponents?.nodes ?? []) : [];
                const only = components.length === 1 ? components[0] : null;
                const componentGid = only?.productVariant?.inventoryItem?.id;
                return {
                    productId: fromGid(v.product.id),
                    variantId: fromGid(v.id),
                    inventoryItemId: fromGid(v.inventoryItem.id),
                    barcode: v.barcode ?? null,
                    sku: v.sku ?? null,
                    title: v.displayName,
                    tracked: v.inventoryItem.tracked === true,
                    available: typeof qty === 'number' ? qty : null,
                    levelUpdatedAt: level?.updatedAt ?? null,
                    pack: only && typeof componentGid === 'string' && typeof only.quantity === 'number'
                        ? { componentInventoryItemId: fromGid(componentGid), quantity: only.quantity }
                        : null,
                    multiComponent: components.length > 1,
                    isBundle: v.requiresComponents === true,
                };
            });
        },

        async getInventoryLevel(inventoryItemId, locationId) {
            const data = await run('InventoryLevel', {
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
            const data = await run('InventoryAdjust', {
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
            throwOnUserErrors(requirePayload(data, 'inventoryAdjustQuantities').userErrors);
        },

        listWebhookSubscriptions() {
            return paginate('WebhookSubscriptions', {}, 'webhookSubscriptions', (n: Json) => ({
                id: fromGid(n.id),
                topic: n.topic as string,
                callbackUrl: (n.uri ?? '') as string,
            }));
        },

        async createInventoryWebhook(callbackUrl) {
            const data = await run('WebhookCreate', { uri: callbackUrl });
            const payload = requirePayload(data, 'webhookSubscriptionCreate');
            throwOnUserErrors(payload.userErrors);
            const id = payload.webhookSubscription?.id;
            if (!id) throw new ShopifyUnknownOutcomeError('Shopify did not return a webhook id');
            return fromGid(id);
        },
    };
}
