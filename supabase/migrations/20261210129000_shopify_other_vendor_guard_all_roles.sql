-- Other vendors' items: no role at all may give a Shopify sync column a value.
-- Idempotent: safe to re-apply. Never modifies or deletes existing rows.
--
-- Until now two columns (shopify_available, shopify_level_updated_at) were refused for
-- client roles only (items_shopify_sync_fields_guard checks current_user), so the server's
-- own key (service_role), the table owner and SECURITY DEFINER functions could still write
-- them on another vendor's item; last_sync_source and last_synced_at were not guarded at
-- all. This trigger closes that for every role. sync_enabled and the three Shopify id
-- columns are already refused for every role by items_shopify_link_guard (unchanged).
--
-- It is a separate trigger (items_shopify_link_guard is not touched) and raises the message
-- items_shopify_sync_fields_guard already uses for these columns, so every role sees the
-- same error whichever of the two guards stops it.
--
-- Rule, for an item that is not the sync vendor's (INSERT; UPDATE when neither the old nor
-- the new row is the sync vendor's): a column may not be set to a non-NULL value that
-- differs from the old one. Leaving it unchanged or clearing it to NULL stays allowed, so
-- legacy cleanup works and an unrelated edit of a row that already holds a legacy value
-- never fails. An UPDATE that moves an item out of the sync vendor clears the four columns
-- (see the last branch), so a move cannot carry sync values to another vendor.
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
            OR NEW.last_synced_at IS NOT NULL) THEN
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
       OR (NEW.last_synced_at IS NOT NULL AND NEW.last_synced_at IS DISTINCT FROM OLD.last_synced_at) THEN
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
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.items_shopify_sync_other_vendor_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS items_shopify_sync_other_vendor_guard ON public.items;
CREATE TRIGGER items_shopify_sync_other_vendor_guard
  BEFORE INSERT OR UPDATE ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_shopify_sync_other_vendor_guard();

-- ---------------------------------------------------------------------------
-- adjust_synced_item_quantity: the reason must be one of the four the app sends.
-- Latest previous definition: 20261210121000_shopify_sync_quantity_paths.sql; only the
-- reason check is new (first statement, so nothing is read or changed before it).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.adjust_synced_item_quantity(
  p_item_id uuid,
  p_delta integer,
  p_reason text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.items%ROWTYPE;
  v_new integer;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('manual_edit', 'bulk_edit', 'scan_inventory', 'refund_restock') THEN
    RAISE EXCEPTION 'Invalid adjustment reason: must be one of manual_edit, bulk_edit, scan_inventory, refund_restock'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_item FROM public.items WHERE id = p_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  IF NOT (
    public.is_admin()
    OR public.current_employee_id() IS NOT NULL
    OR (public.get_user_role() = 'vendor'
        AND public.get_user_consignor_id() IS NOT DISTINCT FROM v_item.consignor_id)
  ) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  IF v_item.sync_enabled IS NOT TRUE
     OR v_item.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id() THEN
    RAISE EXCEPTION 'Item is not synced with Shopify';
  END IF;
  IF p_delta IS NULL OR p_delta = 0 THEN
    RAISE EXCEPTION 'Adjustment cannot be zero';
  END IF;

  PERFORM set_config('ravenpos.quantity_reason', COALESCE(p_reason, ''), true);
  UPDATE public.items SET quantity = COALESCE(quantity, 0) + p_delta WHERE id = p_item_id
  RETURNING quantity INTO v_new;
  PERFORM set_config('ravenpos.quantity_reason', '', true);
  RETURN v_new;
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text) TO authenticated;
