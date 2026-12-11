-- Support for the Shopify sync admin page. Idempotent: safe to re-apply.
--   1. shopify_config.last_reconcile_run_at + shopify_mark_reconcile_run(): when a check against Shopify last COMPLETED.
--   2. shopify_sync_status(): also returns last_reconcile_run_at (otherwise unchanged).
--   3. resolve_shopify_outbox(): a failed change whose outcome is unknown can be resolved like one needing review.
--   4. shopify_snapshot_batches(): the recovery points, newest first, always with the newest setup point.
--   5. sync_log: admin read only (it was writable by any logged-in session).

-- ---------------------------------------------------------------------------
-- 1. When did a check against Shopify last complete?
-- ---------------------------------------------------------------------------
ALTER TABLE public.shopify_config ADD COLUMN IF NOT EXISTS last_reconcile_run_at timestamptz;

CREATE OR REPLACE FUNCTION public.shopify_mark_reconcile_run()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.shopify_config SET last_reconcile_run_at = now() WHERE is_active;
$$;

REVOKE ALL ON FUNCTION public.shopify_mark_reconcile_run() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_mark_reconcile_run() TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Admin status summary: the latest definition (20261210122000) plus last_reconcile_run_at.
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
    'last_reconcile_run_at', (SELECT c.last_reconcile_run_at FROM public.shopify_config c WHERE c.is_active LIMIT 1),
    'stranded', (
      SELECT COUNT(*) FROM public.shopify_outbox o
      WHERE o.status = 'pending'
        AND NOT public.shopify_outbox_row_eligible(o.item_id, o.shopify_inventory_item_id, o.reason)
    ),
    'open_alerts', (SELECT COUNT(*) FROM public.shopify_sync_alerts WHERE acknowledged_at IS NULL)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_sync_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_sync_status() TO service_role;
GRANT EXECUTE ON FUNCTION public.shopify_sync_status() TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. resolve_shopify_outbox: the latest definition (20261210123000); the only change is the status check,
--    which now also accepts a failed change whose outcome is unknown.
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
  IF NOT (v_row.status = 'needs_review' OR (v_row.status = 'failed' AND v_row.had_unknown_outcome)) THEN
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

REVOKE ALL ON FUNCTION public.resolve_shopify_outbox(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_shopify_outbox(uuid, text) TO service_role;

-- ---------------------------------------------------------------------------
-- 4. Recovery points, one row per batch, newest first. `kind` comes from the note the writers leave:
--    snapshot_shopify_sync leaves it empty (a setup point); enable_items sets 'pre-enable';
--    restore_shopify_sync_snapshot sets 'pre-restore of <batch>'. Setup rule: a point is a setup point ONLY when its
--    note is NULL or empty; any labelled point is never a setup point. The newest setup point is always included.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_snapshot_batches(p_limit integer DEFAULT 50)
RETURNS TABLE (batch_id uuid, created_at timestamptz, kind text, note text, item_count integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
BEGIN
  IF NOT (public.is_admin() OR COALESCE(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Only an admin can list recovery points';
  END IF;

  RETURN QUERY
  WITH batches AS (
    SELECT s.batch_id AS b,
           MIN(s.created_at) AS at,
           MIN(s.note) AS n,
           COUNT(*)::integer AS cnt
    FROM public.shopify_sync_snapshots s
    GROUP BY s.batch_id
  ),
  typed AS (
    SELECT b, at, n, cnt,
           CASE
             WHEN n IS NULL OR n = '' THEN 'setup'
             WHEN n = 'pre-enable' THEN 'pre_enable'
             WHEN n LIKE 'pre-restore%' THEN 'pre_restore'
             ELSE 'other'
           END AS k
    FROM batches
  ),
  newest AS (
    SELECT * FROM typed ORDER BY at DESC, b LIMIT v_limit
  ),
  newest_setup AS (
    SELECT * FROM typed WHERE k = 'setup' ORDER BY at DESC, b LIMIT 1
  ),
  picked AS (
    SELECT * FROM newest
    UNION
    SELECT * FROM newest_setup
  )
  SELECT p.b, p.at, p.k, p.n, p.cnt
  FROM picked p
  ORDER BY p.at DESC, p.b;
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_snapshot_batches(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_snapshot_batches(integer) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. sync_log: admins read; nobody writes from a client role (the SECURITY DEFINER sync functions and the
--    service role keep writing). Migrations 039/040 had left it open to any logged-in session.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sync_log'
  LOOP
    EXECUTE format('DROP POLICY %I ON public.sync_log', pol.policyname);
  END LOOP;
END $$;

ALTER TABLE public.sync_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sync_log FROM anon, authenticated;
GRANT SELECT ON public.sync_log TO authenticated;

CREATE POLICY "Admins read sync_log"
ON public.sync_log
FOR SELECT
TO authenticated
USING (public.is_admin());

-- ---------------------------------------------------------------------------
-- 6. snapshot_shopify_sync gets an optional note, so a labelled recovery point is created already labelled
--    (enable_items used to create it and label it in a second step). Latest definition (20261210123000)
--    verbatim, plus the p_note parameter written into the inserted rows. The one-argument signature is
--    dropped so no overload stays; callers that pass only p_levels (restore_shopify_sync_snapshot) get NULL.
--    A NULL or empty note is what makes a point a setup point (see shopify_snapshot_batches).
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.snapshot_shopify_sync(jsonb);

CREATE OR REPLACE FUNCTION public.snapshot_shopify_sync(p_levels jsonb, p_note text DEFAULT NULL)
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

  INSERT INTO public.shopify_sync_snapshots (batch_id, item_id, item_row, shopify_available, outbox_state, note)
  SELECT v_batch, i.id, to_jsonb(i), l.available,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'id', o.id,
                    'status', CASE WHEN o.status = 'sending' THEN 'pending' ELSE o.status END)
                  ORDER BY o.created_at, o.id)
           FROM public.shopify_outbox o
           WHERE o.item_id = i.id
             AND o.status IN ('pending', 'sending', 'failed', 'needs_review')
         ), '[]'::jsonb),
         p_note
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

REVOKE ALL ON FUNCTION public.snapshot_shopify_sync(jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_shopify_sync(jsonb, text) TO service_role;

-- ---------------------------------------------------------------------------
-- 7. Waiting changes the server itself will never send. Uses the same rule as the status count and the worker
--    (public.shopify_outbox_row_eligible), so the list and the number always agree. `cause` says why, checked in this
--    order: item_gone (no item row), not_configured (no active configuration), other_vendor (item belongs to
--    another consignor), sync_off (item has sync off), linked_elsewhere (item is linked to a different Shopify item).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_stranded_outbox(p_limit integer DEFAULT 200)
RETURNS TABLE (
  id uuid,
  item_id uuid,
  sku text,
  name text,
  delta integer,
  created_at timestamptz,
  reason text,
  is_reversal boolean,
  shopify_inventory_item_id text,
  cause text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
  v_consignor uuid;
BEGIN
  IF NOT (public.is_admin() OR COALESCE(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Only an admin can list stranded changes';
  END IF;

  SELECT c.consignor_id INTO v_consignor FROM public.shopify_config c WHERE c.is_active LIMIT 1;

  RETURN QUERY
  SELECT o.id, o.item_id, it.sku::text, it.name::text, o.delta, o.created_at, o.reason,
         COALESCE(o.reason = 'reversal', false) AS is_reversal,
         o.shopify_inventory_item_id,
         CASE
           WHEN it.id IS NULL THEN 'item_gone'
           WHEN v_consignor IS NULL THEN 'not_configured'
           WHEN it.consignor_id IS DISTINCT FROM v_consignor THEN 'other_vendor'
           WHEN it.sync_enabled IS NOT TRUE THEN 'sync_off'
           ELSE 'linked_elsewhere'
         END AS cause
  FROM public.shopify_outbox o
  LEFT JOIN public.items it ON it.id = o.item_id
  WHERE o.status = 'pending'
    AND NOT public.shopify_outbox_row_eligible(o.item_id, o.shopify_inventory_item_id, o.reason)
  ORDER BY o.created_at DESC, o.id
  LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_stranded_outbox(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_stranded_outbox(integer) TO authenticated, service_role;
