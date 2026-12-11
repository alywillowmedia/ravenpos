-- The sync must never stop silently. Idempotent: safe to re-apply. Never modifies or deletes existing rows.
--   1. A new alert kind, sync_stalled: changes have been waiting too long, or the delivery job failed outright.
--   2. shopify_sync_health(): one read the scheduled check makes at its start (before it talks to Shopify)
--      to decide whether to raise sync_stalled, and whether changes that gave up are still unannounced.
--   3. shopify_outbox_housekeeping() also says how many rows it moved to failed and to needs_review, so the
--      caller can raise the matching alert (rows that pass the 12 hour retry window used to expire quietly).

-- ---------------------------------------------------------------------------
-- 1. Alert kinds: the list from 20261210124500_shopify_alert_kinds.sql plus sync_stalled.
-- ---------------------------------------------------------------------------
ALTER TABLE public.shopify_sync_alerts
  DROP CONSTRAINT IF EXISTS shopify_sync_alerts_kind_check;

ALTER TABLE public.shopify_sync_alerts
  ADD CONSTRAINT shopify_sync_alerts_kind_check
  CHECK (kind IN ('sync_paused', 'outbox_failed', 'outbox_needs_review',
                  'webhook_recreated', 'scope_check_failed', 'variant_missing',
                  'reconcile_failed', 'sync_stalled'));

-- ---------------------------------------------------------------------------
-- 2. shopify_sync_health(): admins and the service role only.
--    paused                     sync is paused, or there is no active configuration
--    synced_items               items with sync on (the single definition: sync_enabled and the sync vendor)
--    oldest_pending_age_seconds age of the oldest pending change the worker would deliver
--                               (shopify_outbox_row_eligible, the rule claim uses); null when there is none
--    failed, needs_review       changes in those states
--    unacknowledged_alerts      open alerts, and unacknowledged_by_kind: {kind: count}
--    last_reconcile_run_at      when a check against Shopify last completed
--    stalled                    not paused AND at least one item has sync on AND the oldest deliverable
--                               pending change is older than 30 minutes
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_sync_health()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_paused boolean;
  v_last_run timestamptz;
  v_synced integer;
  v_oldest_age numeric;
  v_failed integer;
  v_review integer;
  v_open integer;
  v_by_kind jsonb;
BEGIN
  IF NOT (public.is_admin() OR COALESCE(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Only an admin can read the sync health';
  END IF;

  SELECT c.sync_paused IS NOT FALSE, c.last_reconcile_run_at
  INTO v_paused, v_last_run
  FROM public.shopify_config c
  WHERE c.is_active
  LIMIT 1;
  v_paused := COALESCE(v_paused, true);

  SELECT COUNT(*)::integer INTO v_synced
  FROM public.items i
  WHERE i.sync_enabled IS TRUE
    AND i.consignor_id = public.shopify_sync_consignor_id();

  SELECT EXTRACT(EPOCH FROM (now() - MIN(o.created_at)))
  INTO v_oldest_age
  FROM public.shopify_outbox o
  WHERE o.status = 'pending'
    AND public.shopify_outbox_row_eligible(o.item_id, o.shopify_inventory_item_id, o.reason);

  SELECT COUNT(*) FILTER (WHERE o.status = 'failed')::integer,
         COUNT(*) FILTER (WHERE o.status = 'needs_review')::integer
  INTO v_failed, v_review
  FROM public.shopify_outbox o
  WHERE o.status IN ('failed', 'needs_review');

  SELECT COALESCE(jsonb_object_agg(k.kind, k.n), '{}'::jsonb)
  INTO v_by_kind
  FROM (
    SELECT a.kind, COUNT(*)::integer AS n
    FROM public.shopify_sync_alerts a
    WHERE a.acknowledged_at IS NULL
    GROUP BY a.kind
  ) k;
  SELECT COUNT(*)::integer INTO v_open FROM public.shopify_sync_alerts a WHERE a.acknowledged_at IS NULL;

  RETURN jsonb_build_object(
    'paused', v_paused,
    'synced_items', v_synced,
    'oldest_pending_age_seconds', v_oldest_age,
    'failed', v_failed,
    'needs_review', v_review,
    'unacknowledged_alerts', v_open,
    'unacknowledged_by_kind', v_by_kind,
    'last_reconcile_run_at', v_last_run,
    'stalled', (NOT v_paused AND v_synced > 0 AND COALESCE(v_oldest_age, 0) > 1800)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_sync_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_sync_health() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Housekeeping. Latest definition: 20261210122000_shopify_sync_core_rpcs.sql. The only change: the expiry
--    step counts where its rows went (expired_failed, expired_needs_review); `requeued` and `expired` are as before.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_outbox_housekeeping()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_requeued integer;
  v_expired_failed integer;
  v_expired_review integer;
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
  WITH expired AS (
    UPDATE public.shopify_outbox
    SET status = CASE WHEN had_unknown_outcome THEN 'needs_review' ELSE 'failed' END
    WHERE status = 'pending'
      AND first_attempt_at < now() - interval '12 hours'
    RETURNING status
  )
  SELECT COUNT(*) FILTER (WHERE status = 'failed')::integer,
         COUNT(*) FILTER (WHERE status = 'needs_review')::integer
  INTO v_expired_failed, v_expired_review
  FROM expired;

  RETURN jsonb_build_object(
    'requeued', v_requeued,
    'expired', v_expired_failed + v_expired_review,
    'expired_failed', v_expired_failed,
    'expired_needs_review', v_expired_review
  );
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_outbox_housekeeping() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_outbox_housekeeping() TO service_role;
