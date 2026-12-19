-- shopify_sync_packs: brings pack details in line with the bundles Shopify reports.
-- Idempotent (CREATE OR REPLACE). Writes nothing when p_dry_run is true.
--
-- Input: [{"inventory_item_id", "component_inventory_item_id", "pack_size", "multi_component"}, ...]
-- Output: ordered (sku, item_id) array of changes:
--   {item_id, sku, name, change, old_quantity, new_quantity, pack_size, single_item_id, voided_rows, reason}
--   change: became_pack | size_changed | single_changed | no_longer_pack | unsupported
--           | supported_again | cleared_not_synced
--   reason: single_not_synced | multi_component | invalid_component | null
-- Only synced items of shopify_sync_consignor_id() are ever made packs or marked unsupported.
-- Lock order: the single(s) first (id order), then the pack.
CREATE OR REPLACE FUNCTION public.shopify_sync_packs(p_bundles jsonb, p_dry_run boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_consignor constant uuid := public.shopify_sync_consignor_id();
  v_bundles jsonb := COALESCE(p_bundles, '[]'::jsonb);
  v_result jsonb := '[]'::jsonb;
  v_ids uuid[];
  v_id uuid;
  v_peek public.items%ROWTYPE;
  v_p public.items%ROWTYPE;
  v_s public.items%ROWTYPE;
  v_b jsonb;
  v_comp text;
  v_size integer;
  v_old_single uuid;
  v_new_single uuid;
  v_change text;
  v_reason text;
  v_new_qty integer;
  v_voided integer;
  v_prev text;
  v_out_size integer;
  v_out_single uuid;
BEGIN
  SELECT COALESCE(array_agg(i.id ORDER BY i.sku, i.id), ARRAY[]::uuid[]) INTO v_ids
  FROM public.items i
  WHERE i.consignor_id = c_consignor
    AND (i.pack_of_item_id IS NOT NULL
         OR i.pack_unsupported_reason IS NOT NULL
         OR (i.sync_enabled IS TRUE
             AND i.shopify_inventory_item_id IN (
               SELECT e->>'inventory_item_id' FROM jsonb_array_elements(v_bundles) e)));

  FOREACH v_id IN ARRAY v_ids LOOP
    SELECT * INTO v_peek FROM public.items WHERE id = v_id;
    IF NOT FOUND THEN CONTINUE; END IF;

    v_b := NULL;
    IF v_peek.shopify_inventory_item_id IS NOT NULL THEN
      SELECT e INTO v_b FROM jsonb_array_elements(v_bundles) e
      WHERE e->>'inventory_item_id' = v_peek.shopify_inventory_item_id LIMIT 1;
    END IF;
    v_comp := v_b->>'component_inventory_item_id';

    v_old_single := v_peek.pack_of_item_id;
    v_new_single := NULL;
    IF v_comp IS NOT NULL THEN
      SELECT id INTO v_new_single FROM public.items
      WHERE consignor_id = c_consignor AND sync_enabled IS TRUE
        AND shopify_inventory_item_id = v_comp AND id <> v_id;
    END IF;

    -- Lock singles (id order) before the pack.
    IF NOT p_dry_run THEN
      PERFORM 1 FROM public.items
      WHERE id IN (v_old_single, v_new_single)
      ORDER BY id FOR UPDATE;
      PERFORM 1 FROM public.items WHERE id = v_id FOR UPDATE;
    END IF;

    -- Re-read under lock.
    SELECT * INTO v_p FROM public.items WHERE id = v_id;
    v_change := NULL; v_reason := NULL; v_new_qty := v_p.quantity;
    v_out_size := NULL; v_out_single := NULL; v_voided := 0;
    v_s := NULL;

    IF v_p.sync_enabled IS NOT TRUE THEN
      IF v_p.pack_of_item_id IS NOT NULL OR v_p.pack_unsupported_reason IS NOT NULL THEN
        v_change := 'cleared_not_synced';
      END IF;
    ELSIF v_p.pack_of_item_id IS NOT NULL AND public.pack_active_single(v_p.id) IS NULL THEN
      v_change := 'cleared_not_synced';
    ELSIF v_b IS NULL THEN
      IF v_p.pack_of_item_id IS NOT NULL THEN
        v_change := 'no_longer_pack';
      ELSIF v_p.pack_unsupported_reason IS NOT NULL THEN
        v_change := 'supported_again';
      END IF;
    ELSE
      v_size := NULLIF(v_b->>'pack_size', '')::integer;
      IF COALESCE((v_b->>'multi_component')::boolean, false) THEN
        v_reason := 'multi_component';
      ELSIF v_comp IS NULL THEN
        v_reason := 'single_not_synced';
      ELSIF v_size IS NULL OR v_size < 1
            OR v_comp = v_p.shopify_inventory_item_id
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_bundles) e WHERE e->>'inventory_item_id' = v_comp) THEN
        v_reason := 'invalid_component';
      ELSIF v_new_single IS NULL THEN
        v_reason := 'single_not_synced';
      END IF;

      IF v_reason IS NOT NULL THEN
        IF v_p.pack_of_item_id IS NOT NULL OR v_p.pack_unsupported_reason IS DISTINCT FROM v_reason THEN
          v_change := 'unsupported';
        END IF;
      ELSE
        SELECT * INTO v_s FROM public.items WHERE id = v_new_single;
        v_new_qty := floor(COALESCE(v_s.quantity, 0)::numeric / v_size)::integer;
        v_out_size := v_size; v_out_single := v_s.id;
        IF v_p.pack_of_item_id IS NULL THEN
          v_change := 'became_pack';
        ELSIF v_p.pack_of_item_id <> v_s.id THEN
          v_change := 'single_changed';
        ELSIF v_p.pack_size <> v_size THEN
          v_change := 'size_changed';
        END IF;
      END IF;
    END IF;

    IF v_change IS NULL THEN CONTINUE; END IF;
    IF v_change = 'unsupported' THEN
      v_out_size := NULL; v_out_single := NULL;
    END IF;
    IF v_change <> 'unsupported' THEN v_reason := NULL; END IF;

    IF v_change = 'became_pack' THEN
      SELECT COUNT(*) INTO v_voided FROM public.shopify_outbox
      WHERE item_id = v_p.id AND status IN ('pending', 'failed', 'needs_review');
    END IF;

    IF NOT p_dry_run THEN
      IF v_change IN ('became_pack', 'single_changed', 'size_changed') THEN
        IF v_change = 'became_pack' THEN
          UPDATE public.shopify_outbox
          SET voided_from_status = status,
              status = 'voided',
              voided_at = now(),
              last_error = 'item became a pack'
          WHERE item_id = v_p.id AND status IN ('pending', 'failed', 'needs_review');
        END IF;
        v_prev := COALESCE(current_setting('ravenpos.pack_refresh', true), '');
        PERFORM set_config('ravenpos.pack_refresh', 'on', true);
        UPDATE public.items
        SET pack_of_item_id = v_out_single, pack_size = v_out_size,
            pack_unsupported_reason = NULL, quantity = v_new_qty
        WHERE id = v_p.id;
        PERFORM set_config('ravenpos.pack_refresh', v_prev, true);
      ELSIF v_change = 'unsupported' THEN
        UPDATE public.items
        SET pack_of_item_id = NULL, pack_size = NULL, pack_unsupported_reason = v_reason
        WHERE id = v_p.id;
      ELSE
        UPDATE public.items
        SET pack_of_item_id = NULL, pack_size = NULL, pack_unsupported_reason = NULL
        WHERE id = v_p.id;
      END IF;

      INSERT INTO public.sync_log (item_id, direction, old_quantity, new_quantity, success)
      VALUES (v_p.id, 'pack_change', v_p.quantity, v_new_qty, true);
    END IF;

    v_result := v_result || jsonb_build_array(jsonb_build_object(
      'item_id', v_p.id,
      'sku', v_p.sku,
      'name', v_p.name,
      'change', v_change,
      'old_quantity', v_p.quantity,
      'new_quantity', v_new_qty,
      'pack_size', v_out_size,
      'single_item_id', v_out_single,
      'voided_rows', v_voided,
      'reason', v_reason
    ));
  END LOOP;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_sync_packs(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_sync_packs(jsonb, boolean) TO service_role;
