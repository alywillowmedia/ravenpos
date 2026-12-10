-- Shopify inventory sync for one vendor (Alywillow): schema foundation and link guard.
-- Idempotent: safe to re-apply.

-- ---------------------------------------------------------------------------
-- The one vendor the sync belongs to. A "synced item" everywhere in SQL is
-- sync_enabled IS TRUE AND consignor_id = public.shopify_sync_consignor_id(); flags left on
-- other vendors' items by the retired sync are inert. Same literal as the shopify_config
-- CHECK and the index predicate below (those cannot call a function). Not secret, and the
-- item triggers are not SECURITY DEFINER, so every client role needs EXECUTE (a missing
-- grant would make every items UPDATE fail while planning the trigger).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_sync_consignor_id()
RETURNS uuid
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'::uuid $$;

REVOKE ALL ON FUNCTION public.shopify_sync_consignor_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.shopify_sync_consignor_id() TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Pre-flight, before anything else changes: the unique index on
-- items.shopify_inventory_item_id below covers the sync consignor's rows only. Duplicates
-- among THOSE rows would abort it; say so plainly (counts only) instead of failing with a
-- bare index error. Legacy flags on other vendors' items are never counted or changed.
-- Nothing is modified or deleted. Owner-only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_assert_no_duplicate_links()
RETURNS void
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_dupes integer;
BEGIN
  SELECT COUNT(*) INTO v_dupes FROM (
    SELECT shopify_inventory_item_id FROM public.items
    WHERE shopify_inventory_item_id IS NOT NULL
      AND consignor_id = public.shopify_sync_consignor_id()
    GROUP BY shopify_inventory_item_id HAVING COUNT(*) > 1
  ) d;
  IF v_dupes > 0 THEN
    RAISE EXCEPTION 'Cannot add the unique Shopify inventory item index: % inventory item ids are shared by several items of the sync vendor. Resolve the duplicates first.', v_dupes;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.shopify_assert_no_duplicate_links() FROM PUBLIC, anon, authenticated, service_role;

SELECT public.shopify_assert_no_duplicate_links();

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
-- filled. The unique index below covers the sync consignor's rows only (see the top of this file).
DO $$
BEGIN
  -- The first version of this index covered every consignor. Replace it when its predicate
  -- does not name the sync consignor. Nothing is changed in items.
  IF EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'items_shopify_inventory_item_id_key'
      AND indexdef NOT LIKE '%3b8c16cc-b807-4c03-a9ed-de7bdb74ead8%'
  ) THEN
    DROP INDEX public.items_shopify_inventory_item_id_key;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS items_shopify_inventory_item_id_key
  ON public.items (shopify_inventory_item_id)
  WHERE shopify_inventory_item_id IS NOT NULL
    AND consignor_id = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8';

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
  -- Legacy flags on other vendors' items are inert. For a row that is not of the sync
  -- consignor before or after the update, anything is allowed except setting sync_enabled
  -- or putting a new non-NULL Shopify id on it; clearing and unrelated edits (including a
  -- move between two non-sync vendors) pass.
  IF TG_OP = 'UPDATE'
     AND OLD.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id()
     AND NEW.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id() THEN
    IF (NEW.sync_enabled IS TRUE AND OLD.sync_enabled IS NOT TRUE)
       OR (NEW.shopify_product_id IS NOT NULL AND NEW.shopify_product_id IS DISTINCT FROM OLD.shopify_product_id)
       OR (NEW.shopify_variant_id IS NOT NULL AND NEW.shopify_variant_id IS DISTINCT FROM OLD.shopify_variant_id)
       OR (NEW.shopify_inventory_item_id IS NOT NULL
           AND NEW.shopify_inventory_item_id IS DISTINCT FROM OLD.shopify_inventory_item_id) THEN
      RAISE EXCEPTION 'Shopify sync is limited to the configured vendor';
    END IF;
    RETURN NEW;
  END IF;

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
    v_old_linked := OLD.sync_enabled IS TRUE
      OR OLD.shopify_product_id IS NOT NULL
      OR OLD.shopify_variant_id IS NOT NULL
      OR OLD.shopify_inventory_item_id IS NOT NULL;
    IF v_old_linked
       OR NEW.sync_enabled IS TRUE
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
