-- Shopify sync alerts: a reconcile_failed kind, and an `emailed` flag so the hourly email
-- dedupe means "an email went out for this kind in the last hour" (not "a row exists").
-- Idempotent: safe to re-apply.

ALTER TABLE public.shopify_sync_alerts
  DROP CONSTRAINT IF EXISTS shopify_sync_alerts_kind_check;

ALTER TABLE public.shopify_sync_alerts
  ADD CONSTRAINT shopify_sync_alerts_kind_check
  CHECK (kind IN ('sync_paused', 'outbox_failed', 'outbox_needs_review',
                  'webhook_recreated', 'scope_check_failed', 'variant_missing',
                  'reconcile_failed'));

ALTER TABLE public.shopify_sync_alerts
  ADD COLUMN IF NOT EXISTS emailed boolean NOT NULL DEFAULT false;

-- Supports the recent-delivery check in apply_shopify_inventory_level (reconcile source).
CREATE INDEX IF NOT EXISTS shopify_outbox_recent_sent_idx
  ON public.shopify_outbox (shopify_inventory_item_id, sent_at)
  WHERE status = 'sent';

-- The store name is interpolated into a host name by the Shopify client: an ACTIVE config may only
-- hold a plain handle (an admin can write this table directly). shopify_config is a legacy table
-- that the old setup page filled with whatever was typed ('Alywillow', 'x.myshopify.com',
-- 'https://x.myshopify.com/'), so existing rows are normalised first, any active row that is still
-- not a plain handle is deactivated (never deleted), and the constraint then covers active rows
-- only: inactive legacy rows can keep odd names without blocking the migration or later updates.
CREATE OR REPLACE FUNCTION public.shopify_normalize_store_name(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  -- trim, lower-case, drop a leading http(s)://, drop everything from the first '/', drop .myshopify.com
  SELECT regexp_replace(
           regexp_replace(
             regexp_replace(lower(btrim(p, E' \t\r\n')), '^https?://', ''),
             '/.*$', ''),
           '\.myshopify\.com$', '')
$$;

REVOKE ALL ON FUNCTION public.shopify_normalize_store_name(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shopify_normalize_store_name(text) TO service_role;

ALTER TABLE public.shopify_config
  DROP CONSTRAINT IF EXISTS shopify_config_store_name_format;

UPDATE public.shopify_config
SET store_name = public.shopify_normalize_store_name(store_name)
WHERE store_name IS DISTINCT FROM public.shopify_normalize_store_name(store_name);

DO $$
DECLARE
  v_deactivated integer;
BEGIN
  UPDATE public.shopify_config
  SET is_active = false
  WHERE is_active IS TRUE
    AND store_name !~ '^[a-z0-9][a-z0-9-]{0,59}$';
  GET DIAGNOSTICS v_deactivated = ROW_COUNT;
  IF v_deactivated > 0 THEN
    RAISE NOTICE 'Deactivated % shopify_config row(s) whose store name is not a plain Shopify handle', v_deactivated;
  END IF;
END $$;

-- is_active NULL counts as inactive (the unique index and every reader test is_active = true).
ALTER TABLE public.shopify_config
  ADD CONSTRAINT shopify_config_store_name_format
  CHECK (is_active IS NOT TRUE OR store_name ~ '^[a-z0-9][a-z0-9-]{0,59}$');
