-- Shopify sync quantity paths: stale-write guard, outbox trigger, adjust RPC.
-- Idempotent: safe to re-apply. Every trigger is a no-op for items that are not
-- synced (sync_enabled and the sync consignor; legacy flags elsewhere are inert).

-- ---------------------------------------------------------------------------
-- Best-effort worker kick. Never raises; silent when pg_net or settings are missing.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kick_shopify_sync_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_url text;
  v_secret text;
BEGIN
  BEGIN
    v_url := NULLIF(current_setting('app.settings.supabase_url', true), '');
    v_secret := NULLIF(current_setting('app.settings.shopify_sync_cron_secret', true), '');
    IF v_url IS NULL OR v_secret IS NULL THEN
      RETURN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
      RETURN;
    END IF;
    PERFORM net.http_post(
      url := v_url || '/functions/v1/shopify-sync-worker',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_secret
      ),
      body := '{}'::jsonb
    );
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.kick_shopify_sync_worker() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.kick_shopify_sync_worker() TO service_role;

ALTER TABLE public.shopify_outbox ADD COLUMN IF NOT EXISTS reason text;

-- ---------------------------------------------------------------------------
-- Guard: client roles may not set an absolute quantity on a synced item.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.items_shopify_quantity_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.sync_enabled IS TRUE
     AND OLD.consignor_id = public.shopify_sync_consignor_id()
     AND NEW.quantity IS DISTINCT FROM OLD.quantity
     AND current_user IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'This item is synced with Shopify. Use an adjustment instead of setting the quantity.'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS items_shopify_quantity_guard ON public.items;
CREATE TRIGGER items_shopify_quantity_guard
  BEFORE UPDATE ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_shopify_quantity_guard();

REVOKE ALL ON FUNCTION public.items_shopify_quantity_guard() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Outbox: record every quantity change on a synced item as a delta.
-- SECURITY DEFINER because client roles have no write access to shopify_outbox.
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
      INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, reason)
      VALUES (NEW.id, NEW.shopify_inventory_item_id, v_delta,
              NULLIF(current_setting('ravenpos.quantity_reason', true), ''));
      PERFORM public.kick_shopify_sync_worker();
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS items_shopify_outbox ON public.items;
CREATE TRIGGER items_shopify_outbox
  AFTER UPDATE OF quantity ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_shopify_outbox();

REVOKE ALL ON FUNCTION public.items_shopify_outbox() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Relative adjustment for synced items.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.adjust_synced_item_quantity(
  p_item_id uuid,
  p_delta integer,
  p_reason text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.items%ROWTYPE;
  v_new integer;
BEGIN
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

  IF v_item.sync_enabled IS NOT TRUE
     OR v_item.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id() THEN
    RAISE EXCEPTION 'Item is not synced with Shopify';
  END IF;
  IF p_delta IS NULL OR p_delta = 0 THEN
    RAISE EXCEPTION 'Adjustment cannot be zero';
  END IF;

  PERFORM set_config('ravenpos.quantity_reason', COALESCE(p_reason, ''), true);
  UPDATE public.items SET quantity = COALESCE(quantity, 0) + p_delta WHERE id = p_item_id
  RETURNING quantity INTO v_new;
  PERFORM set_config('ravenpos.quantity_reason', '', true);
  RETURN v_new;
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text) TO authenticated;
