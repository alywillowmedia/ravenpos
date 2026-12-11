-- The sync watchdog (migration 20261210131000): shopify_sync_health(), the sync_stalled alert kind, and
-- shopify_outbox_housekeeping() reporting what it expired. Everything is synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set item_a 'c9000000-0000-0000-0000-000000000011'
\set item_b 'c9000000-0000-0000-0000-000000000012'
\set admin_id 'c9000000-0000-0000-0000-000000000021'
\set vendor_id 'c9000000-0000-0000-0000-000000000022'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_sync_alerts;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active, sync_paused, last_reconcile_run_at)
VALUES ('shoptest', 'loc-1', :'aly', TRUE, FALSE, '2026-12-10 09:00:00+00');

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id) VALUES
  (:'item_a', :'aly', 'SHOPTEST-H-A', 'Health A', 10, 10, TRUE, 'inv-H-A'),
  (:'item_b', :'aly', 'SHOPTEST-H-B', 'Health B', 10, 10, FALSE, 'inv-H-B');

INSERT INTO auth.users (id) VALUES (:'admin_id'), (:'vendor_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-health@example.test', 'admin', NULL, NULL),
  (:'vendor_id', 'vendor-shopify-health@example.test', 'vendor', :'aly', NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- The real count of synced items at the time of the test (the shared database may already hold some).
CREATE TEMP TABLE health_base AS
SELECT COUNT(*)::int AS synced FROM public.items
WHERE sync_enabled IS TRUE AND consignor_id = public.shopify_sync_consignor_id();

-- ---------------------------------------------------------------------------
-- Shape and privileges
-- ---------------------------------------------------------------------------
SELECT has_function('public', 'shopify_sync_health', ARRAY[]::text[], 'shopify_sync_health exists');
SELECT is(has_function_privilege('anon', 'public.shopify_sync_health()', 'EXECUTE'), FALSE, 'anon cannot execute');
SELECT is(has_function_privilege('authenticated', 'public.shopify_sync_health()', 'EXECUTE'), TRUE, 'authenticated can execute (admins only, checked inside)');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_health()', 'EXECUTE'), TRUE, 'service_role can execute');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.shopify_sync_health()'::regprocedure), TRUE, 'security definer');
SELECT is((SELECT provolatile FROM pg_proc WHERE oid = 'public.shopify_sync_health()'::regprocedure), 's', 'stable');
SELECT ok((SELECT 'search_path=""' = ANY (proconfig) FROM pg_proc WHERE oid = 'public.shopify_sync_health()'::regprocedure), 'empty search_path');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'vendor_id', TRUE);
SELECT throws_ok($$SELECT public.shopify_sync_health()$$, 'P0001', 'Only an admin can read the sync health', 'a vendor cannot read it');
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT lives_ok($$SELECT public.shopify_sync_health()$$, 'an admin can read it');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.role', 'service_role', TRUE);
SELECT set_config('request.jwt.claim.sub', '', TRUE);
SELECT lives_ok($$SELECT public.shopify_sync_health()$$, 'the service role can read it');
RESET ROLE;
-- The checks below read it the way the scheduled check does: with the service role's claim.
SELECT set_config('request.jwt.claim.role', 'service_role', TRUE);

-- ---------------------------------------------------------------------------
-- Fields, with nothing waiting
-- ---------------------------------------------------------------------------
SELECT is((public.shopify_sync_health()->>'paused')::boolean, FALSE, 'paused flag');
SELECT is((public.shopify_sync_health()->>'synced_items')::int, (SELECT synced FROM health_base), 'items with sync on');
SELECT ok((public.shopify_sync_health()->>'synced_items')::int >= 1, 'at least the fixture item has sync on');
SELECT is(public.shopify_sync_health()->'oldest_pending_age_seconds', 'null'::jsonb, 'no waiting change: no age');
SELECT is((public.shopify_sync_health()->>'failed')::int, 0, 'no failed changes');
SELECT is((public.shopify_sync_health()->>'needs_review')::int, 0, 'no changes needing review');
SELECT is((public.shopify_sync_health()->>'unacknowledged_alerts')::int, 0, 'no open alerts');
SELECT is(public.shopify_sync_health()->'unacknowledged_by_kind', '{}'::jsonb, 'no open alerts by kind');
SELECT is((public.shopify_sync_health()->>'last_reconcile_run_at')::timestamptz, '2026-12-10 09:00:00+00'::timestamptz, 'last completed check');
SELECT is((public.shopify_sync_health()->>'stalled')::boolean, FALSE, 'nothing waiting: not stalled');

-- ---------------------------------------------------------------------------
-- The 30 minute boundary (now() is fixed inside the transaction)
-- ---------------------------------------------------------------------------
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, created_at)
VALUES ('c9000000-0000-0000-0000-0000000000b1', :'item_a', 'inv-H-A', -1, 'pending', now() - interval '30 minutes');
SELECT is((public.shopify_sync_health()->>'oldest_pending_age_seconds')::numeric, 1800::numeric, 'age of the oldest deliverable change');
SELECT is((public.shopify_sync_health()->>'stalled')::boolean, FALSE, 'exactly 30 minutes old: not stalled');
UPDATE public.shopify_outbox SET created_at = now() - interval '30 minutes 1 second' WHERE id = 'c9000000-0000-0000-0000-0000000000b1';
SELECT is((public.shopify_sync_health()->>'stalled')::boolean, TRUE, 'older than 30 minutes: stalled');

-- Paused: never stalled (nothing is supposed to be sent).
UPDATE public.shopify_config SET sync_paused = TRUE WHERE is_active;
SELECT is((public.shopify_sync_health()->>'paused')::boolean, TRUE, 'paused flag follows the config');
SELECT is((public.shopify_sync_health()->>'stalled')::boolean, FALSE, 'paused: not stalled');
UPDATE public.shopify_config SET sync_paused = FALSE WHERE is_active;

-- A stranded change (its item has sync off) is never delivered, so it does not count.
UPDATE public.shopify_outbox SET created_at = now() - interval '1 minute' WHERE id = 'c9000000-0000-0000-0000-0000000000b1';
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, created_at)
VALUES ('c9000000-0000-0000-0000-0000000000b2', :'item_b', 'inv-H-B', -2, 'pending', now() - interval '3 hours');
SELECT is((public.shopify_sync_health()->>'oldest_pending_age_seconds')::numeric, 60::numeric, 'a stranded change does not count towards the age');
SELECT is((public.shopify_sync_health()->>'stalled')::boolean, FALSE, 'an old stranded change does not make the sync stalled');

-- A change that is not pending does not count either.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, created_at) VALUES
  ('c9000000-0000-0000-0000-0000000000b3', :'item_a', 'inv-H-A', -3, 'sent', now() - interval '5 hours'),
  ('c9000000-0000-0000-0000-0000000000b4', :'item_a', 'inv-H-A', -4, 'failed', now() - interval '5 hours'),
  ('c9000000-0000-0000-0000-0000000000b5', :'item_a', 'inv-H-A', -5, 'needs_review', now() - interval '5 hours'),
  ('c9000000-0000-0000-0000-0000000000b6', :'item_a', 'inv-H-A', -6, 'needs_review', now() - interval '5 hours');
SELECT is((public.shopify_sync_health()->>'oldest_pending_age_seconds')::numeric, 60::numeric, 'only pending changes count towards the age');
SELECT is((public.shopify_sync_health()->>'failed')::int, 1, 'failed count');
SELECT is((public.shopify_sync_health()->>'needs_review')::int, 2, 'needs_review count');

-- No item with sync on: never stalled, even with an old deliverable change (a reversal goes out without sync on).
DELETE FROM public.shopify_outbox WHERE status = 'pending';
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, reason, created_at)
VALUES ('c9000000-0000-0000-0000-0000000000b7', :'item_b', 'inv-H-B', 2, 'pending', 'reversal', now() - interval '2 hours');
CREATE TEMP TABLE health_sync_on AS
SELECT id FROM public.items WHERE sync_enabled IS TRUE AND consignor_id = public.shopify_sync_consignor_id();
UPDATE public.items SET sync_enabled = FALSE WHERE id IN (SELECT id FROM health_sync_on);
SELECT is((public.shopify_sync_health()->>'synced_items')::int, 0, 'no items with sync on');
SELECT is((public.shopify_sync_health()->>'oldest_pending_age_seconds')::numeric, 7200::numeric, 'the reversal is deliverable and counted');
SELECT is((public.shopify_sync_health()->>'stalled')::boolean, FALSE, 'no item with sync on: not stalled');
UPDATE public.items SET sync_enabled = TRUE WHERE id IN (SELECT id FROM health_sync_on);
SELECT is((public.shopify_sync_health()->>'stalled')::boolean, TRUE, 'with sync on again, the old reversal makes it stalled');

-- No active configuration: reported as paused, never stalled.
UPDATE public.shopify_config SET is_active = FALSE;
SELECT is((public.shopify_sync_health()->>'paused')::boolean, TRUE, 'no active configuration counts as paused');
SELECT is((public.shopify_sync_health()->>'stalled')::boolean, FALSE, 'no active configuration: not stalled');
UPDATE public.shopify_config SET is_active = TRUE;

-- ---------------------------------------------------------------------------
-- Open alerts, and the new alert kind
-- ---------------------------------------------------------------------------
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind, detail) VALUES ('sync_stalled', '{}'::jsonb)$$, 'sync_stalled is an allowed alert kind');
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind, detail) VALUES ('outbox_failed', '{}'::jsonb), ('outbox_failed', '{}'::jsonb)$$, 'outbox_failed is still allowed');
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind, detail, acknowledged_at) VALUES ('outbox_needs_review', '{}'::jsonb, now())$$, 'an acknowledged alert');
SELECT throws_ok($$INSERT INTO public.shopify_sync_alerts (kind, detail) VALUES ('not_a_kind', '{}'::jsonb)$$, '23514', NULL, 'an unknown kind is still refused');
SELECT is((SELECT array_agg(k ORDER BY k) FROM unnest(ARRAY['sync_paused', 'outbox_failed', 'outbox_needs_review', 'webhook_recreated',
                                                         'scope_check_failed', 'variant_missing', 'reconcile_failed', 'sync_stalled']) k
           WHERE pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'shopify_sync_alerts_kind_check')) LIKE '%''' || k || '''%'),
  ARRAY['outbox_failed', 'outbox_needs_review', 'reconcile_failed', 'scope_check_failed', 'sync_paused', 'sync_stalled', 'variant_missing', 'webhook_recreated'],
  'every earlier kind and sync_stalled are allowed');
SELECT is((public.shopify_sync_health()->>'unacknowledged_alerts')::int, 3, 'unacknowledged alerts are counted, acknowledged ones are not');
SELECT is(public.shopify_sync_health()->'unacknowledged_by_kind', '{"sync_stalled": 1, "outbox_failed": 2}'::jsonb, 'unacknowledged alerts by kind');

-- ---------------------------------------------------------------------------
-- Housekeeping says what it expired, split by where the rows went
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, first_attempt_at, had_unknown_outcome, claimed_at) VALUES
  ('c9000000-0000-0000-0000-0000000000c1', :'item_a', 'inv-H-A', -1, 'pending', now() - interval '13 hours', FALSE, NULL),
  ('c9000000-0000-0000-0000-0000000000c2', :'item_a', 'inv-H-A', -1, 'pending', now() - interval '13 hours', FALSE, NULL),
  ('c9000000-0000-0000-0000-0000000000c3', :'item_a', 'inv-H-A', -1, 'pending', now() - interval '13 hours', TRUE, NULL),
  ('c9000000-0000-0000-0000-0000000000c4', :'item_a', 'inv-H-A', -1, 'pending', now() - interval '1 hour', FALSE, NULL),
  ('c9000000-0000-0000-0000-0000000000c5', :'item_a', 'inv-H-A', -1, 'pending', NULL, FALSE, NULL),
  ('c9000000-0000-0000-0000-0000000000c6', :'item_a', 'inv-H-A', -1, 'sending', now() - interval '1 hour', FALSE, now() - interval '3 minutes');
SELECT is(public.shopify_outbox_housekeeping(),
  '{"requeued": 1, "expired": 3, "expired_failed": 2, "expired_needs_review": 1}'::jsonb,
  'housekeeping reports requeued and expired rows, split into failed and needs_review');
SELECT is((SELECT array_agg(status ORDER BY id) FROM public.shopify_outbox),
  ARRAY['failed', 'failed', 'needs_review', 'pending', 'pending', 'pending'],
  'the rows moved as reported');
SELECT is(public.shopify_outbox_housekeeping(),
  '{"requeued": 0, "expired": 0, "expired_failed": 0, "expired_needs_review": 0}'::jsonb,
  'a second run has nothing to do');
SELECT is(has_function_privilege('anon', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), FALSE, 'anon cannot run housekeeping');
SELECT is(has_function_privilege('authenticated', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), FALSE, 'authenticated cannot run housekeeping');
SELECT is(has_function_privilege('service_role', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), TRUE, 'service_role can run housekeeping');

SELECT * FROM finish();
ROLLBACK;
