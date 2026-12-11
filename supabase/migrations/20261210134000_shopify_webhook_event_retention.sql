-- Webhook event log retention.
-- Idempotent: safe to re-apply. Removes only webhook event log rows older than 30 days; recovery points
-- (shopify_sync_snapshots) are never purged.
--   1. Index (inventory_item_id, received_at) for per-item lookups, and received_at for the purge.
--   2. shopify_outbox_housekeeping() also removes webhook events older than 30 days, at most 5000 per run
--      (it runs every minute, so a backlog clears quickly without one long delete). Shopify retries a
--      webhook for at most 48 hours, so duplicate detection by webhook id is unaffected.
--      Re-created from 20261210131000; the body is otherwise verbatim and the result shape is unchanged.

CREATE INDEX IF NOT EXISTS shopify_webhook_events_item_received_idx
  ON public.shopify_webhook_events (inventory_item_id, received_at);
CREATE INDEX IF NOT EXISTS shopify_webhook_events_received_at_idx
  ON public.shopify_webhook_events (received_at);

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

  -- Webhook event log: keep 30 days, oldest removed first, at most 5000 per run.
  DELETE FROM public.shopify_webhook_events e
  WHERE e.webhook_id IN (
    SELECT o.webhook_id
    FROM public.shopify_webhook_events o
    WHERE o.received_at < now() - interval '30 days'
    ORDER BY o.received_at
    LIMIT 5000
  );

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
