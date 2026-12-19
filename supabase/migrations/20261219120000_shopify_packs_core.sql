-- Packs core: Shopify fixed-bundle variants ("Set of 12 Bars") have no stock of their own.
-- Idempotent: safe to re-apply. Never modifies or deletes existing rows (new columns start NULL).
--   1. items.pack_of_item_id / pack_size / pack_unsupported_reason, and who may write them.
--   2. resolve_stock_target(): redirects a pack movement to its single (movement x pack size).
--   3. items_pack_refresh (AFTER): keeps each pack's count at floor(single / size).
--   4. items_pack_guard (BEFORE): refuses every other write to a pack's count.
--   5. The queue trigger, apply and reconcile candidates skip packs; alert kind pack_unsupported.
--
-- Adding the columns, the check and the triggers each need a short exclusive lock on items.
-- Rather than queue behind a long transaction (and hold up every register and public page
-- meanwhile), give up after five seconds: the whole file then fails with nothing applied,
-- and can simply be run again.

SET lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Columns.
-- ---------------------------------------------------------------------------
ALTER TABLE public.items ADD COLUMN IF NOT EXISTS pack_of_item_id uuid REFERENCES public.items(id) ON DELETE SET NULL;
ALTER TABLE public.items ADD COLUMN IF NOT EXISTS pack_size integer;
ALTER TABLE public.items ADD COLUMN IF NOT EXISTS pack_unsupported_reason text;

-- The check is added NOT VALID and then validated, and only when missing (or not yet validated),
-- so a re-run takes no further lock for it. When the file runs as one transaction (as a deploy does),
-- the lock taken by ADD COLUMN above is held until the end either way; the new columns are NULL on
-- every existing row, so the validation scan is quick and always passes.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.items'::regclass AND conname = 'items_pack_details_together'
  ) THEN
    ALTER TABLE public.items ADD CONSTRAINT items_pack_details_together
      CHECK ((pack_of_item_id IS NULL) = (pack_size IS NULL) AND (pack_size IS NULL OR pack_size >= 1))
      NOT VALID;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.items'::regclass AND conname = 'items_pack_details_together'
      AND NOT convalidated
  ) THEN
    ALTER TABLE public.items VALIDATE CONSTRAINT items_pack_details_together;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS items_pack_of_item_id_idx
  ON public.items (pack_of_item_id) WHERE pack_of_item_id IS NOT NULL;

COMMENT ON COLUMN public.items.pack_of_item_id IS
  'For a Shopify fixed-bundle variant: the single item it is made of. Written only by the sync.';
COMMENT ON COLUMN public.items.pack_size IS 'How many singles one pack holds. Set together with pack_of_item_id.';
COMMENT ON COLUMN public.items.pack_unsupported_reason IS
  'Set when the item is a Shopify bundle the sync cannot model (it then neither syncs nor reconciles).';

-- Client roles may not write the pack columns.
CREATE OR REPLACE FUNCTION public.items_pack_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.pack_of_item_id IS NOT NULL OR NEW.pack_size IS NOT NULL OR NEW.pack_unsupported_reason IS NOT NULL THEN
        RAISE EXCEPTION 'Pack details can only be changed by the sync' USING ERRCODE = 'P0001';
      END IF;
    ELSIF NEW.pack_of_item_id IS DISTINCT FROM OLD.pack_of_item_id
       OR NEW.pack_size IS DISTINCT FROM OLD.pack_size
       OR NEW.pack_unsupported_reason IS DISTINCT FROM OLD.pack_unsupported_reason THEN
      RAISE EXCEPTION 'Pack details can only be changed by the sync' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS items_pack_fields_guard ON public.items;
CREATE TRIGGER items_pack_fields_guard
  BEFORE INSERT OR UPDATE ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_pack_fields_guard();

REVOKE ALL ON FUNCTION public.items_pack_fields_guard() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. One rule for "active pack": the pack AND its single are both synced and both belong to the
--    sync vendor. pack_active_single returns the single's id for an active pack, else NULL.
--    resolve_stock_target, items_pack_refresh and items_pack_guard all use it; an inactive pack
--    is an ordinary item.
--    resolve_stock_target: a pack movement lands on its single as movement x size.
--    Callers lock the single first, then its packs in id order.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pack_active_single(p_pack_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT s.id
  FROM public.items p
  JOIN public.items s ON s.id = p.pack_of_item_id
  WHERE p.id = p_pack_id
    AND p.sync_enabled IS TRUE
    AND s.sync_enabled IS TRUE
    AND p.consignor_id = public.shopify_sync_consignor_id()
    AND s.consignor_id = public.shopify_sync_consignor_id();
$$;

REVOKE ALL ON FUNCTION public.pack_active_single(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pack_active_single(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_stock_target(p_item_id uuid, p_quantity integer)
RETURNS TABLE (target_item_id uuid, target_quantity integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(public.pack_active_single(p.id), p.id),
         CASE WHEN public.pack_active_single(p.id) IS NOT NULL THEN p_quantity * p.pack_size ELSE p_quantity END
  FROM public.items p
  WHERE p.id = p_item_id;
$$;

REVOKE ALL ON FUNCTION public.resolve_stock_target(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_stock_target(uuid, integer) TO service_role;

-- ---------------------------------------------------------------------------
-- 3. items_pack_refresh: after a single's count changes, recompute its packs (floor division,
--    so -1 / 12 = -1). Packs are locked in id order. The flag lets the guard below allow this write.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.items_pack_refresh()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prev text;
BEGIN
  IF NEW.quantity IS DISTINCT FROM OLD.quantity
     AND EXISTS (SELECT 1 FROM public.items WHERE pack_of_item_id = NEW.id) THEN
    v_prev := COALESCE(current_setting('ravenpos.pack_refresh', true), '');
    PERFORM set_config('ravenpos.pack_refresh', 'on', true);
    UPDATE public.items
    SET quantity = floor(COALESCE(NEW.quantity, 0)::numeric / pack_size)::integer
    WHERE id IN (SELECT id FROM public.items
                 WHERE pack_of_item_id = NEW.id AND public.pack_active_single(id) IS NOT NULL
                 ORDER BY id FOR UPDATE);
    PERFORM set_config('ravenpos.pack_refresh', v_prev, true);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS items_pack_refresh ON public.items;
CREATE TRIGGER items_pack_refresh
  AFTER UPDATE OF quantity ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_pack_refresh();

REVOKE ALL ON FUNCTION public.items_pack_refresh() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. items_pack_guard: no other write may change a pack's count.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.items_pack_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_single uuid;
BEGIN
  IF OLD.pack_of_item_id IS NOT NULL AND NEW.quantity IS DISTINCT FROM OLD.quantity THEN
    v_single := public.pack_active_single(OLD.id);
    IF v_single IS NOT NULL
       AND COALESCE(current_setting('ravenpos.pack_refresh', true), '') <> 'on' THEN
      -- A write marked as Shopify-originated (the snapshot restore) keeps the count derived.
      IF COALESCE(current_setting('ravenpos.sync_origin', true), '') = 'shopify' THEN
        SELECT floor(COALESCE(s.quantity, 0)::numeric / OLD.pack_size)::integer INTO NEW.quantity
        FROM public.items s WHERE s.id = v_single;
      ELSE
        RAISE EXCEPTION 'Pack counts follow their single; adjust the single or sell the pack'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS items_pack_guard ON public.items;
CREATE TRIGGER items_pack_guard
  BEFORE UPDATE OF quantity ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_pack_guard();

REVOKE ALL ON FUNCTION public.items_pack_guard() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5a. Alert kinds: the list from 20261210131000_shopify_sync_watchdog.sql plus pack_unsupported.
-- ---------------------------------------------------------------------------
ALTER TABLE public.shopify_sync_alerts DROP CONSTRAINT IF EXISTS shopify_sync_alerts_kind_check;
ALTER TABLE public.shopify_sync_alerts
  ADD CONSTRAINT shopify_sync_alerts_kind_check
  CHECK (kind IN ('sync_paused', 'outbox_failed', 'outbox_needs_review',
                  'webhook_recreated', 'scope_check_failed', 'variant_missing',
                  'reconcile_failed', 'sync_stalled', 'pack_unsupported'));

-- ---------------------------------------------------------------------------
-- 5a2. Webhook outcomes: the list from 20261210124000_shopify_webhook_event_outcomes.sql plus 'pack'.
-- ---------------------------------------------------------------------------
ALTER TABLE public.shopify_webhook_events DROP CONSTRAINT IF EXISTS shopify_webhook_events_outcome_check;
ALTER TABLE public.shopify_webhook_events
  ADD CONSTRAINT shopify_webhook_events_outcome_check
  CHECK (outcome IN ('received', 'applied', 'stale', 'deferred', 'wrong_location',
                     'unknown_item', 'not_enabled', 'paused', 'untracked',
                     'ignored_topic', 'bad_payload', 'error', 'pack'));

-- ---------------------------------------------------------------------------
-- 5b. Queue trigger. Latest definition: 20261210130000_shopify_adjust_request_id.sql; the only
--     change is that packs and unsupported bundles are never queued.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.items_shopify_outbox()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_delta integer;
BEGIN
  IF NEW.quantity IS DISTINCT FROM OLD.quantity
     AND NEW.sync_enabled IS TRUE
     AND NEW.consignor_id = public.shopify_sync_consignor_id()
     AND NEW.shopify_inventory_item_id IS NOT NULL
     AND NEW.pack_of_item_id IS NULL
     AND NEW.pack_unsupported_reason IS NULL
     AND COALESCE(current_setting('ravenpos.sync_origin', true), '') <> 'shopify' THEN
    v_delta := COALESCE(NEW.quantity, 0) - COALESCE(OLD.quantity, 0);
    IF v_delta <> 0 THEN
      INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, reason, request_id)
      VALUES (NEW.id, NEW.shopify_inventory_item_id, v_delta,
              NULLIF(current_setting('ravenpos.quantity_reason', true), ''),
              NULLIF(current_setting('ravenpos.quantity_request_id', true), '')::uuid);
      PERFORM public.kick_shopify_sync_worker();
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.items_shopify_outbox() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5c. apply_shopify_inventory_level and shopify_reconcile_candidates. Latest definitions:
--     20261210122000_shopify_sync_core_rpcs.sql; the only change is that packs are skipped.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_shopify_inventory_level(
  p_inventory_item_id text,
  p_available integer,
  p_shopify_updated_at timestamptz,
  p_source text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_consignor constant uuid := public.shopify_sync_consignor_id();
  v_item public.items%ROWTYPE;
  v_new integer;
  v_has_sending boolean;
  v_undelivered integer;
  v_prev_origin text;
  v_direction text;
BEGIN
  IF p_source IS NULL OR p_source NOT IN ('webhook', 'worker', 'reconcile', 'enable') THEN
    RAISE EXCEPTION 'Invalid Shopify sync source: %', p_source;
  END IF;
  IF p_available IS NULL THEN
    RAISE EXCEPTION 'Shopify available count is required';
  END IF;

  SELECT * INTO v_item
  FROM public.items
  WHERE shopify_inventory_item_id = p_inventory_item_id
    AND consignor_id = c_consignor
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'unknown_item');
  END IF;

  -- A pack (or an unsupported bundle) has no count of its own: its single drives it.
  IF v_item.pack_of_item_id IS NOT NULL OR v_item.pack_unsupported_reason IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'pack');
  END IF;

  IF v_item.sync_enabled IS NOT TRUE AND p_source <> 'enable' THEN
    RETURN jsonb_build_object('outcome', 'not_enabled');
  END IF;

  IF p_shopify_updated_at < v_item.shopify_level_updated_at THEN
    RETURN jsonb_build_object('outcome', 'stale');
  END IF;

  -- One statement (one snapshot) for both facts, after the item row lock. A row in
  -- flight is not in the undelivered sum, so applying now could drop its delta: defer,
  -- except for 'worker'. Invariant: apply as 'worker' happens only for a row that was
  -- 'sending' when completed (and was marked sent first), and claim guarantees that row
  -- is the item's only in-flight row.
  SELECT COALESCE(bool_or(status = 'sending'), false),
         COALESCE(SUM(delta) FILTER (WHERE status IN ('pending', 'failed', 'needs_review')), 0)::integer
  INTO v_has_sending, v_undelivered
  FROM public.shopify_outbox
  WHERE item_id = v_item.id
    AND shopify_inventory_item_id = v_item.shopify_inventory_item_id;

  IF v_has_sending AND p_source <> 'worker' THEN
    RETURN jsonb_build_object('outcome', 'deferred');
  END IF;

  -- A reconcile level may have been read before a delivery that completed moments ago; when
  -- the worker could not read the level afterwards, the stale rule cannot catch that. Defer.
  IF p_source = 'reconcile' AND EXISTS (
    SELECT 1 FROM public.shopify_outbox
    WHERE shopify_inventory_item_id = p_inventory_item_id
      AND status = 'sent'
      AND sent_at > now() - interval '2 minutes'
  ) THEN
    RETURN jsonb_build_object('outcome', 'deferred');
  END IF;

  v_new := p_available + v_undelivered;

  -- Mark the write as Shopify-originated only around this one UPDATE.
  v_prev_origin := COALESCE(current_setting('ravenpos.sync_origin', true), '');
  PERFORM set_config('ravenpos.sync_origin', 'shopify', true);
  UPDATE public.items
  SET quantity = v_new,
      shopify_available = p_available,
      shopify_level_updated_at = COALESCE(p_shopify_updated_at, shopify_level_updated_at),
      last_sync_source = 'shopify',
      last_synced_at = now()
  WHERE id = v_item.id
    AND consignor_id = c_consignor;
  -- '' is equivalent to unset: every reader COALESCEs the setting to ''.
  PERFORM set_config('ravenpos.sync_origin', v_prev_origin, true);

  IF v_new IS DISTINCT FROM v_item.quantity THEN
    v_direction := CASE p_source
      WHEN 'webhook' THEN 'webhook_from_shopify'
      WHEN 'worker' THEN 'push_to_shopify'
      WHEN 'reconcile' THEN 'reconcile'
      ELSE 'enable'
    END;
    INSERT INTO public.sync_log (item_id, direction, old_quantity, new_quantity, success)
    VALUES (v_item.id, v_direction, v_item.quantity, v_new, true);
  END IF;

  RETURN jsonb_build_object(
    'outcome', 'applied',
    'item_id', v_item.id,
    'old_quantity', v_item.quantity,
    'new_quantity', v_new
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.shopify_reconcile_candidates(p_levels jsonb)
RETURNS TABLE (
  item_id uuid,
  sku text,
  name text,
  shopify_inventory_item_id text,
  ravenpos_quantity integer,
  shopify_available integer,
  undelivered integer,
  expected integer,
  busy boolean,
  missing_in_shopify boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH levels AS (
    SELECT DISTINCT ON (e->>'inventory_item_id')
           e->>'inventory_item_id' AS inventory_item_id,
           (e->>'available')::integer AS available
    FROM jsonb_array_elements(COALESCE(p_levels, '[]'::jsonb)) AS e
  ),
  base AS (
    SELECT i.id,
           i.sku,
           i.name,
           i.shopify_inventory_item_id AS inv_id,
           COALESCE(i.quantity, 0) AS qty,
           l.available AS avail,
           (l.inventory_item_id IS NULL OR l.available IS NULL) AS missing,
           public.shopify_undelivered_delta(i.id) AS undel
    FROM public.items i
    LEFT JOIN levels l ON l.inventory_item_id = i.shopify_inventory_item_id
    WHERE i.sync_enabled IS TRUE
      AND i.shopify_inventory_item_id IS NOT NULL
      AND i.consignor_id = public.shopify_sync_consignor_id()
      AND i.pack_of_item_id IS NULL
      AND i.pack_unsupported_reason IS NULL
  )
  SELECT b.id,
         b.sku,
         b.name,
         b.inv_id,
         b.qty,
         b.avail,
         b.undel,
         b.avail + b.undel,
         EXISTS (
           SELECT 1 FROM public.shopify_outbox o
           WHERE o.item_id = b.id
             AND (o.status = 'sending' OR o.created_at >= now() - interval '2 minutes')
         ) OR EXISTS (
           SELECT 1 FROM public.shopify_webhook_events w
           WHERE w.inventory_item_id = b.inv_id
             AND w.received_at >= now() - interval '2 minutes'
         ),
         b.missing
  FROM base b
  WHERE b.missing OR b.qty <> b.avail + b.undel;
$$;

REVOKE ALL ON FUNCTION public.apply_shopify_inventory_level(text, integer, timestamptz, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.shopify_reconcile_candidates(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_shopify_inventory_level(text, integer, timestamptz, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_reconcile_candidates(jsonb) TO service_role;

RESET lock_timeout;
