-- shopify_linked_item_count must count the same items shopify_reconcile_candidates returns: packs and
-- unsupported bundles are not compared, so they must not be in the "every linked item is missing" total
-- (the wrong-location guard compares the two). Additive and idempotent.
CREATE OR REPLACE FUNCTION public.shopify_linked_item_count()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COUNT(*)::integer
  FROM public.items i
  WHERE i.sync_enabled IS TRUE
    AND i.shopify_inventory_item_id IS NOT NULL
    AND i.consignor_id = public.shopify_sync_consignor_id()
    AND i.pack_of_item_id IS NULL
    AND i.pack_unsupported_reason IS NULL;
$$;

REVOKE ALL ON FUNCTION public.shopify_linked_item_count() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_linked_item_count() TO service_role;
