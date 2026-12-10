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

ALTER TABLE public.shopify_sync_snapshots ADD COLUMN IF NOT EXISTS note text;
-- Set on a pre-restore batch's rows for every item that restore rolled back or whose
-- outbox rows it voided or un-voided, so restoring that batch (the undo) covers them.
ALTER TABLE public.shopify_sync_snapshots
  ADD COLUMN IF NOT EXISTS restore_touched boolean NOT NULL DEFAULT false;

-- Voiding bookkeeping, so a restore of a pre-restore snapshot can bring voided rows back.
ALTER TABLE public.shopify_outbox
  ADD COLUMN IF NOT EXISTS voided_from_status text,
  ADD COLUMN IF NOT EXISTS voided_at timestamptz,
  ADD COLUMN IF NOT EXISTS voided_by_restore_batch uuid;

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
    IF v_item.sync_enabled IS TRUE
       AND v_item.shopify_inventory_item_id IS DISTINCT FROM v_new_inv THEN
      RAISE EXCEPTION 'Disable sync before relinking';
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

  -- Stale deltas must be voided first: otherwise they would be folded into the quantity
  -- and/or sent to Shopify weeks late. Reversal rows are allowed (they are deliberate).
  IF EXISTS (
    SELECT 1 FROM public.shopify_outbox
    WHERE item_id = v_item.id
      AND status IN ('pending', 'sending', 'failed', 'needs_review')
      AND reason IS DISTINCT FROM 'reversal'
  ) THEN
    RAISE EXCEPTION 'Item has open Shopify sync changes';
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
-- Restore a snapshot batch. Order of operations:
--  1. advisory lock, the exact key claim_shopify_outbox takes (serialised with claim by
--     construction: claim cannot hand out a row for an item this restore is rolling back);
--  2. housekeeping first (stale 'sending' rows requeue), before any item lock, so a late
--     complete cannot deadlock with this restore;
--  3. refuse if any item of the batch has a 'sending' row younger than 2 minutes
--     (admin procedure: pause, wait, then restore; a raise rolls everything back);
--  4. compute the restore set and lock those item rows (ordered by id), so a concurrent
--     sale cannot be overwritten without being captured by the pre-restore snapshot;
--  5. unique-conflict pre-check; 6. pre-restore snapshot (note 'pre-restore of <batch>');
--  7. pause + alert (always, even when already paused); 8. un-void rows that an earlier
--     restore voided, when this batch is that restore's pre-restore snapshot;
--  9. item updates (ids nulled first so swapped ids cannot hit the unique index) + sync_log;
-- 10. void step (when requested), only for the items this call actually restores
--     (v_targets), only rows created after that item's snapshot row (older rows are part
--     of the snapshot state: q_snap = available_snap + undelivered_snap), skipping rows
--     un-voided in this call;
-- 11. mark restore_touched on the new pre-restore batch for every item rolled back or with
--     a row voided or un-voided here, so restoring that batch (the undo) covers exactly them.
-- The restore set: items whose sync state changed since the snapshot (ids or sync_enabled
-- differ), that have outbox rows created after it, whose snapshot row is restore_touched,
-- or that have rows stamped voided_by_restore_batch = p_batch_id. Un-void (step 8) is
-- limited to the restore set, so every item with a row un-voided is also restored.
-- Never-synced items keep their quantity. Writes carry sync_origin = 'shopify' so nothing
-- is queued.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.restore_shopify_sync_snapshot(uuid, boolean);
CREATE OR REPLACE FUNCTION public.restore_shopify_sync_snapshot(
  p_batch_id uuid,
  p_void_pending boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_consignor uuid;
  v_prev_origin text;
  v_count integer;
  v_pre uuid;
  v_set uuid[];
  v_targets uuid[];
  v_unvoided_ids uuid[];
  v_unvoided_items uuid[];
  v_unvoided integer;
  v_voided_items uuid[] := ARRAY[]::uuid[];
  v_voided integer := 0;
  v_reason text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('claim_shopify_outbox'));

  SELECT consignor_id INTO v_consignor FROM public.shopify_config WHERE is_active LIMIT 1;
  IF v_consignor IS NULL THEN
    RAISE EXCEPTION 'No active Shopify configuration';
  END IF;

  IF p_batch_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.shopify_sync_snapshots WHERE batch_id = p_batch_id) THEN
    RAISE EXCEPTION 'Snapshot batch not found';
  END IF;

  PERFORM public.shopify_outbox_housekeeping();

  IF EXISTS (
    SELECT 1
    FROM public.shopify_outbox o
    JOIN public.shopify_sync_snapshots s ON s.item_id = o.item_id AND s.batch_id = p_batch_id
    WHERE o.status = 'sending'
      AND COALESCE(o.claimed_at, now()) > now() - interval '2 minutes'
  ) THEN
    RAISE EXCEPTION 'Shopify sync changes are being sent; try again in a moment';
  END IF;

  -- Items whose sync state changed since the snapshot, or touched by the outbox since.
  SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::uuid[]) INTO v_set
  FROM public.shopify_sync_snapshots s
  JOIN public.items i ON i.id = s.item_id AND i.consignor_id = v_consignor
  WHERE s.batch_id = p_batch_id
    AND (
      i.shopify_product_id IS DISTINCT FROM s.item_row->>'shopify_product_id'
      OR i.shopify_variant_id IS DISTINCT FROM s.item_row->>'shopify_variant_id'
      OR i.shopify_inventory_item_id IS DISTINCT FROM s.item_row->>'shopify_inventory_item_id'
      OR COALESCE(i.sync_enabled, false)
         IS DISTINCT FROM COALESCE((s.item_row->>'sync_enabled')::boolean, false)
      OR EXISTS (SELECT 1 FROM public.shopify_outbox o
                 WHERE o.item_id = i.id AND o.created_at > s.created_at)
      OR s.restore_touched
      OR EXISTS (SELECT 1 FROM public.shopify_outbox o
                 WHERE o.item_id = i.id
                   AND o.status = 'voided'
                   AND o.voided_by_restore_batch = p_batch_id)
    );

  PERFORM 1 FROM public.items WHERE id = ANY (v_set) ORDER BY id FOR UPDATE;

  -- An item outside the set must not hold an id this restore would assign.
  IF EXISTS (
    SELECT 1
    FROM public.shopify_sync_snapshots s
    JOIN public.items o ON o.id <> s.item_id AND NOT (o.id = ANY (v_set))
    WHERE s.batch_id = p_batch_id
      AND s.item_id = ANY (v_set)
      AND (
        (s.item_row->>'shopify_inventory_item_id' IS NOT NULL
         AND o.shopify_inventory_item_id = s.item_row->>'shopify_inventory_item_id')
        OR (s.item_row->>'shopify_variant_id' IS NOT NULL
            AND o.shopify_variant_id = s.item_row->>'shopify_variant_id')
      )
  ) THEN
    RAISE EXCEPTION 'Restore conflicts with another item linked to the same Shopify variant';
  END IF;

  -- Pre-restore snapshot of the configured consignor's items (set rows are locked).
  v_pre := public.snapshot_shopify_sync('[]'::jsonb);
  UPDATE public.shopify_sync_snapshots
  SET note = 'pre-restore of ' || p_batch_id::text
  WHERE batch_id = v_pre;

  -- Pause and alert, always (the documented procedure pauses first).
  v_reason := 'Snapshot restore of ' || p_batch_id::text;
  UPDATE public.shopify_config
  SET sync_paused = true,
      paused_reason = v_reason,
      paused_at = COALESCE(paused_at, now())
  WHERE is_active;
  INSERT INTO public.shopify_sync_alerts (kind, detail)
  VALUES ('sync_paused', jsonb_build_object(
    'reason', v_reason,
    'batch_id', p_batch_id,
    'pre_restore_batch_id', v_pre));

  -- Undo of an earlier voiding restore: bring back the rows it voided for these items.
  WITH u AS (
    UPDATE public.shopify_outbox o
    SET status = COALESCE(NULLIF(o.voided_from_status, 'sending'), 'pending'),
        next_attempt_at = now(),
        voided_from_status = NULL,
        voided_at = NULL,
        voided_by_restore_batch = NULL
    WHERE o.status = 'voided'
      AND o.voided_by_restore_batch = p_batch_id
      AND o.item_id = ANY (v_set)
      AND EXISTS (SELECT 1 FROM public.items it
                  WHERE it.id = o.item_id AND it.consignor_id = v_consignor)
    RETURNING o.id, o.item_id
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]),
         COALESCE(array_agg(DISTINCT item_id), ARRAY[]::uuid[]),
         COUNT(*)::integer
  INTO v_unvoided_ids, v_unvoided_items, v_unvoided FROM u;

  SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::uuid[]) INTO v_targets
  FROM public.shopify_sync_snapshots s
  JOIN public.items i ON i.id = s.item_id AND i.consignor_id = v_consignor
  WHERE s.batch_id = p_batch_id
    AND i.id = ANY (v_set)
    AND (
      i.quantity IS DISTINCT FROM (s.item_row->>'quantity')::integer
      OR i.shopify_product_id IS DISTINCT FROM s.item_row->>'shopify_product_id'
      OR i.shopify_variant_id IS DISTINCT FROM s.item_row->>'shopify_variant_id'
      OR i.shopify_inventory_item_id IS DISTINCT FROM s.item_row->>'shopify_inventory_item_id'
      OR COALESCE(i.sync_enabled, false)
         IS DISTINCT FROM COALESCE((s.item_row->>'sync_enabled')::boolean, false)
      OR i.shopify_available IS DISTINCT FROM (s.item_row->>'shopify_available')::integer
      OR i.shopify_level_updated_at
         IS DISTINCT FROM (s.item_row->>'shopify_level_updated_at')::timestamptz
    );

  v_prev_origin := COALESCE(current_setting('ravenpos.sync_origin', true), '');
  PERFORM set_config('ravenpos.sync_origin', 'shopify', true);

  -- Null the ids first so two items that swapped ids cannot hit the unique index.
  UPDATE public.items
  SET shopify_product_id = NULL,
      shopify_variant_id = NULL,
      shopify_inventory_item_id = NULL
  WHERE id = ANY (v_targets)
    AND consignor_id = v_consignor;

  WITH targets AS (
    SELECT i.id, i.quantity AS old_quantity, s.item_row AS r
    FROM public.shopify_sync_snapshots s
    JOIN public.items i ON i.id = s.item_id AND i.consignor_id = v_consignor
    WHERE s.batch_id = p_batch_id
      AND i.id = ANY (v_targets)
  ),
  upd AS (
    UPDATE public.items i
    SET quantity = (t.r->>'quantity')::integer,
        shopify_product_id = t.r->>'shopify_product_id',
        shopify_variant_id = t.r->>'shopify_variant_id',
        shopify_inventory_item_id = t.r->>'shopify_inventory_item_id',
        sync_enabled = COALESCE((t.r->>'sync_enabled')::boolean, false),
        shopify_available = (t.r->>'shopify_available')::integer,
        shopify_level_updated_at = (t.r->>'shopify_level_updated_at')::timestamptz
    FROM targets t
    WHERE i.id = t.id
      AND i.consignor_id = v_consignor
    RETURNING i.id, t.old_quantity, i.quantity AS new_quantity
  ),
  logged AS (
    INSERT INTO public.sync_log (item_id, direction, old_quantity, new_quantity, success)
    SELECT id, 'restore', old_quantity, new_quantity, true
    FROM upd
    WHERE old_quantity IS DISTINCT FROM new_quantity
    RETURNING 1
  )
  SELECT COUNT(*)::integer INTO v_count FROM upd;
  PERFORM set_config('ravenpos.sync_origin', v_prev_origin, true);

  IF p_void_pending IS TRUE THEN
    WITH v AS (
      UPDATE public.shopify_outbox o
      SET voided_from_status = o.status,
          status = 'voided',
          voided_at = now(),
          voided_by_restore_batch = v_pre
      FROM public.shopify_sync_snapshots s
      WHERE s.batch_id = p_batch_id
        AND s.item_id = o.item_id
        AND o.created_at > s.created_at
        AND o.status IN ('pending', 'failed', 'needs_review')
        AND NOT (o.id = ANY (v_unvoided_ids))
        AND o.item_id = ANY (v_targets)
      RETURNING o.item_id
    )
    SELECT COALESCE(array_agg(DISTINCT item_id), ARRAY[]::uuid[]), COUNT(*)::integer
    INTO v_voided_items, v_voided FROM v;
  END IF;

  -- Record what this call touched on its own pre-restore batch (the undo's input).
  UPDATE public.shopify_sync_snapshots
  SET restore_touched = true
  WHERE batch_id = v_pre
    AND (item_id = ANY (v_targets)
         OR item_id = ANY (v_voided_items)
         OR item_id = ANY (v_unvoided_items));

  RETURN jsonb_build_object(
    'restored', v_count,
    'unvoided', v_unvoided,
    'voided', v_voided,
    'pre_restore_batch_id', v_pre);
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
         SELECT 1 FROM public.shopify_outbox
         WHERE reverses_outbox_id = v_row.id AND status <> 'voided'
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
  v_was_paused boolean;
BEGIN
  IF p_paused IS NULL THEN
    RAISE EXCEPTION 'p_paused is required';
  END IF;

  SELECT id, sync_paused INTO v_id, v_was_paused
  FROM public.shopify_config WHERE is_active LIMIT 1 FOR UPDATE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'No active Shopify configuration';
  END IF;

  IF p_paused THEN
    UPDATE public.shopify_config
    SET sync_paused = true,
        paused_reason = p_reason,
        paused_at = COALESCE(paused_at, now())
    WHERE id = v_id;
    -- One alert per pause: pausing an already paused sync only updates the reason.
    IF v_was_paused IS NOT TRUE THEN
      INSERT INTO public.shopify_sync_alerts (kind, detail)
      VALUES ('sync_paused', jsonb_build_object('reason', p_reason));
    END IF;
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
DECLARE
  v_row public.shopify_outbox%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.shopify_outbox
  WHERE id = p_id AND status = 'failed' AND had_unknown_outcome = false
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbox row cannot be retried: %', p_id;
  END IF;
  IF NOT public.shopify_outbox_row_eligible(
       v_row.item_id, v_row.shopify_inventory_item_id, v_row.reason) THEN
    RAISE EXCEPTION 'Item is not synced with Shopify';
  END IF;

  UPDATE public.shopify_outbox
  SET status = 'pending',
      next_attempt_at = now(),
      attempts = 0,
      first_attempt_at = NULL
  WHERE id = p_id;
END;
$$;

-- Void an undelivered row (e.g. one stranded by a restore).
CREATE OR REPLACE FUNCTION public.void_shopify_outbox(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.shopify_outbox
  SET voided_from_status = status,
      status = 'voided',
      voided_at = now()
  WHERE id = p_id
    AND status IN ('pending', 'failed', 'needs_review');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only undelivered changes can be voided';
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
    INSERT INTO public.shopify_outbox
      (item_id, shopify_inventory_item_id, delta, reason, reverses_outbox_id)
    VALUES (v_row.item_id, v_row.shopify_inventory_item_id, v_row.delta,
            CASE WHEN v_row.reason = 'reversal' THEN 'reversal' ELSE 'resend' END,
            CASE WHEN v_row.reason = 'reversal' THEN v_row.reverses_outbox_id END);
    UPDATE public.shopify_outbox
    SET voided_from_status = status, status = 'voided', voided_at = now()
    WHERE id = p_id;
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
REVOKE ALL ON FUNCTION public.void_shopify_outbox(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.snapshot_shopify_sync(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.link_shopify_items(uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.enable_shopify_item_sync(uuid, integer, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.restore_shopify_sync_snapshot(uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.queue_shopify_reversal(uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.set_shopify_sync_paused(boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.retry_shopify_outbox(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_recent_alert_exists(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_shopify_outbox(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.void_shopify_outbox(uuid) TO service_role;
