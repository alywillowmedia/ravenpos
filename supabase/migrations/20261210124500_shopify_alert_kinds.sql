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
