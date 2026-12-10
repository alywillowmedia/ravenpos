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

/** Throttled, HTTP 429, or a concurrent idempotent request: safe to retry later. */
export class ShopifyRetryableError extends Error {}
/** userErrors, bad credentials, or a 4xx other than 429: retrying will not help. */
export class ShopifyDefinitiveError extends Error {}
/** Network error, timeout, 5xx or unparseable body: the change may or may not have applied. */
export class ShopifyUnknownOutcomeError extends Error {}
/** Granted scopes differ from ALLOWED_SCOPES. */
export class ShopifyScopeError extends Error {}
