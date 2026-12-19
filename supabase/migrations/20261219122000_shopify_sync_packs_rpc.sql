-- shopify_sync_packs: brings pack details in line with the bundles Shopify reports.
-- Idempotent (CREATE OR REPLACE). Writes nothing and takes no locks when p_dry_run is true.
--
-- Input: [{"inventory_item_id", "component_inventory_item_id", "pack_size", "multi_component"}, ...]
--   Must be a JSON array (possibly empty); NULL or any other JSON type raises 22023.
-- Output: ordered (sku, item_id) array of changes:
--   {item_id, sku, name, change, old_quantity, new_quantity, pack_size, single_item_id, voided_rows, reason}
--   change: became_pack | size_changed | single_changed | no_longer_pack | unsupported
--           | supported_again | cleared_not_synced
--   reason: single_not_synced | multi_component | invalid_component | null
-- Only synced items of shopify_sync_consignor_id() are ever made packs or marked unsupported.
-- A synced item that is a bundle in p_bundles is never cleared to an ordinary item; it becomes a
-- pack, or unsupported. cleared_not_synced is only for an item that itself lost sync / left the vendor.
-- Lock order (real run): evaluate unlocked; then every involved single in one id-ordered statement;
-- then the changed pack rows in one id-ordered statement; then re-evaluate and apply.

-- Decision for one item (reads only). Returns NULL when nothing changes.
CREATE OR REPLACE FUNCTION public.shopify_pack_evaluate(p_item_id uuid, p_bundles jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_consignor constant uuid := public.shopify_sync_consignor_id();
  v_p public.items%ROWTYPE;
  v_s public.items%ROWTYPE;
  v_b jsonb;
  v_comp text;
  v_size integer;
  v_new_single uuid;
  v_change text;
  v_reason text;
  v_new_qty integer;
  v_out_size integer;
  v_out_single uuid;
  v_voided integer := 0;
BEGIN
  SELECT * INTO v_p FROM public.items WHERE id = p_item_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_new_qty := v_p.quantity;

  IF v_p.sync_enabled IS NOT TRUE OR v_p.consignor_id IS DISTINCT FROM c_consignor THEN
    IF v_p.pack_of_item_id IS NOT NULL OR v_p.pack_unsupported_reason IS NOT NULL THEN
      v_change := 'cleared_not_synced';
    END IF;
  ELSE
    IF v_p.shopify_inventory_item_id IS NOT NULL THEN
      SELECT e INTO v_b FROM jsonb_array_elements(p_bundles) e
      WHERE e->>'inventory_item_id' = v_p.shopify_inventory_item_id LIMIT 1;
    END IF;
    v_comp := v_b->>'component_inventory_item_id';
    IF v_comp IS NOT NULL THEN
      SELECT id INTO v_new_single FROM public.items
      WHERE consignor_id = c_consignor AND sync_enabled IS TRUE
        AND shopify_inventory_item_id = v_comp AND id <> p_item_id;
    END IF;

    IF v_b IS NULL THEN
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
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_bundles) e WHERE e->>'inventory_item_id' = v_comp) THEN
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
  END IF;

  IF v_change IS NULL THEN RETURN NULL; END IF;
  IF v_change <> 'unsupported' THEN v_reason := NULL; END IF;
  IF v_change IN ('became_pack', 'unsupported') THEN
    SELECT COUNT(*) INTO v_voided FROM public.shopify_outbox
    WHERE item_id = v_p.id AND status IN ('pending', 'failed', 'needs_review');
  END IF;

  RETURN jsonb_build_object(
    'item_id', v_p.id,
    'sku', v_p.sku,
    'name', v_p.name,
    'change', v_change,
    'old_quantity', v_p.quantity,
    'new_quantity', v_new_qty,
    'pack_size', v_out_size,
    'single_item_id', v_out_single,
    'voided_rows', v_voided,
    'reason', v_reason,
    'old_single', v_p.pack_of_item_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_pack_evaluate(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_pack_evaluate(uuid, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.shopify_sync_packs(p_bundles jsonb, p_dry_run boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_consignor constant uuid := public.shopify_sync_consignor_id();
  v_bundles jsonb := p_bundles;
  v_result jsonb := '[]'::jsonb;
  v_ids uuid[];
  v_changed uuid[] := ARRAY[]::uuid[];
  v_singles uuid[] := ARRAY[]::uuid[];
  v_id uuid;
  v_d jsonb;
  v_prev text;
  v_change text;
  v_pack_size integer;
  v_single uuid;
  v_new_qty integer;
  v_reason text;
BEGIN
  -- A missing or malformed list must not read as "Shopify reports no bundles", which would turn every
  -- pack back into an ordinary item. Callers always send an array (possibly empty).
  IF p_bundles IS NULL OR jsonb_typeof(p_bundles) <> 'array' THEN
    RAISE EXCEPTION 'shopify_sync_packs: p_bundles must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(i.id ORDER BY i.sku, i.id), ARRAY[]::uuid[]) INTO v_ids
  FROM public.items i
  WHERE i.pack_of_item_id IS NOT NULL
     OR i.pack_unsupported_reason IS NOT NULL
     OR (i.consignor_id = c_consignor AND i.sync_enabled IS TRUE
         AND i.shopify_inventory_item_id IN (
           SELECT e->>'inventory_item_id' FROM jsonb_array_elements(v_bundles) e));

  -- Pass 1: evaluate without locks.
  FOREACH v_id IN ARRAY v_ids LOOP
    v_d := public.shopify_pack_evaluate(v_id, v_bundles);
    IF v_d IS NULL THEN CONTINUE; END IF;
    IF p_dry_run THEN
      v_result := v_result || jsonb_build_array(v_d - 'old_single');
    ELSE
      v_changed := v_changed || v_id;
      IF (v_d->>'old_single') IS NOT NULL THEN v_singles := v_singles || (v_d->>'old_single')::uuid; END IF;
      IF (v_d->>'single_item_id') IS NOT NULL THEN v_singles := v_singles || (v_d->>'single_item_id')::uuid; END IF;
    END IF;
  END LOOP;

  IF p_dry_run OR COALESCE(array_length(v_changed, 1), 0) = 0 THEN
    RETURN v_result;
  END IF;

  -- Lock: all involved singles (one statement, id order), then the changed packs (id order).
  PERFORM 1 FROM public.items WHERE id = ANY (v_singles) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.items WHERE id = ANY (v_changed) ORDER BY id FOR UPDATE;

  -- Pass 2: re-evaluate under the locks and apply.
  FOREACH v_id IN ARRAY v_changed LOOP
    -- v_changed is in sku order (same as v_ids), which keeps the output order.
    v_d := public.shopify_pack_evaluate(v_id, v_bundles);
    IF v_d IS NULL THEN CONTINUE; END IF;
    v_change := v_d->>'change';
    v_pack_size := (v_d->>'pack_size')::integer;
    v_single := (v_d->>'single_item_id')::uuid;
    v_new_qty := (v_d->>'new_quantity')::integer;
    v_reason := v_d->>'reason';

    IF v_change IN ('became_pack', 'unsupported') THEN
      UPDATE public.shopify_outbox
      SET voided_from_status = status,
          status = 'voided',
          voided_at = now(),
          last_error = CASE WHEN v_change = 'became_pack'
                            THEN 'item became a pack' ELSE 'item became unsupported' END
      WHERE item_id = v_id AND status IN ('pending', 'failed', 'needs_review');
    END IF;

    IF v_change IN ('became_pack', 'single_changed', 'size_changed') THEN
      v_prev := COALESCE(current_setting('ravenpos.pack_refresh', true), '');
      PERFORM set_config('ravenpos.pack_refresh', 'on', true);
      UPDATE public.items
      SET pack_of_item_id = v_single, pack_size = v_pack_size,
          pack_unsupported_reason = NULL, quantity = v_new_qty
      WHERE id = v_id;
      PERFORM set_config('ravenpos.pack_refresh', v_prev, true);
    ELSIF v_change = 'unsupported' THEN
      UPDATE public.items
      SET pack_of_item_id = NULL, pack_size = NULL, pack_unsupported_reason = v_reason
      WHERE id = v_id;
    ELSE
      UPDATE public.items
      SET pack_of_item_id = NULL, pack_size = NULL, pack_unsupported_reason = NULL
      WHERE id = v_id;
    END IF;

    INSERT INTO public.sync_log (item_id, direction, old_quantity, new_quantity, success)
    VALUES (v_id, 'pack_change', (v_d->>'old_quantity')::integer, v_new_qty, true);

    v_result := v_result || jsonb_build_array(v_d - 'old_single');
  END LOOP;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_sync_packs(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_sync_packs(jsonb, boolean) TO service_role;
