// Compile-time guard: the sync fields are not part of an item insert/update payload.
// Each line must fail to type-check; `tsc` fails (unused @ts-expect-error) if one starts to compile.
import type { ItemInput } from './index';

// @ts-expect-error sync_enabled is written only by the sync
export const noSyncEnabled: Partial<ItemInput> = { sync_enabled: true };
// @ts-expect-error shopify_product_id is written only by the sync
export const noProductId: Partial<ItemInput> = { shopify_product_id: 'x' };
// @ts-expect-error shopify_variant_id is written only by the sync
export const noVariantId: Partial<ItemInput> = { shopify_variant_id: 'x' };
// @ts-expect-error shopify_inventory_item_id is written only by the sync
export const noInventoryItemId: Partial<ItemInput> = { shopify_inventory_item_id: 'x' };
// @ts-expect-error shopify_available is written only by the sync
export const noAvailable: Partial<ItemInput> = { shopify_available: 1 };
// @ts-expect-error shopify_level_updated_at is written only by the sync
export const noLevelUpdatedAt: Partial<ItemInput> = { shopify_level_updated_at: 'x' };
// @ts-expect-error shopify_tracked is written only by the sync
export const noTracked: Partial<ItemInput> = { shopify_tracked: false };
// @ts-expect-error pack_of_item_id is written only by the sync
export const noPackOf: Partial<ItemInput> = { pack_of_item_id: 'x' };
// @ts-expect-error pack_size is written only by the sync
export const noPackSize: Partial<ItemInput> = { pack_size: 12 };
