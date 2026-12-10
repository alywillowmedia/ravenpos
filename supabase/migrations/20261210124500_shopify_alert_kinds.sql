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

-- The store name is interpolated into a host name by the Shopify client: only a plain handle
-- may be stored (an admin can write this table directly). Same pattern as the client's.
ALTER TABLE public.shopify_config
  DROP CONSTRAINT IF EXISTS shopify_config_store_name_format;
ALTER TABLE public.shopify_config
  ADD CONSTRAINT shopify_config_store_name_format
  CHECK (store_name ~ '^[a-z0-9][a-z0-9-]{0,59}$');
