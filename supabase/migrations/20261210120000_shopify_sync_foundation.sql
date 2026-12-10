-- Shopify inventory sync for one vendor (Alywillow): schema foundation and link guard.
-- Idempotent: safe to re-apply.

-- ---------------------------------------------------------------------------
-- shopify_config: tied to one consignor, paused by default, admin-only.
-- Rows written by the old setup page are kept: on the first run they are attributed to the
-- Alywillow consignor and deactivated (the old integration's settings are not this feature's
-- config); nothing is deleted. The consignor column is added nullable first so existing rows
-- cannot abort the NOT NULL step.
-- ---------------------------------------------------------------------------
ALTER TABLE public.shopify_config
  ADD COLUMN IF NOT EXISTS consignor_id uuid REFERENCES public.consignors(id);

UPDATE public.shopify_config
SET consignor_id = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8',
    is_active = false
WHERE consignor_id IS NULL;

ALTER TABLE public.shopify_config ALTER COLUMN consignor_id SET NOT NULL;
ALTER TABLE public.shopify_config DROP CONSTRAINT IF EXISTS shopify_config_consignor_is_alywillow;
ALTER TABLE public.shopify_config
  ADD CONSTRAINT shopify_config_consignor_is_alywillow
  CHECK (consignor_id = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8');

ALTER TABLE public.shopify_config
  ADD COLUMN IF NOT EXISTS sync_paused boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS paused_reason text,
  ADD COLUMN IF NOT EXISTS paused_at timestamptz,
  ADD COLUMN IF NOT EXISTS webhook_subscription_id text,
  DROP COLUMN IF EXISTS webhook_secret,
  DROP COLUMN IF EXISTS consignor_name;

ALTER TABLE public.shopify_config ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'shopify_config'
  LOOP
    EXECUTE format('DROP POLICY %I ON public.shopify_config', pol.policyname);
  END LOOP;
END $$;

CREATE POLICY "Admins manage shopify_config"
ON public.shopify_config
FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

-- ---------------------------------------------------------------------------
-- items: Shopify level tracking and a unique inventory item link.
-- ---------------------------------------------------------------------------
ALTER TABLE public.items
  ADD COLUMN IF NOT EXISTS shopify_available integer,
  ADD COLUMN IF NOT EXISTS shopify_level_updated_at timestamptz;

-- items.shopify_inventory_item_id is a legacy column (migration 013) that the old import may have
-- filled. Duplicates would abort the unique index; say so plainly (counts only) instead of
-- failing with a bare index error. Nothing is changed or deleted here.
DO $$
DECLARE
  v_dupes integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'items_shopify_inventory_item_id_key'
  ) THEN
    SELECT COUNT(*) INTO v_dupes FROM (
      SELECT shopify_inventory_item_id FROM public.items
      WHERE shopify_inventory_item_id IS NOT NULL
      GROUP BY shopify_inventory_item_id HAVING COUNT(*) > 1
    ) d;
    IF v_dupes > 0 THEN
      RAISE EXCEPTION 'Cannot add the unique Shopify inventory item index: % inventory item ids are shared by several items. Resolve the legacy duplicates first.', v_dupes;
    END IF;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS items_shopify_inventory_item_id_key
  ON public.items (shopify_inventory_item_id)
  WHERE shopify_inventory_item_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- New tables.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shopify_outbox (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  item_id uuid REFERENCES public.items(id) ON DELETE SET NULL,
  shopify_inventory_item_id text NOT NULL,
  delta integer NOT NULL CHECK (delta <> 0),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'needs_review', 'voided')),
  attempts integer NOT NULL DEFAULT 0,
  had_unknown_outcome boolean NOT NULL DEFAULT false,
  first_attempt_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  last_error text,
  reverses_outbox_id uuid REFERENCES public.shopify_outbox(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);

CREATE INDEX IF NOT EXISTS shopify_outbox_status_next_attempt_idx
  ON public.shopify_outbox (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS shopify_outbox_item_id_idx
  ON public.shopify_outbox (item_id);

CREATE TABLE IF NOT EXISTS public.shopify_webhook_events (
  webhook_id text PRIMARY KEY,
  topic text,
  shop_domain text,
  inventory_item_id text,
  location_id text,
  available integer,
  shopify_updated_at timestamptz,
  outcome text NOT NULL
    CHECK (outcome IN ('applied', 'stale', 'deferred', 'wrong_location',
                       'unknown_item', 'not_enabled', 'paused', 'untracked')),
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.shopify_sync_snapshots (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  batch_id uuid NOT NULL,
  item_id uuid NOT NULL,
  item_row jsonb NOT NULL,
  shopify_available integer,
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS shopify_sync_snapshots_batch_id_idx
  ON public.shopify_sync_snapshots (batch_id);

CREATE TABLE IF NOT EXISTS public.shopify_sync_alerts (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  kind text NOT NULL
    CHECK (kind IN ('sync_paused', 'outbox_failed', 'outbox_needs_review',
                    'webhook_recreated', 'scope_check_failed', 'variant_missing')),
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz DEFAULT now(),
  acknowledged_at timestamptz
);

-- RLS: admin read only. Writes go through SECURITY DEFINER functions or the service role.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['shopify_outbox', 'shopify_webhook_events',
                             'shopify_sync_snapshots', 'shopify_sync_alerts']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', tbl);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Admins read %s" ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY "Admins read %s" ON public.%I FOR SELECT TO authenticated USING (public.is_admin())',
      tbl, tbl);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Link guard: only the configured vendor's items may be linked to Shopify.
-- SECURITY DEFINER because shopify_config is admin-only under RLS, yet vendors and
-- employees update items.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.items_shopify_link_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_config_consignor uuid;
  v_new_linked boolean;
  v_old_linked boolean := false;
BEGIN
  v_new_linked := COALESCE(NEW.sync_enabled, false)
    OR NEW.shopify_product_id IS NOT NULL
    OR NEW.shopify_variant_id IS NOT NULL
    OR NEW.shopify_inventory_item_id IS NOT NULL;

  -- On UPDATE the vendor/config check applies only when the link is being created
  -- or changed, so ordinary edits (sales, refunds, price) to an already-linked row
  -- keep working even if the config is later deactivated or removed.
  IF v_new_linked AND (
    TG_OP = 'INSERT'
    OR NEW.sync_enabled IS DISTINCT FROM OLD.sync_enabled
    OR NEW.shopify_product_id IS DISTINCT FROM OLD.shopify_product_id
    OR NEW.shopify_variant_id IS DISTINCT FROM OLD.shopify_variant_id
    OR NEW.shopify_inventory_item_id IS DISTINCT FROM OLD.shopify_inventory_item_id
    OR NEW.consignor_id IS DISTINCT FROM OLD.consignor_id
  ) THEN
    SELECT consignor_id INTO v_config_consignor
    FROM public.shopify_config
    WHERE is_active
    LIMIT 1;

    IF v_config_consignor IS NULL OR NEW.consignor_id IS DISTINCT FROM v_config_consignor THEN
      RAISE EXCEPTION 'Shopify sync is limited to the configured vendor';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.consignor_id IS DISTINCT FROM OLD.consignor_id THEN
    v_old_linked := OLD.shopify_product_id IS NOT NULL
      OR OLD.shopify_variant_id IS NOT NULL
      OR OLD.shopify_inventory_item_id IS NOT NULL;
    IF v_old_linked
       OR NEW.shopify_product_id IS NOT NULL
       OR NEW.shopify_variant_id IS NOT NULL
       OR NEW.shopify_inventory_item_id IS NOT NULL THEN
      RAISE EXCEPTION 'Shopify sync is limited to the configured vendor';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS items_shopify_link_guard ON public.items;
CREATE TRIGGER items_shopify_link_guard
  BEFORE INSERT OR UPDATE ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_shopify_link_guard();
