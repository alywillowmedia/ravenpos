-- adjust_synced_item_quantity becomes idempotent per request id.
-- Idempotent: safe to re-apply. Never modifies or deletes existing rows (the new column starts NULL).
--
-- Why: a quantity change whose response is lost (flaky Wi-Fi) used to be applied again when the person
-- retried, and RavenPOS and Shopify then agreed on the doubled count, so no check could ever see it.
-- Now every client call carries a request id, generated once per user intent and reused on every retry.
-- The queue row the change creates is stamped with that id (unique), so a second call with the same id
-- finds it and answers with a replay instead of applying the change again.

-- ---------------------------------------------------------------------------
-- 1. shopify_outbox.request_id: NULL for every row not created by the adjust RPC (sales, reversals,
--    resends, restores), unique when present.
-- ---------------------------------------------------------------------------
ALTER TABLE public.shopify_outbox ADD COLUMN IF NOT EXISTS request_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS shopify_outbox_request_id_key
  ON public.shopify_outbox (request_id)
  WHERE request_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. The queue trigger stamps the request id. Latest definition: 20261210121000_shopify_sync_quantity_paths.sql;
--    the only change is the request_id column, read from the transaction-local setting the adjust RPC sets
--    (exactly as the reason already is). Every other write leaves the setting empty, so the row gets NULL.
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
-- 3. adjust_synced_item_quantity(p_item_id, p_delta, p_reason, p_request_id).
--    Latest previous definition: 20261210129000_shopify_other_vendor_guard_all_roles.sql.
--    Changes: a fourth REQUIRED parameter p_request_id; the result is jsonb {"quantity", "replayed"}
--    (it was the bare new quantity) so a replay can say so; a replay check after the access check;
--    the request id reaches the trigger through a transaction-local setting; a unique_violation
--    (two calls with the same id racing on different items) is answered like the replay check.
--    The three-argument signature is dropped so exactly one function of this name exists.
--
--    Concurrency: the function locks the item row (FOR UPDATE) before it looks for the request id.
--    Two calls with the same id for the same item therefore run one after the other: the second waits
--    for the first to commit, and its replay lookup (a new statement, so a new snapshot under READ
--    COMMITTED) sees the first call's queue row and answers with a replay. Calls for different items do
--    not share a lock; the unique index makes the second insert fail and the handler answers it.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.adjust_synced_item_quantity(uuid, integer, text);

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

  SELECT * INTO v_item FROM public.items WHERE id = p_item_id FOR UPDATE;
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

  -- Already applied under this request id: change nothing, report the item's current count.
  SELECT o.item_id, o.delta INTO v_prior FROM public.shopify_outbox o WHERE o.request_id = p_request_id;
  IF FOUND THEN
    IF v_prior.item_id IS DISTINCT FROM p_item_id OR v_prior.delta IS DISTINCT FROM p_delta THEN
      RAISE EXCEPTION 'Request id reused for a different change'
        USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('quantity', v_item.quantity, 'replayed', true);
  END IF;

  IF v_item.sync_enabled IS NOT TRUE
     OR v_item.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id() THEN
    RAISE EXCEPTION 'Item is not synced with Shopify';
  END IF;
  IF p_delta IS NULL OR p_delta = 0 THEN
    RAISE EXCEPTION 'Adjustment cannot be zero';
  END IF;

  BEGIN
    PERFORM set_config('ravenpos.quantity_reason', COALESCE(p_reason, ''), true);
    PERFORM set_config('ravenpos.quantity_request_id', p_request_id::text, true);
    UPDATE public.items SET quantity = COALESCE(quantity, 0) + p_delta WHERE id = p_item_id
    RETURNING quantity INTO v_new;
    PERFORM set_config('ravenpos.quantity_request_id', '', true);
    PERFORM set_config('ravenpos.quantity_reason', '', true);
  EXCEPTION WHEN unique_violation THEN
    -- Another call with the same id committed first (the block's changes, settings included, are undone).
    SELECT o.item_id, o.delta INTO v_prior FROM public.shopify_outbox o WHERE o.request_id = p_request_id;
    IF NOT FOUND OR v_prior.item_id IS DISTINCT FROM p_item_id OR v_prior.delta IS DISTINCT FROM p_delta THEN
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
