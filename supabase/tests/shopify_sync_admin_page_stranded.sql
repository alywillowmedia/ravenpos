-- Shopify sync admin page, round 2 (migration 20261210127000): the stranded-changes list and the note
-- parameter of snapshot_shopify_sync, plus the recovery point kind rule. Synthetic, rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set other 'c7000000-0000-0000-0000-000000000001'
\set healthy 'c7000000-0000-0000-0000-000000000011'
\set syncoff 'c7000000-0000-0000-0000-000000000012'
\set elsewhere 'c7000000-0000-0000-0000-000000000013'
\set foreign_item 'c7000000-0000-0000-0000-000000000014'
\set reversed 'c7000000-0000-0000-0000-000000000015'
\set admin_id 'c7000000-0000-0000-0000-000000000021'
\set vendor_id 'c7000000-0000-0000-0000-000000000022'
\set employee_id 'c7000000-0000-0000-0000-000000000023'
\set emp_row 'c7000000-0000-0000-0000-000000000024'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_sync_snapshots;
DELETE FROM public.shopify_sync_alerts;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
VALUES ('shoptest', 'loc-1', 'Test Location', :'aly', TRUE, TRUE);
INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active)
VALUES (:'other', 'SHOPTEST-OTHER2', 'Shopify Test Other Vendor 2', 0.60, TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id, shopify_available) VALUES
  (:'healthy', :'aly', 'SHOPTEST-S1', 'Healthy', 10, 10, TRUE, 'inv-S1', 10),
  (:'syncoff', :'aly', 'SHOPTEST-S2', 'Sync off', 10, 10, FALSE, 'inv-S2', 10),
  (:'elsewhere', :'aly', 'SHOPTEST-S3', 'Linked elsewhere', 10, 10, TRUE, 'inv-S3-NEW', 10),
  (:'reversed', :'aly', 'SHOPTEST-S5', 'Reversal target', 10, 10, FALSE, NULL, NULL);
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id)
VALUES (:'foreign_item', :'other', 'SHOPTEST-S4', 'Other vendor', 10, 10, FALSE, NULL);

INSERT INTO auth.users (id) VALUES (:'admin_id'), (:'vendor_id'), (:'employee_id');
ALTER TABLE public.employees DISABLE TRIGGER USER;
INSERT INTO public.employees (id, name, pin_hash, pin_salt, hourly_rate, is_active)
VALUES (:'emp_row', 'Stranded Test Employee', 'hash-1', 'salt-1', 20, TRUE);
ALTER TABLE public.employees ENABLE TRIGGER USER;
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-stranded@example.test', 'admin', NULL, NULL),
  (:'vendor_id', 'vendor-shopify-stranded@example.test', 'vendor', :'aly', NULL),
  (:'employee_id', 'employee-shopify-stranded@example.test', 'employee', NULL, :'emp_row');
ALTER TABLE public.users ENABLE TRIGGER USER;

-- Waiting changes: one healthy, one for each way of being stranded, a reversal (never stranded while its item belongs
-- to the vendor), a failed row (not waiting, never listed) and a sent row.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, reason, created_at) VALUES
  ('c7000000-0000-0000-0000-0000000000b1', :'healthy', 'inv-S1', -1, 'pending', NULL, '2026-12-10 10:01:00+00'),
  ('c7000000-0000-0000-0000-0000000000b2', :'syncoff', 'inv-S2', -2, 'pending', NULL, '2026-12-10 10:02:00+00'),
  ('c7000000-0000-0000-0000-0000000000b3', :'elsewhere', 'inv-S3-OLD', -3, 'pending', NULL, '2026-12-10 10:03:00+00'),
  ('c7000000-0000-0000-0000-0000000000b4', :'foreign_item', 'inv-S4', -4, 'pending', NULL, '2026-12-10 10:04:00+00'),
  ('c7000000-0000-0000-0000-0000000000b5', NULL, 'inv-S5', -5, 'pending', NULL, '2026-12-10 10:05:00+00'),
  ('c7000000-0000-0000-0000-0000000000b6', :'reversed', 'inv-S6', 1, 'pending', 'reversal', '2026-12-10 10:06:00+00'),
  ('c7000000-0000-0000-0000-0000000000b7', :'syncoff', 'inv-S2', -6, 'failed', NULL, '2026-12-10 10:07:00+00'),
  ('c7000000-0000-0000-0000-0000000000b8', :'syncoff', 'inv-S2', -7, 'sent', NULL, '2026-12-10 10:08:00+00');

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
SELECT has_function('public', 'shopify_stranded_outbox', ARRAY['integer'], 'stranded list exists');
SELECT is(has_function_privilege('anon', 'public.shopify_stranded_outbox(integer)', 'EXECUTE'), FALSE, 'anon cannot execute');
SELECT is(has_function_privilege('authenticated', 'public.shopify_stranded_outbox(integer)', 'EXECUTE'), TRUE, 'authenticated can execute');
SELECT is(has_function_privilege('service_role', 'public.shopify_stranded_outbox(integer)', 'EXECUTE'), TRUE, 'service_role can execute');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.shopify_stranded_outbox(integer)'::regprocedure), TRUE, 'security definer');
SELECT is((SELECT provolatile FROM pg_proc WHERE oid = 'public.shopify_stranded_outbox(integer)'::regprocedure), 's', 'stable');
SELECT ok((SELECT 'search_path=""' = ANY (proconfig) FROM pg_proc WHERE oid = 'public.shopify_stranded_outbox(integer)'::regprocedure), 'empty search_path');
SELECT is(has_function_privilege('anon', 'public.snapshot_shopify_sync(jsonb,text)', 'EXECUTE'), FALSE, 'anon cannot snapshot');
SELECT is(has_function_privilege('authenticated', 'public.snapshot_shopify_sync(jsonb,text)', 'EXECUTE'), FALSE, 'authenticated cannot snapshot');
SELECT is(has_function_privilege('service_role', 'public.snapshot_shopify_sync(jsonb,text)', 'EXECUTE'), TRUE, 'service_role can snapshot');
SELECT is((SELECT COUNT(*)::int FROM pg_proc WHERE proname = 'snapshot_shopify_sync' AND pronamespace = 'public'::regnamespace), 1, 'one snapshot_shopify_sync signature, no overload');

-- ---------------------------------------------------------------------------
-- Who may read the list
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'vendor_id', TRUE);
SELECT throws_ok($$SELECT * FROM public.shopify_stranded_outbox()$$, 'P0001', 'Only an admin can list stranded changes', 'a vendor is refused');
SELECT set_config('request.jwt.claim.sub', :'employee_id', TRUE);
SELECT throws_ok($$SELECT * FROM public.shopify_stranded_outbox()$$, 'P0001', 'Only an admin can list stranded changes', 'an employee is refused');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT * FROM public.shopify_stranded_outbox()$$, '42501', NULL, 'anon is refused');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- What it returns (as an admin)
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);

SELECT is((SELECT COUNT(*)::int FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b1'), 0, 'a healthy waiting change is not returned');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b6'), 0, 'a reversal of the vendor''s item is not stranded');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_stranded_outbox() WHERE id IN ('c7000000-0000-0000-0000-0000000000b7', 'c7000000-0000-0000-0000-0000000000b8')), 0, 'failed and sent rows are not returned');
SELECT is((SELECT cause FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b2'), 'sync_off', 'sync off');
SELECT is((SELECT cause FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b3'), 'linked_elsewhere', 'linked to a different Shopify item');
SELECT is((SELECT cause FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b4'), 'other_vendor', 'other vendor');
SELECT is((SELECT cause FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b5'), 'item_gone', 'item gone');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_stranded_outbox()), 4, 'exactly the four stranded rows');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_stranded_outbox()), ((public.shopify_sync_status())->>'stranded')::int, 'the list has as many rows as the status counts as stranded');
SELECT is((SELECT array_agg(id::text ORDER BY created_at DESC) FROM public.shopify_stranded_outbox()),
          ARRAY['c7000000-0000-0000-0000-0000000000b5', 'c7000000-0000-0000-0000-0000000000b4', 'c7000000-0000-0000-0000-0000000000b3', 'c7000000-0000-0000-0000-0000000000b2'], 'newest first');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_stranded_outbox(2)), 2, 'the limit applies');
SELECT is((SELECT sku || '/' || name || '/' || delta::text || '/' || is_reversal::text FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b2'),
          'SHOPTEST-S2/Sync off/-2/false', 'the columns the queue needs');
SELECT is((SELECT sku FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b5'), NULL, 'no item: no sku');
RESET ROLE;

-- A reversal of an item that no longer exists is stranded and says so.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, reason, created_at)
VALUES ('c7000000-0000-0000-0000-0000000000b9', NULL, 'inv-S9', 1, 'pending', 'reversal', '2026-12-10 10:09:00+00');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((SELECT is_reversal::text || '/' || cause FROM public.shopify_stranded_outbox() WHERE id = 'c7000000-0000-0000-0000-0000000000b9'), 'true/item_gone', 'a reversal without an item is stranded as item_gone');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_stranded_outbox()), ((public.shopify_sync_status())->>'stranded')::int, 'still equal to the status count');
RESET ROLE;

-- service_role (no user) may read it too
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.role', 'service_role', TRUE);
SELECT is((SELECT COUNT(*)::int FROM public.shopify_stranded_outbox()), 5, 'service_role reads the list');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- snapshot_shopify_sync with a note, and the recovery point kinds
-- ---------------------------------------------------------------------------
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS b_setup \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb, NULL) AS b_setup_null \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb, 'pre-enable') AS b_pre \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb, 'pre-restore of ' || :'b_setup') AS b_restore \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb, 'something else') AS b_other \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb, '') AS b_empty \gset

SELECT is((SELECT COUNT(DISTINCT note)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'b_pre' AND note = 'pre-enable'), 1, 'the note is stored on every row when the point is created');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'b_pre' AND note IS DISTINCT FROM 'pre-enable'), 0, 'no row of the labelled point is unlabelled');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'b_setup' AND note IS NOT NULL), 0, 'the setup point (no note) keeps a NULL note');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'b_setup'), (SELECT COUNT(*)::int FROM public.items WHERE consignor_id = :'aly'), 'the point holds every item of the vendor');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((SELECT kind FROM public.shopify_snapshot_batches() WHERE batch_id = :'b_setup'), 'setup', 'a NULL note from the setup snapshot action is a setup point');
SELECT is((SELECT kind FROM public.shopify_snapshot_batches() WHERE batch_id = :'b_setup_null'), 'setup', 'an explicit NULL note is a setup point');
SELECT is((SELECT kind FROM public.shopify_snapshot_batches() WHERE batch_id = :'b_empty'), 'setup', 'an empty note is a setup point');
SELECT is((SELECT kind FROM public.shopify_snapshot_batches() WHERE batch_id = :'b_pre'), 'pre_enable', 'pre-enable is never a setup point');
SELECT is((SELECT kind FROM public.shopify_snapshot_batches() WHERE batch_id = :'b_restore'), 'pre_restore', 'pre-restore is never a setup point');
SELECT is((SELECT kind FROM public.shopify_snapshot_batches() WHERE batch_id = :'b_other'), 'other', 'any other label is never a setup point');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_snapshot_batches() WHERE kind = 'setup'), 3, 'exactly the three unlabelled points are setup points');
RESET ROLE;

-- The restore function still writes its pre-restore label and still works with the new signature.
SELECT lives_ok(format($$SELECT public.restore_shopify_sync_snapshot(%L, FALSE)$$, :'b_setup'), 'restore still runs');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE note = 'pre-restore of ' || :'b_setup' AND batch_id NOT IN (:'b_restore')), (SELECT COUNT(*)::int FROM public.items WHERE consignor_id = :'aly'), 'restore labels its own point');

SELECT * FROM finish();
ROLLBACK;
