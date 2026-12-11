/**
 * What the public pages treat as in stock, as a PostgREST `or` filter: a count above zero, or a synced item
 * that Shopify sells without counting (its count is Shopify's stored number and may be zero or below).
 *
 * The database's public read rules apply the same test (migration 20261210135000_shopify_tracked_flag.sql),
 * so this filter and those rules must change together. `shopify_tracked` is only ever set on linked items of
 * the synced vendor, so other vendors' items are still shown on their count alone.
 */
export const PUBLIC_IN_STOCK_FILTER = 'quantity.gt.0,and(sync_enabled.is.true,shopify_tracked.is.false)';
