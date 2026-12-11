-- Webhook event log: indexed for per-item lookups, and housekeeping removes events older than 30 days in
-- bounded batches (migration 20261210134000). Recovery points are never touched. Rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

SELECT has_index('public', 'shopify_webhook_events', 'shopify_webhook_events_item_received_idx',
  ARRAY['inventory_item_id', 'received_at'], 'index on (inventory_item_id, received_at)');
SELECT has_index('public', 'shopify_webhook_events', 'shopify_webhook_events_received_at_idx',
  ARRAY['received_at'], 'index on received_at, for the purge');

-- Grants and result shape unchanged.
SELECT is(has_function_privilege('anon', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), FALSE, 'anon cannot run housekeeping');
SELECT is(has_function_privilege('authenticated', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), FALSE, 'authenticated cannot run housekeeping');
SELECT is(has_function_privilege('service_role', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), TRUE, 'service_role can run housekeeping');

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_webhook_events;
INSERT INTO public.shopify_webhook_events (webhook_id, topic, inventory_item_id, outcome, received_at)
SELECT 'wr-old-' || g, 'inventory_levels/update', 'inv-WR', 'applied', now() - interval '31 days' - g * interval '1 second'
FROM generate_series(1, 5003) g;
INSERT INTO public.shopify_webhook_events (webhook_id, topic, inventory_item_id, outcome, received_at) VALUES
  ('wr-edge', 'inventory_levels/update', 'inv-WR', 'applied', now() - interval '29 days 23 hours'),
  ('wr-new', 'inventory_levels/update', 'inv-WR', 'applied', now());

-- A recovery point, to prove it is not purged however old it is.
CREATE TEMP TABLE wr_snap AS SELECT COUNT(*)::int AS n FROM public.shopify_sync_snapshots;

SELECT is(public.shopify_outbox_housekeeping(), '{"requeued":0,"expired":0,"expired_failed":0,"expired_needs_review":0}'::jsonb,
  'housekeeping result shape is unchanged');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_webhook_events WHERE webhook_id LIKE 'wr-old-%'), 3,
  'one run removes at most 5000 old events');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_webhook_events WHERE webhook_id IN ('wr-old-1', 'wr-old-2', 'wr-old-3')), 3,
  'the oldest go first (the three left are the three newest of the old ones)');
SELECT public.shopify_outbox_housekeeping();
SELECT is((SELECT COUNT(*)::int FROM public.shopify_webhook_events WHERE webhook_id LIKE 'wr-old-%'), 0,
  'the next run removes the rest');
SELECT is((SELECT array_agg(webhook_id ORDER BY webhook_id) FROM public.shopify_webhook_events), ARRAY['wr-edge', 'wr-new'],
  'events newer than 30 days are kept');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots), (SELECT n FROM wr_snap), 'recovery points are untouched');

SELECT * FROM finish();
ROLLBACK;
