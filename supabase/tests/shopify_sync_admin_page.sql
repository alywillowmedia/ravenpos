-- Shopify sync admin page support (migration 20261210127000): reconcile-run stamp, status field,
-- resolving a failed change with an unknown outcome, the recovery point list, and the sync_log lockdown.
-- Everything is synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set ia 'c6000000-0000-0000-0000-000000000011'
\set ib 'c6000000-0000-0000-0000-000000000012'
\set ic 'c6000000-0000-0000-0000-000000000013'
\set admin_id 'c6000000-0000-0000-0000-000000000021'
\set vendor_id 'c6000000-0000-0000-0000-000000000022'
\set employee_id 'c6000000-0000-0000-0000-000000000023'
\set emp_row 'c6000000-0000-0000-0000-000000000024'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_sync_snapshots;
DELETE FROM public.shopify_sync_alerts;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
VALUES ('shoptest', 'loc-1', 'Test Location', :'aly', TRUE, TRUE);

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id, shopify_available) VALUES
  (:'ia', :'aly', 'SHOPTEST-P1', 'Page support A', 10, 10, TRUE, 'inv-PA', 10),
  (:'ib', :'aly', 'SHOPTEST-P2', 'Page support B', 10, 5, TRUE, 'inv-PB', 5),
  (:'ic', :'aly', 'SHOPTEST-P3', 'Page support C (no changes queued)', 10, 8, TRUE, 'inv-PC', 8);

INSERT INTO auth.users (id) VALUES (:'admin_id'), (:'vendor_id'), (:'employee_id');
ALTER TABLE public.employees DISABLE TRIGGER USER;
INSERT INTO public.employees (id, name, pin_hash, pin_salt, hourly_rate, is_active)
VALUES (:'emp_row', 'Page Support Employee', 'hash-1', 'salt-1', 20, TRUE);
ALTER TABLE public.employees ENABLE TRIGGER USER;
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-page@example.test', 'admin', NULL, NULL),
  (:'vendor_id', 'vendor-shopify-page@example.test', 'vendor', :'aly', NULL),
  (:'employee_id', 'employee-shopify-page@example.test', 'employee', NULL, :'emp_row');
ALTER TABLE public.users ENABLE TRIGGER USER;

-- ---------------------------------------------------------------------------
-- Privileges.
-- ---------------------------------------------------------------------------
SELECT has_function('public', 'shopify_mark_reconcile_run', ARRAY[]::text[], 'mark exists');
SELECT is(has_function_privilege('anon', 'public.shopify_mark_reconcile_run()', 'EXECUTE'), FALSE, 'anon cannot execute mark');
SELECT is(has_function_privilege('authenticated', 'public.shopify_mark_reconcile_run()', 'EXECUTE'), FALSE, 'authenticated cannot execute mark');
SELECT is(has_function_privilege('service_role', 'public.shopify_mark_reconcile_run()', 'EXECUTE'), TRUE, 'service_role can execute mark');
SELECT has_function('public', 'shopify_snapshot_batches', ARRAY['integer'], 'batches exists');
SELECT is(has_function_privilege('anon', 'public.shopify_snapshot_batches(integer)', 'EXECUTE'), FALSE, 'anon cannot execute batches');
SELECT is(has_function_privilege('authenticated', 'public.shopify_snapshot_batches(integer)', 'EXECUTE'), TRUE, 'authenticated can execute batches');
SELECT is(has_function_privilege('service_role', 'public.shopify_snapshot_batches(integer)', 'EXECUTE'), TRUE, 'service_role can execute batches');
SELECT is(has_function_privilege('anon', 'public.resolve_shopify_outbox(uuid,text)', 'EXECUTE'), FALSE, 'anon cannot execute resolve');
SELECT is(has_function_privilege('authenticated', 'public.resolve_shopify_outbox(uuid,text)', 'EXECUTE'), FALSE, 'authenticated cannot execute resolve');
SELECT is(has_function_privilege('service_role', 'public.resolve_shopify_outbox(uuid,text)', 'EXECUTE'), TRUE, 'service_role can execute resolve');
SELECT is(has_function_privilege('anon', 'public.shopify_sync_status()', 'EXECUTE'), FALSE, 'anon cannot execute status');
SELECT is(has_function_privilege('authenticated', 'public.shopify_sync_status()', 'EXECUTE'), TRUE, 'authenticated can execute status');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_status()', 'EXECUTE'), TRUE, 'service_role can execute status');

-- ---------------------------------------------------------------------------
-- Reconcile-run stamp and the status field.
-- ---------------------------------------------------------------------------
SELECT is((SELECT last_reconcile_run_at FROM public.shopify_config WHERE is_active), NULL, 'never checked: no stamp');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((public.shopify_sync_status())->'last_reconcile_run_at', 'null'::jsonb, 'status reports the missing stamp as null');
SELECT ok((public.shopify_sync_status()) ? 'last_reconcile_run_at', 'status carries the field');
SELECT ok((public.shopify_sync_status()) ? 'last_reconcile_at', 'status still carries last_reconcile_at');
RESET ROLE;
SELECT lives_ok($$SELECT public.shopify_mark_reconcile_run()$$, 'mark runs');
SELECT ok((SELECT last_reconcile_run_at > now() - interval '1 minute' FROM public.shopify_config WHERE is_active), 'mark stamps the active config');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT isnt((public.shopify_sync_status())->>'last_reconcile_run_at', NULL, 'status returns the stamp');
SELECT set_config('request.jwt.claim.sub', :'vendor_id', TRUE);
SELECT is(public.shopify_sync_status(), NULL, 'a vendor still gets nothing from status');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- resolve_shopify_outbox: a failed change with an unknown outcome behaves like one needing review.
-- ---------------------------------------------------------------------------
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, had_unknown_outcome, last_error) VALUES
  ('c6000000-0000-0000-0000-0000000000a1', :'ia', 'inv-PA', -1, 'needs_review', TRUE, 'unknown'),
  ('c6000000-0000-0000-0000-0000000000a2', :'ia', 'inv-PA', -1, 'failed', TRUE, 'unknown'),
  ('c6000000-0000-0000-0000-0000000000a3', :'ib', 'inv-PB', -2, 'needs_review', TRUE, 'unknown'),
  ('c6000000-0000-0000-0000-0000000000a4', :'ib', 'inv-PB', -2, 'failed', TRUE, 'unknown'),
  ('c6000000-0000-0000-0000-0000000000a5', :'ib', 'inv-PB', -3, 'failed', FALSE, 'refused'),
  ('c6000000-0000-0000-0000-0000000000a6', :'ib', 'inv-PB', -4, 'pending', FALSE, NULL);

SELECT lives_ok($$SELECT public.resolve_shopify_outbox('c6000000-0000-0000-0000-0000000000a1', 'delivered')$$, 'needs_review resolved as delivered');
SELECT lives_ok($$SELECT public.resolve_shopify_outbox('c6000000-0000-0000-0000-0000000000a2', 'delivered')$$, 'failed + unknown resolved as delivered');
SELECT is((SELECT status || '/' || (sent_at IS NOT NULL)::text || '/' || COALESCE(last_error, '-') FROM public.shopify_outbox WHERE id = 'c6000000-0000-0000-0000-0000000000a2'),
          (SELECT status || '/' || (sent_at IS NOT NULL)::text || '/' || COALESCE(last_error, '-') FROM public.shopify_outbox WHERE id = 'c6000000-0000-0000-0000-0000000000a1'),
          'delivered: same resulting state for both rows');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c6000000-0000-0000-0000-0000000000a2'), 'sent', 'delivered row is sent');

SELECT lives_ok($$SELECT public.resolve_shopify_outbox('c6000000-0000-0000-0000-0000000000a3', 'resend')$$, 'needs_review resent');
SELECT lives_ok($$SELECT public.resolve_shopify_outbox('c6000000-0000-0000-0000-0000000000a4', 'resend')$$, 'failed + unknown resent');
SELECT is((SELECT status || '/' || voided_from_status FROM public.shopify_outbox WHERE id = 'c6000000-0000-0000-0000-0000000000a4'), 'voided/failed', 'resent failed row is voided and remembers it was failed');
SELECT is((SELECT status || '/' || voided_from_status FROM public.shopify_outbox WHERE id = 'c6000000-0000-0000-0000-0000000000a3'), 'voided/needs_review', 'resent needs_review row is voided');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'ib' AND reason = 'resend' AND status = 'pending' AND delta = -2), 2, 'each resend queued one new pending row with the same change');
SELECT throws_ok($$SELECT public.resolve_shopify_outbox('c6000000-0000-0000-0000-0000000000a5', 'delivered')$$, 'P0001', 'Outbox row is not awaiting review: c6000000-0000-0000-0000-0000000000a5', 'a failed change without unknown outcome is still refused');
SELECT throws_ok($$SELECT public.resolve_shopify_outbox('c6000000-0000-0000-0000-0000000000a6', 'resend')$$, 'P0001', 'Outbox row is not awaiting review: c6000000-0000-0000-0000-0000000000a6', 'a pending change is still refused');
SELECT throws_ok($$SELECT public.resolve_shopify_outbox('c6000000-0000-0000-0000-0000000000a2', 'delivered')$$, 'P0001', 'Outbox row is not awaiting review: c6000000-0000-0000-0000-0000000000a2', 'a sent change is refused');
SELECT throws_ok($$SELECT public.resolve_shopify_outbox('c6000000-0000-0000-0000-0000000000a5', 'nope')$$, 'P0001', 'Invalid resolution: nope', 'resolution is still validated');

-- ---------------------------------------------------------------------------
-- shopify_snapshot_batches
-- ---------------------------------------------------------------------------
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS b_setup \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS b_pre1 \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS b_pre2 \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS b_restore \gset
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS b_setup2 \gset
UPDATE public.shopify_sync_snapshots SET note = 'pre-enable' WHERE batch_id IN (:'b_pre1', :'b_pre2');
UPDATE public.shopify_sync_snapshots SET note = 'pre-restore of ' || :'b_setup' WHERE batch_id = :'b_restore';
-- Distinct, increasing times: setup (oldest), pre1, pre2, restore, setup2 (newest).
UPDATE public.shopify_sync_snapshots SET created_at = '2026-12-01 10:00:00+00' WHERE batch_id = :'b_setup';
UPDATE public.shopify_sync_snapshots SET created_at = '2026-12-02 10:00:00+00' WHERE batch_id = :'b_pre1';
UPDATE public.shopify_sync_snapshots SET created_at = '2026-12-03 10:00:00+00' WHERE batch_id = :'b_pre2';
UPDATE public.shopify_sync_snapshots SET created_at = '2026-12-04 10:00:00+00' WHERE batch_id = :'b_restore';
UPDATE public.shopify_sync_snapshots SET created_at = '2026-12-05 10:00:00+00' WHERE batch_id = :'b_setup2';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'vendor_id', TRUE);
SELECT throws_ok($$SELECT * FROM public.shopify_snapshot_batches()$$, 'P0001', 'Only an admin can list recovery points', 'a vendor is refused');
SELECT set_config('request.jwt.claim.sub', :'employee_id', TRUE);
SELECT throws_ok($$SELECT * FROM public.shopify_snapshot_batches()$$, 'P0001', 'Only an admin can list recovery points', 'an employee is refused');
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((SELECT COUNT(*)::int FROM public.shopify_snapshot_batches()), 5, 'an admin sees all five points');
SELECT is((SELECT array_agg(kind ORDER BY created_at DESC) FROM public.shopify_snapshot_batches()),
          ARRAY['setup', 'pre_restore', 'pre_enable', 'pre_enable', 'setup'], 'kinds, newest first');
SELECT is((SELECT array_agg(batch_id ORDER BY created_at DESC) FROM public.shopify_snapshot_batches()),
          ARRAY[:'b_setup2', :'b_restore', :'b_pre2', :'b_pre1', :'b_setup']::uuid[], 'ordered newest first');
SELECT is((SELECT item_count FROM public.shopify_snapshot_batches() WHERE batch_id = :'b_setup2'),
          (SELECT COUNT(*)::int FROM public.items WHERE consignor_id = :'aly'), 'item_count is the number of rows in the batch');
SELECT is((SELECT note FROM public.shopify_snapshot_batches() WHERE batch_id = :'b_pre1'), 'pre-enable', 'the stored note is returned');
-- The newest setup point is always included, even beyond the limit.
SELECT is((SELECT array_agg(batch_id ORDER BY created_at DESC) FROM public.shopify_snapshot_batches(2)),
          ARRAY[:'b_setup2', :'b_restore']::uuid[], 'limit 2 keeps the two newest (the newest setup point is among them)');
RESET ROLE;
UPDATE public.shopify_sync_snapshots SET created_at = '2026-12-06 10:00:00+00', note = 'pre-enable' WHERE batch_id = :'b_setup2';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((SELECT array_agg(batch_id ORDER BY created_at DESC) FROM public.shopify_snapshot_batches(2)),
          ARRAY[:'b_setup2', :'b_restore', :'b_setup']::uuid[], 'beyond the limit, the newest setup point is still listed');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_snapshot_batches(0)), 2, 'a limit below 1 is raised to 1 (plus the setup point)');
RESET ROLE;
-- service_role may call it too.
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.role', 'service_role', TRUE);
SELECT set_config('request.jwt.claim.sub', '', TRUE);
SELECT is((SELECT COUNT(*)::int FROM public.shopify_snapshot_batches()), 5, 'service_role lists the points');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT * FROM public.shopify_snapshot_batches()$$, '42501', NULL, 'anon cannot call it');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- sync_log is admin-read only.
-- ---------------------------------------------------------------------------
SELECT is((SELECT COUNT(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sync_log'), 1, 'sync_log has exactly one policy');
SELECT is((SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sync_log'), 'Admins read sync_log', 'the policy is the admin read policy');
SELECT is(has_table_privilege('anon', 'public.sync_log', 'SELECT'), FALSE, 'anon cannot select sync_log');
SELECT is(has_table_privilege('authenticated', 'public.sync_log', 'INSERT'), FALSE, 'authenticated cannot insert sync_log');
SELECT is(has_table_privilege('authenticated', 'public.sync_log', 'UPDATE'), FALSE, 'authenticated cannot update sync_log');
SELECT is(has_table_privilege('authenticated', 'public.sync_log', 'DELETE'), FALSE, 'authenticated cannot delete sync_log');

SELECT is((public.apply_shopify_inventory_level('inv-PC', 3, '2026-12-01 10:00:00+00', 'reconcile'))->>'outcome', 'applied', 'apply still works');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'ic' AND direction = 'reconcile'), 1, 'apply_shopify_inventory_level still logs');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'vendor_id', TRUE);
SELECT is((SELECT COUNT(*)::int FROM public.sync_log), 0, 'a vendor reads no sync_log rows');
SELECT throws_ok(format($$INSERT INTO public.sync_log (item_id, direction, success) VALUES (%L, 'forged', TRUE)$$, :'ia'), '42501', NULL, 'a vendor cannot insert');
SELECT throws_ok($$UPDATE public.sync_log SET success = FALSE$$, '42501', NULL, 'a vendor cannot update');
SELECT throws_ok($$DELETE FROM public.sync_log$$, '42501', NULL, 'a vendor cannot delete');
SELECT set_config('request.jwt.claim.sub', :'employee_id', TRUE);
SELECT is((SELECT COUNT(*)::int FROM public.sync_log), 0, 'an employee reads no sync_log rows');
SELECT throws_ok(format($$INSERT INTO public.sync_log (item_id, direction, success) VALUES (%L, 'forged', TRUE)$$, :'ia'), '42501', NULL, 'an employee cannot insert');
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT cmp_ok((SELECT COUNT(*)::int FROM public.sync_log), '>=', 1, 'an admin can read sync_log');
SELECT throws_ok(format($$INSERT INTO public.sync_log (item_id, direction, success) VALUES (%L, 'forged', TRUE)$$, :'ia'), '42501', NULL, 'not even an admin session can insert');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
