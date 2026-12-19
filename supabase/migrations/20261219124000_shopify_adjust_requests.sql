-- adjust_synced_item_quantity remembers every request id it applied, outside the queue.
-- Additive and idempotent: safe to re-apply. Never modifies or deletes existing rows.
--
-- Why: the replay check (20261210130000_shopify_adjust_request_id.sql) found an earlier call only through
-- the shopify_outbox row stamped with its request id. Since 20261219120000_shopify_packs_core.sql the queue
-- trigger writes no row for an unsupported bundle (pack_unsupported_reason set) or for an inactive pack
-- (a synced pack whose single is not synced), yet the RPC still adjusts both. With no row to find, a retry
-- (useRefunds retries on its own; the editor promises a retry is safe) was applied a second time.
-- Now every applied call records (request_id, item, resolved target, resolved delta) in
-- shopify_adjust_requests in the same transaction, and the replay check looks there as well.
--
-- Creating the table adds a foreign key to public.items, which needs a short lock on items. Rather than
-- queue behind a long transaction (and hold up every register and public page meanwhile), give up after
-- five seconds: the whole file then fails with nothing applied, and can simply be run again.

SET lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. shopify_adjust_requests: one row per applied adjustment. Read and written only by the
--    SECURITY DEFINER RPC below (RLS on, no policies, no client grants).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shopify_adjust_requests (
  request_id uuid PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES public.items(id) ON DELETE CASCADE,
  target_item_id uuid NOT NULL,
  delta integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.shopify_adjust_requests IS
  'Request ids applied by adjust_synced_item_quantity: item passed in, resolved target and resolved delta. '
  'A second call with the same id is a replay. Written only by that RPC.';

ALTER TABLE public.shopify_adjust_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.shopify_adjust_requests FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. adjust_synced_item_quantity. Latest previous definition: 20261219121000_shopify_packs_stock_paths.sql.
--    Changes: after the queue-row replay check (kept, so ids applied before this deploy still replay),
--    a second replay check against shopify_adjust_requests with the same rules (same target and delta:
--    replay; otherwise: refused); every applied call inserts its row inside the same block as the UPDATE;
--    the unique_violation handler looks in shopify_adjust_requests first, then the queue.
--
--    Concurrency is unchanged: the target row is locked before either lookup, so two calls with the same
--    id and target run one after the other and the second sees the first's row. Calls on different
--    targets race on the primary key (or the queue's unique index); the handler answers that.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.adjust_synced_item_quantity(
  p_item_id uuid,
  p_delta integer,
  p_reason text,
  p_request_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.items%ROWTYPE;
  v_target public.items%ROWTYPE;
  v_target_id uuid;
  v_target_delta integer;
  v_new integer;
  v_prior record;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('manual_edit', 'bulk_edit', 'scan_inventory', 'refund_restock') THEN
    RAISE EXCEPTION 'Invalid adjustment reason: must be one of manual_edit, bulk_edit, scan_inventory, refund_restock'
      USING ERRCODE = '22023';
  END IF;
  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'A request id is required'
      USING ERRCODE = '22023';
  END IF;

  -- Read the item passed in without a lock, resolve where the stock really moves, then lock that row
  -- (the single, for an active pack). The single is always locked first; its packs follow in id order
  -- inside items_pack_refresh.
  SELECT * INTO v_item FROM public.items WHERE id = p_item_id;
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

  -- A zero delta is checked before resolving: the resolved delta would be zero too.
  SELECT r.target_item_id, r.target_quantity INTO v_target_id, v_target_delta
  FROM public.resolve_stock_target(p_item_id, COALESCE(p_delta, 0)) r;

  SELECT * INTO v_target FROM public.items WHERE id = v_target_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  IF v_target.id IS DISTINCT FROM v_item.id AND NOT (
    public.is_admin()
    OR public.current_employee_id() IS NOT NULL
    OR (public.get_user_role() = 'vendor'
        AND public.get_user_consignor_id() IS NOT DISTINCT FROM v_target.consignor_id)
  ) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  -- Already applied under this request id: change nothing, report the passed item's current count.
  -- The queue row is on the resolved target with the resolved delta.
  SELECT o.item_id, o.delta INTO v_prior FROM public.shopify_outbox o WHERE o.request_id = p_request_id;
  IF FOUND THEN
    IF v_prior.item_id IS DISTINCT FROM v_target.id OR v_prior.delta IS DISTINCT FROM v_target_delta THEN
      RAISE EXCEPTION 'Request id reused for a different change'
        USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('quantity',
      (SELECT i.quantity FROM public.items i WHERE i.id = p_item_id), 'replayed', true);
  END IF;

  -- The same check against the request record, which exists even when no queue row was written
  -- (unsupported bundles, inactive packs).
  SELECT r.target_item_id, r.delta INTO v_prior FROM public.shopify_adjust_requests r WHERE r.request_id = p_request_id;
  IF FOUND THEN
    IF v_prior.target_item_id IS DISTINCT FROM v_target.id OR v_prior.delta IS DISTINCT FROM v_target_delta THEN
      RAISE EXCEPTION 'Request id reused for a different change'
        USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('quantity',
      (SELECT i.quantity FROM public.items i WHERE i.id = p_item_id), 'replayed', true);
  END IF;

  IF v_item.sync_enabled IS NOT TRUE
     OR v_item.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id()
     OR v_target.sync_enabled IS NOT TRUE
     OR v_target.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id() THEN
    RAISE EXCEPTION 'Item is not synced with Shopify';
  END IF;
  IF p_delta IS NULL OR p_delta = 0 THEN
    RAISE EXCEPTION 'Adjustment cannot be zero';
  END IF;

  BEGIN
    PERFORM set_config('ravenpos.quantity_reason', COALESCE(p_reason, ''), true);
    PERFORM set_config('ravenpos.quantity_request_id', p_request_id::text, true);
    UPDATE public.items SET quantity = COALESCE(quantity, 0) + v_target_delta WHERE id = v_target.id;
    INSERT INTO public.shopify_adjust_requests (request_id, item_id, target_item_id, delta)
    VALUES (p_request_id, p_item_id, v_target.id, v_target_delta);
    SELECT i.quantity INTO v_new FROM public.items i WHERE i.id = p_item_id;
    PERFORM set_config('ravenpos.quantity_request_id', '', true);
    PERFORM set_config('ravenpos.quantity_reason', '', true);
  EXCEPTION WHEN unique_violation THEN
    -- Another call with the same id committed first (the block's changes, settings included, are undone).
    SELECT r.target_item_id AS item_id, r.delta INTO v_prior
    FROM public.shopify_adjust_requests r WHERE r.request_id = p_request_id;
    IF NOT FOUND THEN
      SELECT o.item_id, o.delta INTO v_prior FROM public.shopify_outbox o WHERE o.request_id = p_request_id;
    END IF;
    IF NOT FOUND OR v_prior.item_id IS DISTINCT FROM v_target.id OR v_prior.delta IS DISTINCT FROM v_target_delta THEN
      RAISE EXCEPTION 'Request id reused for a different change'
        USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object(
      'quantity', (SELECT i.quantity FROM public.items i WHERE i.id = p_item_id),
      'replayed', true);
  END;
  RETURN jsonb_build_object('quantity', v_new, 'replayed', false);
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text, uuid) TO service_role;

RESET lock_timeout;
