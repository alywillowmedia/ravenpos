-- Whether Shopify tracks the quantity of a linked item.
--
-- Shopify is the source of truth for the count of every linked item, tracked there or not
-- (it stores a count either way). Shopify keeps selling an untracked item whatever that count
-- says, so the public pages must not hide one because its count is zero or below. They show an
-- item when quantity > 0, or when it is synced and shopify_tracked IS FALSE.
--
-- NULL for everything that is not a linked item of the sync vendor. Written only by
-- public.shopify_set_tracked_flags (service role): when items are enabled, and by the
-- 15-minute check. Idempotent: safe to re-apply.
--
-- Adding the column and changing the read rules each need a short exclusive lock on items.
-- Rather than queue behind a long transaction (and hold up every register and public page
-- meanwhile), give up after five seconds: the whole file then fails with nothing applied,
-- and can simply be run again.

SET lock_timeout = '5s';

ALTER TABLE public.items ADD COLUMN IF NOT EXISTS shopify_tracked boolean;

COMMENT ON COLUMN public.items.shopify_tracked IS
  'Shopify''s "Track quantity" switch for the linked inventory item, as last read by the sync. NULL when not linked.';

-- ---------------------------------------------------------------------------
-- Client roles may not change it. Latest previous definition:
-- 20261210123000_shopify_sync_rollout_rpcs.sql; unchanged except that shopify_tracked
-- joins the guarded columns in all three places.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.items_shopify_sync_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    -- Legacy flags on another vendor's item (neither side the sync consignor) may always
    -- be cleared (true -> false, value -> NULL); nothing may be set or changed to a value.
    IF TG_OP = 'UPDATE'
       AND OLD.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id()
       AND NEW.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id()
       AND NOT (NEW.sync_enabled IS TRUE AND OLD.sync_enabled IS NOT TRUE)
       AND (NEW.shopify_product_id IS NULL OR NEW.shopify_product_id IS NOT DISTINCT FROM OLD.shopify_product_id)
       AND (NEW.shopify_variant_id IS NULL OR NEW.shopify_variant_id IS NOT DISTINCT FROM OLD.shopify_variant_id)
       AND (NEW.shopify_inventory_item_id IS NULL OR NEW.shopify_inventory_item_id IS NOT DISTINCT FROM OLD.shopify_inventory_item_id)
       AND (NEW.shopify_available IS NULL OR NEW.shopify_available IS NOT DISTINCT FROM OLD.shopify_available)
       AND (NEW.shopify_level_updated_at IS NULL OR NEW.shopify_level_updated_at IS NOT DISTINCT FROM OLD.shopify_level_updated_at)
       AND (NEW.shopify_tracked IS NULL OR NEW.shopify_tracked IS NOT DISTINCT FROM OLD.shopify_tracked) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW.sync_enabled IS TRUE
         OR NEW.shopify_product_id IS NOT NULL
         OR NEW.shopify_variant_id IS NOT NULL
         OR NEW.shopify_inventory_item_id IS NOT NULL
         OR NEW.shopify_available IS NOT NULL
         OR NEW.shopify_level_updated_at IS NOT NULL
         OR NEW.shopify_tracked IS NOT NULL THEN
        RAISE EXCEPTION 'Shopify sync fields can only be changed by the sync'
          USING ERRCODE = 'P0001';
      END IF;
    ELSIF NEW.sync_enabled IS DISTINCT FROM OLD.sync_enabled
       OR NEW.shopify_product_id IS DISTINCT FROM OLD.shopify_product_id
       OR NEW.shopify_variant_id IS DISTINCT FROM OLD.shopify_variant_id
       OR NEW.shopify_inventory_item_id IS DISTINCT FROM OLD.shopify_inventory_item_id
       OR NEW.shopify_available IS DISTINCT FROM OLD.shopify_available
       OR NEW.shopify_level_updated_at IS DISTINCT FROM OLD.shopify_level_updated_at
       OR NEW.shopify_tracked IS DISTINCT FROM OLD.shopify_tracked THEN
      RAISE EXCEPTION 'Shopify sync fields can only be changed by the sync'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.items_shopify_sync_fields_guard() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- No role may give another vendor's item a value. Latest previous definition:
-- 20261210129000_shopify_other_vendor_guard_all_roles.sql; unchanged except that
-- shopify_tracked joins the guarded columns in all three branches.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.items_shopify_sync_other_vendor_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id()
       AND (NEW.shopify_available IS NOT NULL
            OR NEW.shopify_level_updated_at IS NOT NULL
            OR NEW.last_sync_source IS NOT NULL
            OR NEW.last_synced_at IS NOT NULL
            OR NEW.shopify_tracked IS NOT NULL) THEN
      RAISE EXCEPTION 'Shopify sync fields can only be changed by the sync'
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF TG_OP = 'UPDATE'
        AND OLD.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id()
        AND NEW.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id() THEN
    IF (NEW.shopify_available IS NOT NULL AND NEW.shopify_available IS DISTINCT FROM OLD.shopify_available)
       OR (NEW.shopify_level_updated_at IS NOT NULL
           AND NEW.shopify_level_updated_at IS DISTINCT FROM OLD.shopify_level_updated_at)
       OR (NEW.last_sync_source IS NOT NULL AND NEW.last_sync_source IS DISTINCT FROM OLD.last_sync_source)
       OR (NEW.last_synced_at IS NOT NULL AND NEW.last_synced_at IS DISTINCT FROM OLD.last_synced_at)
       OR (NEW.shopify_tracked IS NOT NULL AND NEW.shopify_tracked IS DISTINCT FROM OLD.shopify_tracked) THEN
      RAISE EXCEPTION 'Shopify sync fields can only be changed by the sync'
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF TG_OP = 'UPDATE'
        AND OLD.consignor_id IS NOT DISTINCT FROM public.shopify_sync_consignor_id()
        AND NEW.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id() THEN
    -- An item moved out of the sync vendor takes no sync values with it (they mean nothing
    -- for another vendor, and without this a two-step move would carry them over). Cleared,
    -- not refused, so reassigning an unlinked item keeps working; a value set in the same
    -- statement does not survive either. Linked / sync-on items are refused by the link guard.
    NEW.shopify_available := NULL;
    NEW.shopify_level_updated_at := NULL;
    NEW.last_sync_source := NULL;
    NEW.last_synced_at := NULL;
    NEW.shopify_tracked := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.items_shopify_sync_other_vendor_guard() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Record Shopify's "Track quantity" switch for linked items of the sync vendor.
-- p_flags: [{"inventory_item_id": text, "tracked": boolean}]. Entries without both values
-- are ignored, and so are inventory items no item of the sync vendor is linked to. Touches
-- only rows whose flag actually changes; on those the items_updated_at trigger also moves
-- updated_at, and nothing else changes. Returns the rows changed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_set_tracked_flags(p_flags jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_changed integer;
BEGIN
  IF p_flags IS NULL OR jsonb_typeof(p_flags) <> 'array' THEN
    RAISE EXCEPTION 'p_flags must be a JSON array' USING ERRCODE = '22023';
  END IF;

  WITH flags AS (
    SELECT DISTINCT ON (e->>'inventory_item_id')
           e->>'inventory_item_id' AS inventory_item_id,
           (e->>'tracked')::boolean AS tracked
    FROM jsonb_array_elements(p_flags) AS e
    WHERE jsonb_typeof(e) = 'object'
      AND COALESCE(e->>'inventory_item_id', '') <> ''
      AND jsonb_typeof(e->'tracked') = 'boolean'
    -- Should one inventory item ever be listed twice, "tracked" wins: the stricter rule on the public pages.
    ORDER BY e->>'inventory_item_id', (e->>'tracked')::boolean DESC
  )
  UPDATE public.items i
     SET shopify_tracked = f.tracked
    FROM flags f
   WHERE i.shopify_inventory_item_id = f.inventory_item_id
     AND i.consignor_id = public.shopify_sync_consignor_id()
     AND i.shopify_tracked IS DISTINCT FROM f.tracked;

  GET DIAGNOSTICS v_changed = ROW_COUNT;
  RETURN v_changed;
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_set_tracked_flags(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_set_tracked_flags(jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- Public read rules. The policies that let the public (and signed-in visitors) see listed,
-- in-stock items filter on quantity > 0. For those, "in stock" becomes: quantity > 0, or a
-- synced item that Shopify does not track. shopify_tracked is never non-NULL on another
-- vendor's item (guard above), so nothing changes for other vendors.
--
-- Two of the three policies were created outside the migration history, so their exact text
-- on a given database is not known here. Every read policy on items that tests both
-- (quantity > 0) and (is_listed = true) is rewritten, whatever else it says. A read policy
-- that filters on quantity > 0 in any other shape stops the migration with an error and
-- nothing applied, so it is looked at by a person rather than silently left hiding items.
-- Re-running changes nothing.
--
-- To undo: ALTER POLICY each one back to its previous text (the column can stay; unused, it
-- changes nothing). Do not DROP the column: these policies depend on it.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  v_in_stock constant text := '(quantity > 0)';
  v_visible constant text := '((quantity > 0) OR ((sync_enabled IS TRUE) AND (shopify_tracked IS FALSE)))';
  v_rewritten integer := 0;
BEGIN
  FOR r IN
    SELECT p.polname, pg_get_expr(p.polqual, p.polrelid) AS expr
    FROM pg_policy p
    WHERE p.polrelid = 'public.items'::regclass
      AND p.polcmd = 'r'
      AND pg_get_expr(p.polqual, p.polrelid) LIKE '%quantity > 0%'
      AND pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%shopify_tracked%'
    ORDER BY p.polname
  LOOP
    IF position(v_in_stock IN r.expr) > 0 AND position('(is_listed = true)' IN r.expr) > 0 THEN
      EXECUTE format('ALTER POLICY %I ON public.items USING (%s)', r.polname, replace(r.expr, v_in_stock, v_visible));
      v_rewritten := v_rewritten + 1;
      RAISE NOTICE 'Read policy "%" on public.items now also shows synced items Shopify does not track. Before: %', r.polname, r.expr;
    ELSE
      RAISE EXCEPTION 'Read policy "%" on public.items filters on quantity > 0 in a shape this migration does not know: %',
        r.polname, r.expr
        USING HINT = 'Nothing was applied. Decide by hand whether this policy should also show synced items Shopify does not track, then run the migration again.';
    END IF;
  END LOOP;

  -- Whatever was done above, no read policy may be left filtering on the count alone.
  IF EXISTS (
    SELECT 1 FROM pg_policy p
    WHERE p.polrelid = 'public.items'::regclass
      AND p.polcmd = 'r'
      AND pg_get_expr(p.polqual, p.polrelid) LIKE '%quantity > 0%'
      AND pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%' || v_visible || '%'
  ) THEN
    RAISE EXCEPTION 'A read policy on public.items still filters on quantity > 0 alone after the rewrite';
  END IF;
  RAISE NOTICE 'Read policies on public.items rewritten in this run: %', v_rewritten;
END;
$$;

RESET lock_timeout;
