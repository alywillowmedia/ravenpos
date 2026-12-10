export const SHOPIFY_API_VERSION = '2026-10';

export const ALLOWED_SCOPES = ['read_products', 'read_inventory', 'write_inventory', 'read_locations'] as const;

export const ALLOWED_OPERATIONS = [
    'AccessScopes',
    'Locations',
    'Variants',
    'InventoryLevel',
    'WebhookSubscriptions',
    'InventoryAdjust',
    'WebhookCreate',
    'WebhookDelete',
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
