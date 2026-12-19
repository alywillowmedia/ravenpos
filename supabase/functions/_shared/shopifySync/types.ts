export const SHOPIFY_API_VERSION = '2026-10';

/** The one consignor (Alywillow) this sync may ever touch; mirrors the CHECK on shopify_config. */
export const ALYWILLOW_CONSIGNOR_ID = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8';

/** A Shopify store handle: it is interpolated into a host name, so nothing else may reach the client. Mirrors the CHECK on shopify_config.store_name. */
export const STORE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,59}$/;

/**
 * What an admin typed (a bare handle, a store host name, or a full https address) reduced to a handle:
 * trim, lower-case, drop a leading http(s)://, everything from the first '/', and the Shopify store host suffix.
 * The result may still be invalid; STORE_NAME_PATTERN decides. Mirrors shopify_normalize_store_name in SQL.
 */
export function normalizeStoreName(input: string): string {
    return input
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '')
        .replace(/\.myshopify\.com$/, '');
}

export const ALLOWED_SCOPES = ['read_products', 'read_inventory', 'write_inventory', 'read_locations'] as const;

export const ALLOWED_OPERATIONS = [
    'AccessScopes',
    'Locations',
    'Variants',
    'InventoryLevel',
    'WebhookSubscriptions',
    'InventoryAdjust',
    'WebhookCreate',
] as const;

export type ShopifyVariantRow = {
    productId: string;
    variantId: string;
    inventoryItemId: string;
    barcode: string | null;
    sku: string | null;
    title: string;
    tracked: boolean;
    available: number | null;
    levelUpdatedAt: string | null;
    pack: { componentInventoryItemId: string; quantity: number } | null;
    multiComponent: boolean;
    // True exactly when Shopify says requiresComponents, even if the components are missing or malformed.
    isBundle: boolean;
};

export type InventoryLevel = { available: number; updatedAt: string };

// Every error class optionally carries the first userError / extensions code so callers can log it.

/** Throttled, HTTP 429, a concurrent idempotent request, or SERVICE_UNAVAILABLE: safe to retry later. */
export class ShopifyRetryableError extends Error {
    readonly code?: string;
    constructor(message: string, code?: string) {
        super(message);
        this.code = code;
    }
}
/** userErrors, bad credentials, or a 4xx other than 429: retrying will not help. */
export class ShopifyDefinitiveError extends Error {
    readonly code?: string;
    constructor(message: string, code?: string) {
        super(message);
        this.code = code;
    }
}
/** Network error, timeout, 5xx or unparseable body: the change may or may not have applied. */
export class ShopifyUnknownOutcomeError extends Error {
    readonly code?: string;
    constructor(message: string, code?: string) {
        super(message);
        this.code = code;
    }
}
/** Granted scopes differ from ALLOWED_SCOPES. */
export class ShopifyScopeError extends Error {
    readonly code?: string;
    constructor(message: string, code?: string) {
        super(message);
        this.code = code;
    }
}
/** Idempotency key problem (previous attempt failed, or key reused with different parameters): needs manual review. */
export class ShopifyIdempotencyError extends Error {
    readonly code: string;
    constructor(message: string, code: string) {
        super(message);
        this.code = code;
    }
}

export type AllowedOperation = (typeof ALLOWED_OPERATIONS)[number];

export type SyncConfig = {
    storeName: string;
    locationId: string;
    consignorId: string;
    syncPaused: boolean;
    webhookSubscriptionId: string | null;
};

/** Filters for SyncDb.select; every present entry must hold (AND). Values are passed as query parameters. */
export type SelectQuery = {
    eq?: Record<string, unknown>;
    /** column IN (values) */
    in?: Record<string, unknown[]>;
    /** column >= value */
    gte?: Record<string, string>;
    /** column < value */
    lt?: Record<string, string>;
    /** Ascending order column; defaults to `id`. Needed for stable paging. */
    order?: string;
};

/** Database access injected into the worker and alert modules (service role in production). */
export type SyncDb = {
    rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T>;
    insert(table: string, row: Record<string, unknown>): Promise<void>;
    /** Updates rows matching every `match` column (equality; a null value matches IS NULL). */
    update(table: string, match: Record<string, unknown>, values: Record<string, unknown>): Promise<void>;
    /** Returns the first row matching every `match` column, or null. */
    selectOne<T>(table: string, match: Record<string, unknown>, columns: string): Promise<T | null>;
    /** Returns every row matching the query (paged internally), ordered by `query.order` (default `id`). */
    select<T>(table: string, query: SelectQuery, columns: string): Promise<T[]>;
    getConfig(): Promise<SyncConfig | null>;
};

/** Error from a database call; `code` is the Postgres SQLSTATE when known (e.g. SHV01 = outbox row voided). */
export class SyncDbError extends Error {
    readonly code?: string;
    /** The database's own message, without the "<call> failed:" prefix (for P0001 errors written for the admin). */
    readonly detail?: string;
    constructor(message: string, code?: string, detail?: string) {
        super(message);
        this.code = code;
        this.detail = detail;
    }
}

/** Builds a SyncDbError. A P0001 error is written for the admin, so only the database's own message is kept. */
export function syncDbErrorFrom(prefix: string, error: { message: string; code?: string }): SyncDbError {
    const message = error.code === 'P0001' ? error.message : `${prefix}: ${error.message}`;
    return new SyncDbError(message, error.code, error.message);
}

export const MAX_IN_LIST = 100;

/** Callers chunk their id lists; a long `in` list would overflow the request URL. */
export function assertInLimit(query: SelectQuery): void {
    for (const [column, values] of Object.entries(query.in ?? {})) {
        if (values.length > MAX_IN_LIST) throw new Error(`select: in-list for ${column} is longer than ${MAX_IN_LIST}`);
    }
}

/** A row handed out by claim_shopify_outbox. */
export type OutboxRow = {
    id: string;
    item_id: string | null;
    shopify_inventory_item_id: string;
    delta: number;
    claimed_at: string | null;
    attempts: number;
    reason: string | null;
};
