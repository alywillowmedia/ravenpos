-- Shopify sync rollout RPCs: snapshot, link, enable, restore, reversal, pause, retry,
-- alert lookup, resolve. All service_role only. Every items write filters on the
-- configured (Alywillow) consignor. Idempotent: safe to re-apply.

-- ---------------------------------------------------------------------------
-- Guard: client roles may not change Shopify sync fields on items. Without this,
-- "UPDATE items SET sync_enabled = false, quantity = 99" in one statement would
-- evade the quantity guard. A strict no-op for writes that leave the six columns
-- unchanged (client forms resend unchanged values). Not SECURITY DEFINER, so
-- current_user is the caller; the SECURITY DEFINER RPCs run as their owner.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.items_shopify_sync_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.sync_enabled IS TRUE
         OR NEW.shopify_product_id IS NOT NULL
         OR NEW.shopify_variant_id IS NOT NULL
         OR NEW.shopify_inventory_item_id IS NOT NULL
         OR NEW.shopify_available IS NOT NULL
         OR NEW.shopify_level_updated_at IS NOT NULL THEN
        RAISE EXCEPTION 'Shopify sync fields can only be changed by the sync'
          USING ERRCODE = 'P0001';
      END IF;
    ELSIF NEW.sync_enabled IS DISTINCT FROM OLD.sync_enabled
       OR NEW.shopify_product_id IS DISTINCT FROM OLD.shopify_product_id
       OR NEW.shopify_variant_id IS DISTINCT FROM OLD.shopify_variant_id
       OR NEW.shopify_inventory_item_id IS DISTINCT FROM OLD.shopify_inventory_item_id
       OR NEW.shopify_available IS DISTINCT FROM OLD.shopify_available
       OR NEW.shopify_level_updated_at IS DISTINCT FROM OLD.shopify_level_updated_at THEN
      RAISE EXCEPTION 'Shopify sync fields can only be changed by the sync'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS items_shopify_sync_fields_guard ON public.items;
CREATE TRIGGER items_shopify_sync_fields_guard
  BEFORE INSERT OR UPDATE ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_shopify_sync_fields_guard();

REVOKE ALL ON FUNCTION public.items_shopify_sync_fields_guard() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Snapshot every item of the configured consignor before anything changes.
-- p_levels: [{"item_id": uuid, "available": int}]
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.snapshot_shopify_sync(p_levels jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_consignor uuid;
  v_batch uuid := gen_random_uuid();
BEGIN
  SELECT consignor_id INTO v_consignor FROM public.shopify_config WHERE is_active LIMIT 1;
  IF v_consignor IS NULL THEN
    RAISE EXCEPTION 'No active Shopify configuration';
  END IF;

  INSERT INTO public.shopify_sync_snapshots (batch_id, item_id, item_row, shopify_available)
  SELECT v_batch, i.id, to_jsonb(i), l.available
  FROM public.items i
  LEFT JOIN (
    SELECT DISTINCT ON ((e->>'item_id')::uuid)
           (e->>'item_id')::uuid AS item_id,
           (e->>'available')::integer AS available
    FROM jsonb_array_elements(COALESCE(p_levels, '[]'::jsonb)) AS e
  ) l ON l.item_id = i.id
  WHERE i.consignor_id = v_consignor;

  RETURN v_batch;
END;
$$;

-- ---------------------------------------------------------------------------
-- Link items to Shopify ids. Sets only the three id columns; sync_enabled is untouched.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.link_shopify_items(p_batch_id uuid, p_links jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_consignor uuid;
  v_link jsonb;
  v_item public.items%ROWTYPE;
  v_new_inv text;
  v_count integer := 0;
BEGIN
  SELECT consignor_id INTO v_consignor FROM public.shopify_config WHERE is_active LIMIT 1;
  IF v_consignor IS NULL THEN
    RAISE EXCEPTION 'No active Shopify configuration';
  END IF;

  IF p_batch_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.shopify_sync_snapshots WHERE batch_id = p_batch_id) THEN
    RAISE EXCEPTION 'Snapshot required before linking';
  END IF;

  FOR v_link IN SELECT * FROM jsonb_array_elements(COALESCE(p_links, '[]'::jsonb))
  LOOP
    IF NULLIF(v_link->>'shopify_product_id', '') IS NULL
       OR NULLIF(v_link->>'shopify_variant_id', '') IS NULL
       OR NULLIF(v_link->>'shopify_inventory_item_id', '') IS NULL THEN
      RAISE EXCEPTION 'Link requires product, variant and inventory item ids';
    END IF;

    SELECT * INTO v_item
    FROM public.items
    WHERE id = (v_link->>'item_id')::uuid
      AND consignor_id = v_consignor
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Item is not of the configured vendor: %', v_link->>'item_id';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.shopify_sync_snapshots
      WHERE batch_id = p_batch_id AND item_id = v_item.id
    ) THEN
      RAISE EXCEPTION 'Item is not in the snapshot batch: %', v_item.id;
    END IF;

    v_new_inv := v_link->>'shopify_inventory_item_id';
    IF v_item.shopify_inventory_item_id IS NOT NULL
       AND v_item.shopify_inventory_item_id IS DISTINCT FROM v_new_inv
       AND EXISTS (
         SELECT 1 FROM public.shopify_outbox
         WHERE item_id = v_item.id
           AND status IN ('pending', 'sending', 'failed', 'needs_review')
       ) THEN
      RAISE EXCEPTION 'Item has open Shopify sync changes';
    END IF;

    UPDATE public.items
    SET shopify_product_id = v_link->>'shopify_product_id',
        shopify_variant_id = v_link->>'shopify_variant_id',
        shopify_inventory_item_id = v_new_inv
    WHERE id = v_item.id
      AND consignor_id = v_consignor;
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- Enable sync for one linked item: apply Shopify's level (source 'enable'), then
-- set sync_enabled. Check-then-set: when the apply is anything but 'applied'
-- (deferred, stale, ...), sync_enabled stays as it was and the outcome is returned.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enable_shopify_item_sync(
  p_item_id uuid,
  p_available integer,
  p_shopify_updated_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_consignor uuid;
  v_item public.items%ROWTYPE;
  v_result jsonb;
BEGIN
  SELECT consignor_id INTO v_consignor FROM public.shopify_config WHERE is_active LIMIT 1;
  IF v_consignor IS NULL THEN
    RAISE EXCEPTION 'No active Shopify configuration';
  END IF;

  SELECT * INTO v_item
  FROM public.items
  WHERE id = p_item_id AND consignor_id = v_consignor
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Item is not of the configured vendor: %', p_item_id;
  END IF;
  IF v_item.shopify_inventory_item_id IS NULL THEN
    RAISE EXCEPTION 'Item is not linked to Shopify: %', p_item_id;
  END IF;

  v_result := public.apply_shopify_inventory_level(
    v_item.shopify_inventory_item_id, p_available, p_shopify_updated_at, 'enable');

  IF v_result->>'outcome' IS DISTINCT FROM 'applied' THEN
    RETURN v_result;
  END IF;

  UPDATE public.items
  SET sync_enabled = true
  WHERE id = v_item.id
    AND consignor_id = v_consignor;

  RETURN v_result || jsonb_build_object('sync_enabled', true);
END;
$$;

-- ---------------------------------------------------------------------------
-- Restore a snapshot batch. Chosen order: CHECK FIRST, then pause. If any item of
-- the batch has a 'sending' row younger than 2 minutes the call raises before
-- changing anything. Admin procedure: pause, wait 2+ minutes, then restore.
-- Writes carry sync_origin = 'shopify' so nothing is queued.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.restore_shopify_sync_snapshot(
  p_batch_id uuid,
  p_void_pending boolean
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_consignor uuid;
  v_prev_origin text;
  v_count integer;
BEGIN
  SELECT consignor_id INTO v_consignor FROM public.shopify_config WHERE is_active LIMIT 1;
  IF v_consignor IS NULL THEN
    RAISE EXCEPTION 'No active Shopify configuration';
  END IF;

  IF p_batch_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.shopify_sync_snapshots WHERE batch_id = p_batch_id) THEN
    RAISE EXCEPTION 'Snapshot batch not found';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.shopify_outbox o
    JOIN public.shopify_sync_snapshots s ON s.item_id = o.item_id AND s.batch_id = p_batch_id
    WHERE o.status = 'sending'
      AND COALESCE(o.claimed_at, now()) > now() - interval '2 minutes'
  ) THEN
    RAISE EXCEPTION 'Shopify sync changes are being sent; try again in a moment';
  END IF;

  UPDATE public.shopify_config
  SET sync_paused = true,
      paused_reason = 'Snapshot restore',
      paused_at = now()
  WHERE is_active;

  v_prev_origin := COALESCE(current_setting('ravenpos.sync_origin', true), '');
  PERFORM set_config('ravenpos.sync_origin', 'shopify', true);
  UPDATE public.items i
  SET quantity = (s.item_row->>'quantity')::integer,
      shopify_product_id = s.item_row->>'shopify_product_id',
      shopify_variant_id = s.item_row->>'shopify_variant_id',
      shopify_inventory_item_id = s.item_row->>'shopify_inventory_item_id',
      sync_enabled = COALESCE((s.item_row->>'sync_enabled')::boolean, false),
      shopify_available = (s.item_row->>'shopify_available')::integer,
      shopify_level_updated_at = (s.item_row->>'shopify_level_updated_at')::timestamptz
  FROM public.shopify_sync_snapshots s
  WHERE s.batch_id = p_batch_id
    AND i.id = s.item_id
    AND i.consignor_id = v_consignor;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('ravenpos.sync_origin', v_prev_origin, true);

  IF p_void_pending IS TRUE THEN
    UPDATE public.shopify_outbox o
    SET status = 'voided'
    WHERE o.status IN ('pending', 'failed', 'needs_review')
      AND o.item_id IN (
        SELECT s.item_id FROM public.shopify_sync_snapshots s WHERE s.batch_id = p_batch_id);
  END IF;

  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- Queue compensating rows for sent changes. Does not touch items.quantity.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.queue_shopify_reversal(p_outbox_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.shopify_outbox%ROWTYPE;
  v_count integer := 0;
BEGIN
  FOR v_row IN
    SELECT * FROM public.shopify_outbox
    WHERE id = ANY (COALESCE(p_outbox_ids, ARRAY[]::uuid[]))
    ORDER BY created_at, id
    FOR UPDATE
  LOOP
    IF v_row.status = 'sent'
       AND NOT EXISTS (
         SELECT 1 FROM public.shopify_outbox WHERE reverses_outbox_id = v_row.id
       ) THEN
      INSERT INTO public.shopify_outbox
        (item_id, shopify_inventory_item_id, delta, reverses_outbox_id, reason)
      VALUES (v_row.item_id, v_row.shopify_inventory_item_id, -v_row.delta, v_row.id, 'reversal');
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- Pause / resume.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_shopify_sync_paused(p_paused boolean, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_paused IS NULL THEN
    RAISE EXCEPTION 'p_paused is required';
  END IF;

  SELECT id INTO v_id FROM public.shopify_config WHERE is_active LIMIT 1 FOR UPDATE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'No active Shopify configuration';
  END IF;

  IF p_paused THEN
    UPDATE public.shopify_config
    SET sync_paused = true, paused_reason = p_reason, paused_at = now()
    WHERE id = v_id;
    INSERT INTO public.shopify_sync_alerts (kind, detail)
    VALUES ('sync_paused', jsonb_build_object('reason', p_reason));
  ELSE
    UPDATE public.shopify_config
    SET sync_paused = false, paused_reason = NULL, paused_at = NULL
    WHERE id = v_id;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Retry a failed row whose outcome is known. first_attempt_at is cleared so the
-- 12 hour retry window starts fresh; otherwise housekeeping would fail the row
-- again at once. Safe because had_unknown_outcome = false means nothing was delivered.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.retry_shopify_outbox(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.shopify_outbox
  SET status = 'pending',
      next_attempt_at = now(),
      attempts = 0,
      first_attempt_at = NULL
  WHERE id = p_id
    AND status = 'failed'
    AND had_unknown_outcome = false;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbox row cannot be retried: %', p_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.shopify_recent_alert_exists(p_kind text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.shopify_sync_alerts
    WHERE kind = p_kind
      AND acknowledged_at IS NULL
      AND created_at > now() - interval '1 hour'
  );
$$;

-- ---------------------------------------------------------------------------
-- Resolve a needs_review row: 'delivered' or 'resend' (new row, new id/idempotency key).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_shopify_outbox(p_id uuid, p_resolution text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.shopify_outbox%ROWTYPE;
BEGIN
  IF p_resolution IS NULL OR p_resolution NOT IN ('delivered', 'resend') THEN
    RAISE EXCEPTION 'Invalid resolution: %', p_resolution;
  END IF;

  SELECT * INTO v_row FROM public.shopify_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbox row not found: %', p_id;
  END IF;
  IF v_row.status <> 'needs_review' THEN
    RAISE EXCEPTION 'Outbox row is not awaiting review: %', p_id;
  END IF;

  IF p_resolution = 'delivered' THEN
    UPDATE public.shopify_outbox
    SET status = 'sent', sent_at = now(), last_error = NULL
    WHERE id = p_id;
  ELSE
    INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, reason)
    VALUES (v_row.item_id, v_row.shopify_inventory_item_id, v_row.delta, 'resend');
    UPDATE public.shopify_outbox SET status = 'voided' WHERE id = p_id;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: service_role only.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.snapshot_shopify_sync(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.link_shopify_items(uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enable_shopify_item_sync(uuid, integer, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.restore_shopify_sync_snapshot(uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.queue_shopify_reversal(uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_shopify_sync_paused(boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retry_shopify_outbox(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.shopify_recent_alert_exists(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_shopify_outbox(uuid, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.snapshot_shopify_sync(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.link_shopify_items(uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.enable_shopify_item_sync(uuid, integer, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.restore_shopify_sync_snapshot(uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.queue_shopify_reversal(uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.set_shopify_sync_paused(boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.retry_shopify_outbox(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_recent_alert_exists(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_shopify_outbox(uuid, text) TO service_role;
