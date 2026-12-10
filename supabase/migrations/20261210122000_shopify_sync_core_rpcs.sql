-- Shopify sync core RPCs: apply Shopify's absolute level while preserving undelivered
-- local changes, claim/complete/fail outbox rows, reconcile candidates, status.
-- Invariant: RavenPOS quantity = Shopify available + undelivered deltas.
-- Idempotent: safe to re-apply. All functions are service_role only, except
-- shopify_sync_status() which admins may call.

-- ---------------------------------------------------------------------------
-- Sum of deltas that have not (yet) been confirmed by Shopify.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_undelivered_delta(p_item_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  -- Only rows aimed at the item's CURRENT link count: a reversal row for a previous
  -- link must not be folded into the new link's quantity.
  SELECT COALESCE(SUM(o.delta), 0)::integer
  FROM public.shopify_outbox o
  JOIN public.items i ON i.id = o.item_id
  WHERE o.item_id = p_item_id
    AND o.shopify_inventory_item_id = i.shopify_inventory_item_id
    AND o.status IN ('pending', 'failed', 'needs_review');
$$;

-- ---------------------------------------------------------------------------
-- Eligibility rule shared by claim, status ('stranded') and retry: the row's item
-- belongs to the configured consignor AND (it is sync-enabled and still linked to the
-- row's inventory item, OR the row is a reversal, which goes out by the inventory
-- item id stored on the row even after the item was unlinked by a restore).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_outbox_row_eligible(
  p_item_id uuid,
  p_inventory_item_id text,
  p_reason text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.items it
    JOIN public.shopify_config c ON c.is_active AND c.consignor_id = it.consignor_id
    WHERE it.id = p_item_id
      AND ((it.sync_enabled IS TRUE AND it.shopify_inventory_item_id = p_inventory_item_id)
           OR p_reason = 'reversal')
  );
$$;

-- ---------------------------------------------------------------------------
-- Apply Shopify's absolute available count to the linked item.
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
  c_consignor constant uuid := '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8';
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

-- ---------------------------------------------------------------------------
-- Outbox housekeeping: requeue abandoned in-flight rows, expire old retries.
-- Called by claim and by the reconcile job, so a dead worker cannot leave a
-- 'sending' row deferring webhooks and reconcile forever.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_outbox_housekeeping()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_requeued integer;
  v_expired integer;
BEGIN
  -- Rows abandoned mid-send become claimable again, but their earlier outcome is unknown.
  UPDATE public.shopify_outbox
  SET status = 'pending',
      had_unknown_outcome = true
  WHERE status = 'sending'
    AND claimed_at < now() - interval '2 minutes';
  GET DIAGNOSTICS v_requeued = ROW_COUNT;

  -- Past the 12 hour retry window a row is never re-sent (Shopify's idempotency
  -- window is 24 hours). Never-attempted rows (first_attempt_at NULL) are unaffected.
  UPDATE public.shopify_outbox
  SET status = CASE WHEN had_unknown_outcome THEN 'needs_review' ELSE 'failed' END
  WHERE status = 'pending'
    AND first_attempt_at < now() - interval '12 hours';
  GET DIAGNOSTICS v_expired = ROW_COUNT;

  RETURN jsonb_build_object('requeued', v_requeued, 'expired', v_expired);
END;
$$;

-- ---------------------------------------------------------------------------
-- Claim outbox rows for the worker.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_shopify_outbox(p_limit integer)
RETURNS SETOF public.shopify_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'p_limit must be a positive integer';
  END IF;

  -- Serialise claimers so the one-in-flight-row-per-inventory-item rule holds across sessions.
  PERFORM pg_advisory_xact_lock(hashtext('claim_shopify_outbox'));

  -- Bookkeeping runs even when paused.
  PERFORM public.shopify_outbox_housekeeping();

  -- Paused (or no active config): hand out nothing.
  IF NOT EXISTS (
    SELECT 1 FROM public.shopify_config WHERE is_active AND sync_paused IS FALSE
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH eligible AS (
    -- Oldest due pending row per inventory item, skipping items with a row in flight.
    SELECT DISTINCT ON (o.shopify_inventory_item_id) o.id
    FROM public.shopify_outbox o
    WHERE o.status = 'pending'
      AND o.next_attempt_at <= now()
      -- Rows of items that are not currently synced stay pending (see eligibility helper).
      AND public.shopify_outbox_row_eligible(o.item_id, o.shopify_inventory_item_id, o.reason)
      AND NOT EXISTS (
        SELECT 1 FROM public.shopify_outbox s
        WHERE s.shopify_inventory_item_id = o.shopify_inventory_item_id
          AND s.status = 'sending'
      )
    ORDER BY o.shopify_inventory_item_id, o.created_at, o.id
  ),
  picked AS (
    SELECT o.id
    FROM public.shopify_outbox o
    JOIN eligible e ON e.id = o.id
    -- Re-qualify at lock time: a concurrent late complete may have moved the row on.
    WHERE o.status = 'pending'
      AND o.next_attempt_at <= now()
    ORDER BY o.created_at, o.id
    FOR UPDATE OF o SKIP LOCKED
    LIMIT p_limit
  )
  UPDATE public.shopify_outbox o
  SET status = 'sending',
      claimed_at = now(),
      attempts = o.attempts + 1,
      first_attempt_at = COALESCE(o.first_attempt_at, now())
  FROM picked
  WHERE o.id = picked.id
    AND o.status = 'pending'
  RETURNING o.*;
END;
$$;

-- ---------------------------------------------------------------------------
-- Mark a row sent, then fold Shopify's reported level into the item.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.complete_shopify_outbox(
  p_id uuid,
  p_available integer,
  p_shopify_updated_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.shopify_outbox%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.shopify_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbox row not found: %', p_id;
  END IF;
  IF v_row.status = 'sent' THEN
    RETURN jsonb_build_object('outcome', 'already_sent');
  END IF;
  IF v_row.status = 'voided' THEN
    RAISE EXCEPTION 'Outbox row is voided: %', p_id USING ERRCODE = 'SHV01';
  END IF;

  -- Mark sent BEFORE applying so the completing row is neither in flight nor
  -- undelivered when apply runs.
  UPDATE public.shopify_outbox
  SET status = 'sent', sent_at = now(), last_error = NULL
  WHERE id = p_id;

  -- A late completion (row was pending, failed or needs_review) means the delta was in
  -- fact delivered, but another row of the item may be in flight now, so do not apply:
  -- local quantity already holds every local delta and the next webhook/reconcile
  -- apply reconciles against Shopify.
  IF v_row.status <> 'sending' OR p_available IS NULL THEN
    RETURN jsonb_build_object('outcome', 'sent');
  END IF;

  RETURN public.apply_shopify_inventory_level(
    v_row.shopify_inventory_item_id, p_available, p_shopify_updated_at, 'worker');
END;
$$;

-- ---------------------------------------------------------------------------
-- Failure bookkeeping. Returns the new status.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fail_shopify_outbox(
  p_id uuid,
  p_error text,
  p_kind text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.shopify_outbox%ROWTYPE;
  v_unknown boolean;
  v_expired boolean;
  v_status text;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('retryable', 'definitive', 'unknown', 'review') THEN
    RAISE EXCEPTION 'Invalid failure kind: %', p_kind;
  END IF;

  SELECT * INTO v_row FROM public.shopify_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbox row not found: %', p_id;
  END IF;

  -- Only a row still in flight may be failed. A late failure report for a row that was
  -- requeued, completed or voided meanwhile must not undo that outcome.
  IF v_row.status <> 'sending' THEN
    RETURN v_row.status;
  END IF;

  -- 'review': retrying cannot help (e.g. an idempotency key problem); a person must look.
  IF p_kind = 'review' THEN
    UPDATE public.shopify_outbox
    SET status = 'needs_review', last_error = p_error, had_unknown_outcome = TRUE
    WHERE id = p_id;
    RETURN 'needs_review';
  END IF;

  v_unknown := v_row.had_unknown_outcome OR p_kind = 'unknown';
  v_expired := now() > COALESCE(v_row.first_attempt_at, now()) + interval '12 hours';

  IF v_unknown AND v_expired THEN
    v_status := 'needs_review';
  ELSIF p_kind = 'definitive' AND v_row.attempts >= 5 THEN
    v_status := 'failed';
  ELSIF NOT v_unknown AND v_expired THEN
    v_status := 'failed';
  ELSE
    v_status := 'pending';
  END IF;

  UPDATE public.shopify_outbox
  SET status = v_status,
      last_error = p_error,
      had_unknown_outcome = v_unknown,
      next_attempt_at = CASE
        WHEN v_status = 'pending'
          THEN now() + LEAST(interval '30 seconds' * power(2, LEAST(v_row.attempts, 7)), interval '1 hour')
        ELSE next_attempt_at
      END
  WHERE id = p_id;

  RETURN v_status;
END;
$$;

-- ---------------------------------------------------------------------------
-- Give back a claim that was never sent (worker out of time, or claim went stale
-- locally). Acts only on the exact claim it was handed. Returns the resulting status.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.release_shopify_outbox(p_id uuid, p_claimed_at timestamptz)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.shopify_outbox%ROWTYPE;
  v_attempts integer;
BEGIN
  SELECT * INTO v_row FROM public.shopify_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbox row not found: %', p_id;
  END IF;

  IF v_row.status <> 'sending' OR v_row.claimed_at IS DISTINCT FROM p_claimed_at THEN
    RETURN v_row.status;
  END IF;

  v_attempts := GREATEST(v_row.attempts - 1, 0);
  UPDATE public.shopify_outbox
  SET status = 'pending',
      next_attempt_at = now(),
      claimed_at = NULL,
      attempts = v_attempts,
      first_attempt_at = CASE WHEN v_attempts = 0 THEN NULL ELSE first_attempt_at END
  WHERE id = p_id;

  RETURN 'pending';
END;
$$;

-- ---------------------------------------------------------------------------
-- Items whose quantity disagrees with Shopify (or that Shopify no longer lists).
-- p_levels: [{"inventory_item_id": text, "available": int}]
-- ---------------------------------------------------------------------------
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
      AND i.consignor_id = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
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

-- ---------------------------------------------------------------------------
-- How many items reconcile compares: sync-enabled, linked, Alywillow. Lets the job tell
-- "every linked item is missing" (a wrong location or store) from "a few were deleted".
-- ---------------------------------------------------------------------------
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
    AND i.consignor_id = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8';
$$;

-- ---------------------------------------------------------------------------
-- Admin status summary.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_sync_status()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'config', (
      SELECT jsonb_build_object(
        'store_name', c.store_name,
        'location_name', c.location_name,
        'sync_paused', c.sync_paused,
        'paused_reason', c.paused_reason,
        'paused_at', c.paused_at
      )
      FROM public.shopify_config c
      WHERE c.is_active
      LIMIT 1
    ),
    'linked', (SELECT COUNT(*) FROM public.items
               WHERE shopify_inventory_item_id IS NOT NULL
                 AND consignor_id = public.shopify_sync_consignor_id()),
    'enabled', (SELECT COUNT(*) FROM public.items
                WHERE sync_enabled IS TRUE
                  AND consignor_id = public.shopify_sync_consignor_id()),
    'outbox', (
      SELECT jsonb_build_object(
        'pending', COUNT(*) FILTER (WHERE status = 'pending'),
        'sending', COUNT(*) FILTER (WHERE status = 'sending'),
        'sent', COUNT(*) FILTER (WHERE status = 'sent'),
        'failed', COUNT(*) FILTER (WHERE status = 'failed'),
        'needs_review', COUNT(*) FILTER (WHERE status = 'needs_review'),
        'voided', COUNT(*) FILTER (WHERE status = 'voided')
      )
      FROM public.shopify_outbox
    ),
    'last_push_at', (SELECT MAX(sent_at) FROM public.shopify_outbox WHERE status = 'sent'),
    'last_webhook_at', (SELECT MAX(received_at) FROM public.shopify_webhook_events),
    'last_reconcile_at', (SELECT MAX(created_at) FROM public.sync_log WHERE direction = 'reconcile'),
    'stranded', (
      SELECT COUNT(*) FROM public.shopify_outbox o
      WHERE o.status = 'pending'
        AND NOT public.shopify_outbox_row_eligible(o.item_id, o.shopify_inventory_item_id, o.reason)
    ),
    'open_alerts', (SELECT COUNT(*) FROM public.shopify_sync_alerts WHERE acknowledged_at IS NULL)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- Privileges. Supabase default privileges grant EXECUTE to anon/authenticated/
-- service_role explicitly, so revoke those by name as well as PUBLIC.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.shopify_outbox_row_eligible(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.shopify_undelivered_delta(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_shopify_inventory_level(text, integer, timestamptz, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.shopify_outbox_housekeeping() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_shopify_outbox(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_shopify_outbox(uuid, integer, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_shopify_outbox(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_shopify_outbox(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.shopify_reconcile_candidates(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.shopify_linked_item_count() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_linked_item_count() TO service_role;
REVOKE ALL ON FUNCTION public.shopify_sync_status() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.shopify_outbox_row_eligible(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_undelivered_delta(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_shopify_inventory_level(text, integer, timestamptz, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_outbox_housekeeping() TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_shopify_outbox(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_shopify_outbox(uuid, integer, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_shopify_outbox(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_shopify_outbox(uuid, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_reconcile_candidates(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_sync_status() TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_sync_status() TO authenticated;
