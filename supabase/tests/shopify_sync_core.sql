-- Shopify sync core RPCs: apply, claim, complete, fail, reconcile candidates, status.
-- Everything is synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set item_a 'c2000000-0000-0000-0000-000000000031'
\set item_off 'c2000000-0000-0000-0000-000000000032'
\set item_c 'c2000000-0000-0000-0000-000000000033'
\set item_d 'c2000000-0000-0000-0000-000000000034'
\set item_e 'c2000000-0000-0000-0000-000000000035'
\set admin_id 'c3000000-0000-0000-0000-000000000021'
\set vendor_id 'c3000000-0000-0000-0000-000000000022'

-- Shared-database hygiene: these tables are cleared inside the rolled-back transaction.
DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_webhook_events;
DELETE FROM public.shopify_sync_alerts;

DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
VALUES ('shoptest', 'loc-1', 'Test Location', :'aly', TRUE, FALSE);

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
                          shopify_inventory_item_id, shopify_available) VALUES
  (:'item_a', :'aly', 'SHOPTEST-C1', 'Core synced A', 10, 10, TRUE, 'inv-A', 10),
  (:'item_off', :'aly', 'SHOPTEST-C2', 'Core linked, not enabled', 10, 10, FALSE, 'inv-OFF', NULL),
  (:'item_c', :'aly', 'SHOPTEST-C3', 'Core synced C', 10, 10, TRUE, 'inv-C', 10),
  (:'item_d', :'aly', 'SHOPTEST-C4', 'Core synced D', 10, 5, TRUE, 'inv-D', 5),
  (:'item_e', :'aly', 'SHOPTEST-C5', 'Core synced E', 10, 0, TRUE, 'inv-E', 0);

INSERT INTO auth.users (id) VALUES (:'admin_id'), (:'vendor_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-core@example.test', 'admin', NULL, NULL),
  (:'vendor_id', 'vendor-shopify-core@example.test', 'vendor', :'aly', NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- ---------------------------------------------------------------------------
-- Existence and privileges.
-- ---------------------------------------------------------------------------
SELECT has_function('public', 'shopify_undelivered_delta', ARRAY['uuid'], 'undelivered delta exists');
SELECT has_function('public', 'apply_shopify_inventory_level', ARRAY['text','integer','timestamp with time zone','text'], 'apply exists');
SELECT is(public.shopify_linked_item_count(), 4, 'linked count: sync-enabled linked Alywillow items only');
SELECT is(has_function_privilege('authenticated', 'public.shopify_linked_item_count()', 'EXECUTE'), FALSE, 'authenticated cannot execute linked count');
SELECT is(has_function_privilege('service_role', 'public.shopify_linked_item_count()', 'EXECUTE'), TRUE, 'service_role can execute linked count');
SELECT has_function('public', 'shopify_outbox_housekeeping', ARRAY[]::text[], 'housekeeping exists');
SELECT has_function('public', 'claim_shopify_outbox', ARRAY['integer'], 'claim exists');
SELECT has_function('public', 'complete_shopify_outbox', ARRAY['uuid','integer','timestamp with time zone'], 'complete exists');
SELECT has_function('public', 'fail_shopify_outbox', ARRAY['uuid','text','text'], 'fail exists');
SELECT has_function('public', 'shopify_reconcile_candidates', ARRAY['jsonb'], 'reconcile candidates exists');
SELECT has_function('public', 'shopify_sync_status', ARRAY[]::text[], 'status exists');

SELECT is(has_function_privilege('anon', 'public.shopify_undelivered_delta(uuid)', 'EXECUTE'), FALSE, 'anon cannot execute undelivered delta');
SELECT is(has_function_privilege('authenticated', 'public.shopify_undelivered_delta(uuid)', 'EXECUTE'), FALSE, 'authenticated cannot execute undelivered delta');
SELECT is(has_function_privilege('service_role', 'public.shopify_undelivered_delta(uuid)', 'EXECUTE'), TRUE, 'service_role can execute undelivered delta');
SELECT is(has_function_privilege('anon', 'public.apply_shopify_inventory_level(text,integer,timestamptz,text)', 'EXECUTE'), FALSE, 'anon cannot execute apply');
SELECT is(has_function_privilege('authenticated', 'public.apply_shopify_inventory_level(text,integer,timestamptz,text)', 'EXECUTE'), FALSE, 'authenticated cannot execute apply');
SELECT is(has_function_privilege('service_role', 'public.apply_shopify_inventory_level(text,integer,timestamptz,text)', 'EXECUTE'), TRUE, 'service_role can execute apply');
SELECT is(has_function_privilege('anon', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), FALSE, 'anon cannot execute housekeeping');
SELECT is(has_function_privilege('authenticated', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), FALSE, 'authenticated cannot execute housekeeping');
SELECT is(has_function_privilege('service_role', 'public.shopify_outbox_housekeeping()', 'EXECUTE'), TRUE, 'service_role can execute housekeeping');
SELECT is(has_function_privilege('anon', 'public.claim_shopify_outbox(integer)', 'EXECUTE'), FALSE, 'anon cannot execute claim');
SELECT is(has_function_privilege('authenticated', 'public.claim_shopify_outbox(integer)', 'EXECUTE'), FALSE, 'authenticated cannot execute claim');
SELECT is(has_function_privilege('service_role', 'public.claim_shopify_outbox(integer)', 'EXECUTE'), TRUE, 'service_role can execute claim');
SELECT is(has_function_privilege('anon', 'public.complete_shopify_outbox(uuid,integer,timestamptz)', 'EXECUTE'), FALSE, 'anon cannot execute complete');
SELECT is(has_function_privilege('authenticated', 'public.complete_shopify_outbox(uuid,integer,timestamptz)', 'EXECUTE'), FALSE, 'authenticated cannot execute complete');
SELECT is(has_function_privilege('service_role', 'public.complete_shopify_outbox(uuid,integer,timestamptz)', 'EXECUTE'), TRUE, 'service_role can execute complete');
SELECT is(has_function_privilege('anon', 'public.fail_shopify_outbox(uuid,text,text)', 'EXECUTE'), FALSE, 'anon cannot execute fail');
SELECT is(has_function_privilege('authenticated', 'public.fail_shopify_outbox(uuid,text,text)', 'EXECUTE'), FALSE, 'authenticated cannot execute fail');
SELECT is(has_function_privilege('service_role', 'public.fail_shopify_outbox(uuid,text,text)', 'EXECUTE'), TRUE, 'service_role can execute fail');
SELECT is(has_function_privilege('anon', 'public.shopify_reconcile_candidates(jsonb)', 'EXECUTE'), FALSE, 'anon cannot execute reconcile candidates');
SELECT is(has_function_privilege('authenticated', 'public.shopify_reconcile_candidates(jsonb)', 'EXECUTE'), FALSE, 'authenticated cannot execute reconcile candidates');
SELECT is(has_function_privilege('service_role', 'public.shopify_reconcile_candidates(jsonb)', 'EXECUTE'), TRUE, 'service_role can execute reconcile candidates');
SELECT is(has_function_privilege('anon', 'public.shopify_sync_status()', 'EXECUTE'), FALSE, 'anon cannot execute status');
SELECT is(has_function_privilege('authenticated', 'public.shopify_sync_status()', 'EXECUTE'), TRUE, 'authenticated can execute status');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_status()', 'EXECUTE'), TRUE, 'service_role can execute status');

-- ---------------------------------------------------------------------------
-- apply: no undelivered changes, then sync_origin is restored.
-- ---------------------------------------------------------------------------
SELECT is((public.apply_shopify_inventory_level('inv-A', 7, '2026-12-01 10:00:00+00', 'webhook'))->>'outcome',
  'applied', 'apply with no outbox is applied');
SELECT is(COALESCE(current_setting('ravenpos.sync_origin', true), ''), '', 'sync_origin is not left set after apply');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 7, 'quantity follows Shopify available');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'item_a'), 7, 'shopify_available stored');
SELECT is((SELECT shopify_level_updated_at FROM public.items WHERE id = :'item_a'), '2026-12-01 10:00:00+00'::timestamptz, 'level timestamp stored');
SELECT is((SELECT last_sync_source FROM public.items WHERE id = :'item_a'), 'shopify', 'last_sync_source is shopify');
SELECT isnt((SELECT last_synced_at FROM public.items WHERE id = :'item_a'), NULL, 'last_synced_at set');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'item_a' AND direction = 'webhook_from_shopify'), 1, 'one webhook sync_log row');
SELECT is((SELECT old_quantity::text || '>' || new_quantity::text FROM public.sync_log WHERE item_id = :'item_a' AND direction = 'webhook_from_shopify'),
  '10>7', 'sync_log records 10 to 7');
SELECT is((SELECT success FROM public.sync_log WHERE item_id = :'item_a' AND direction = 'webhook_from_shopify'), TRUE, 'sync_log success');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'apply queued no outbox row');

-- Result payload.
SELECT is((public.apply_shopify_inventory_level('inv-A', 7, '2026-12-01 10:00:00+00', 'webhook'))::text,
  jsonb_build_object('outcome', 'applied', 'item_id', :'item_a', 'old_quantity', 7, 'new_quantity', 7)::text,
  'applied result carries item_id and quantities');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'item_a'), 1, 'unchanged quantity writes no sync_log row');

-- ---------------------------------------------------------------------------
-- apply: undelivered local delta is preserved; sync_origin does not leak.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((public.adjust_synced_item_quantity(:'item_a'::uuid, -1, 'scan_inventory', gen_random_uuid())->>'quantity')::int, 6, 'adjust after apply still works');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_a' AND status = 'pending'), 1,
  'adjust after apply in the same transaction still queues an outbox row');
SELECT is(public.shopify_undelivered_delta(:'item_a'::uuid), -1, 'undelivered delta is -1');
SELECT is((public.apply_shopify_inventory_level('inv-A', 7, '2026-12-01 11:00:00+00', 'webhook'))->>'outcome',
  'applied', 'apply with pending delta is applied');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 6, 'quantity is available + undelivered (7 + -1)');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'item_a'), 7, 'shopify_available is 7');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_a'), 1, 'apply did not queue a second row');
-- PostgREST calls RPCs by argument name: pin the parameter names the webhook handler uses.
SELECT is((public.apply_shopify_inventory_level(
    p_inventory_item_id => 'inv-A',
    p_available => 7,
    p_shopify_updated_at => '2026-12-01 11:30:00+00',
    p_source => 'webhook'))->>'outcome',
  'applied', 'apply_shopify_inventory_level accepts the named arguments the webhook handler sends');

-- ---------------------------------------------------------------------------
-- claim, deferred webhook, complete.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE service_role;
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 1, 'claim returns the pending row (service_role)');
RESET ROLE;
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'item_a'), 'sending', 'claimed row is sending');
SELECT is((SELECT attempts FROM public.shopify_outbox WHERE item_id = :'item_a'), 1, 'attempts incremented to 1');
SELECT isnt((SELECT first_attempt_at FROM public.shopify_outbox WHERE item_id = :'item_a'), NULL, 'first_attempt_at set');
SELECT isnt((SELECT claimed_at FROM public.shopify_outbox WHERE item_id = :'item_a'), NULL, 'claimed_at set');
-- A fresh sending row is not handed out again. True cross-session SKIP LOCKED behaviour
-- is by construction; this asserts the observable state within one session.
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 0, 'second claim returns zero rows for a sending row');
SELECT is((SELECT attempts FROM public.shopify_outbox WHERE item_id = :'item_a'), 1, 'second claim did not bump attempts');

SELECT is((public.apply_shopify_inventory_level('inv-A', 6, '2026-12-01 12:00:00+00', 'webhook'))->>'outcome',
  'deferred', 'webhook is deferred while a row is sending');
SELECT is((public.apply_shopify_inventory_level('inv-A', 3, '2026-12-01 12:05:00+00', 'reconcile'))->>'outcome',
  'deferred', 'reconcile is deferred while a row is sending');
SELECT is((public.apply_shopify_inventory_level('inv-A', 3, '2026-12-01 12:05:00+00', 'enable'))->>'outcome',
  'deferred', 'enable is deferred while a row is sending');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 6, 'deferred webhook left quantity unchanged');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'item_a'), 7, 'deferred webhook left shopify_available unchanged');

SELECT is((public.complete_shopify_outbox(
    (SELECT id FROM public.shopify_outbox WHERE item_id = :'item_a'), 6, '2026-12-01 12:00:00+00'))->>'outcome',
  'applied', 'complete applies the reported level');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'item_a'), 'sent', 'row is sent');
SELECT isnt((SELECT sent_at FROM public.shopify_outbox WHERE item_id = :'item_a'), NULL, 'sent_at set');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 6, 'quantity 6 after complete');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'item_a'), 6, 'shopify_available 6 after complete');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'item_a' AND direction = 'push_to_shopify'), 0,
  'unchanged quantity on complete writes no push_to_shopify log row');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_a'), 1, 'complete queued nothing new');

-- A worker apply is not deferred, and logs push_to_shopify when the quantity moves.
SELECT is((public.apply_shopify_inventory_level('inv-A', 8, '2026-12-01 12:30:00+00', 'worker'))->>'outcome', 'applied', 'worker apply');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'item_a' AND direction = 'push_to_shopify'), 1, 'push_to_shopify log row');
-- Webhook and worker sources are unaffected by a recent delivery.
SELECT is((public.apply_shopify_inventory_level('inv-A', 8, '2026-12-01 12:35:00+00', 'webhook'))->>'outcome', 'applied', 'webhook right after a delivery still applies');
-- Reconcile right after a delivery completed defers: its level may predate that delivery.
SELECT is((public.apply_shopify_inventory_level('inv-A', 9, '2026-12-01 12:40:00+00', 'reconcile'))->>'outcome', 'deferred', 'reconcile right after a delivery is deferred');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 8, 'deferred reconcile left quantity unchanged');
UPDATE public.shopify_outbox SET sent_at = now() - interval '3 minutes' WHERE item_id = :'item_a' AND status = 'sent';
SELECT is((public.apply_shopify_inventory_level('inv-A', 9, '2026-12-01 12:40:00+00', 'reconcile'))->>'outcome', 'applied', 'reconcile apply');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'item_a' AND direction = 'reconcile'), 1, 'reconcile log row');
SELECT set_config('ravenpos.sync_origin', 'marker', TRUE);
SELECT is((public.apply_shopify_inventory_level('inv-A', 6, '2026-12-01 12:50:00+00', 'webhook'))->>'outcome', 'applied', 'back to 6');
SELECT is(current_setting('ravenpos.sync_origin', true), 'marker', 'sync_origin restored to its previous non-empty value');
SELECT set_config('ravenpos.sync_origin', '', TRUE);
-- complete with NULL available marks sent without applying.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at, claimed_at)
VALUES ('c4000000-0000-0000-0000-000000000091', :'item_a', 'inv-A', -1, 'sending', 1, now(), now());
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-000000000091', NULL, NULL))->>'outcome', 'sent',
  'complete with NULL available reports sent');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000091'), 'sent', 'NULL available still marks sent');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 6, 'NULL available left quantity alone');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'item_a'), 6, 'NULL available left shopify_available alone');
DELETE FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000091';

-- ---------------------------------------------------------------------------
-- apply: stale, equal timestamp, negatives, unknown, not enabled.
-- ---------------------------------------------------------------------------
SELECT is((public.apply_shopify_inventory_level('inv-A', 99, '2026-12-01 11:50:00+00', 'webhook'))->>'outcome',
  'stale', 'older timestamp is stale');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 6, 'stale left quantity unchanged');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'item_a'), 6, 'stale left shopify_available unchanged');
SELECT is((SELECT shopify_level_updated_at FROM public.items WHERE id = :'item_a'), '2026-12-01 12:50:00+00'::timestamptz, 'stale left timestamp unchanged');
SELECT is((public.apply_shopify_inventory_level('inv-A', 5, '2026-12-01 12:50:00+00', 'webhook'))->>'outcome',
  'applied', 'equal timestamp is applied');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 5, 'equal timestamp changed quantity');
SELECT is((public.apply_shopify_inventory_level('inv-A', -3, '2026-12-01 13:00:00+00', 'webhook'))->>'outcome', 'applied', 'negative applied');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), -3, 'negatives are mirrored');
SELECT is((public.apply_shopify_inventory_level('inv-A', 10, '2026-12-01 13:10:00+00', 'webhook'))->>'outcome', 'applied', 'reset to 10');
SELECT is((public.apply_shopify_inventory_level('inv-A', 11, NULL, 'webhook'))->>'outcome', 'applied', 'NULL timestamp is never stale');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'), 11, 'NULL timestamp apply changed quantity');
SELECT is((SELECT shopify_level_updated_at FROM public.items WHERE id = :'item_a'), '2026-12-01 13:10:00+00'::timestamptz,
  'NULL timestamp leaves the stored level timestamp alone');
SELECT is((public.apply_shopify_inventory_level('inv-A', 10, '2026-12-01 13:10:00+00', 'webhook'))->>'outcome', 'applied', 'back to 10');

SELECT is((public.apply_shopify_inventory_level('inv-NOPE', 1, now(), 'webhook'))::text,
  jsonb_build_object('outcome', 'unknown_item')::text, 'unlinked id is unknown_item');
SELECT is((public.apply_shopify_inventory_level('inv-OFF', 1, now(), 'webhook'))->>'outcome', 'not_enabled', 'linked but disabled is not_enabled (webhook)');
SELECT is((public.apply_shopify_inventory_level('inv-OFF', 1, now(), 'worker'))->>'outcome', 'not_enabled', 'not_enabled for worker too');
SELECT is((public.apply_shopify_inventory_level('inv-OFF', 1, now(), 'reconcile'))->>'outcome', 'not_enabled', 'not_enabled for reconcile too');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_off'), 10, 'not_enabled left quantity unchanged');
SELECT is((public.apply_shopify_inventory_level('inv-OFF', 3, '2026-12-01 13:20:00+00', 'enable'))->>'outcome', 'applied', 'enable source applies to a disabled item');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_off'), 3, 'enable changed quantity');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'item_off' AND direction = 'enable'), 1, 'enable log row');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_off'), 0, 'enable queued nothing');
SELECT throws_ok($$SELECT public.apply_shopify_inventory_level('inv-A', 1, now(), 'bogus')$$, 'P0001', 'Invalid Shopify sync source: bogus', 'invalid source rejected');

-- ---------------------------------------------------------------------------
-- claim: reclaim after 2 minutes, paused.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((public.adjust_synced_item_quantity(:'item_a'::uuid, -2, 'scan_inventory', gen_random_uuid())->>'quantity')::int, 8, 'adjust for reclaim test');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 1, 'claim #1');
UPDATE public.shopify_outbox SET claimed_at = now() - interval '3 minutes' WHERE item_id = :'item_a' AND status = 'sending';
SELECT is((SELECT attempts FROM public.claim_shopify_outbox(10)), 2, 'stale sending row is reclaimed with attempts 2');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'item_a' AND status <> 'sent'), 'sending', 'reclaimed row is sending again');

UPDATE public.shopify_outbox SET status = 'pending' WHERE item_id = :'item_a' AND status = 'sending';
UPDATE public.shopify_config SET sync_paused = TRUE WHERE is_active;
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 0, 'paused claim returns zero rows');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'item_a' AND status <> 'sent'), 'pending', 'paused claim left the row pending');
UPDATE public.shopify_config SET sync_paused = FALSE WHERE is_active;

-- next_attempt_at in the future is not claimed; limit is honoured.
UPDATE public.shopify_outbox SET next_attempt_at = now() + interval '1 hour' WHERE item_id = :'item_a' AND status = 'pending';
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 0, 'future next_attempt_at is not claimed');
DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, created_at) VALUES
  (:'item_c', 'inv-C', -1, now() - interval '4 seconds'),
  (:'item_a', 'inv-A', -1, now() - interval '3 seconds'),
  (:'item_a', 'inv-A', -1, now() - interval '2 seconds'),
  (:'item_a', 'inv-A', -1, now() - interval '1 second');
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 2, 'one claim returns one row per inventory item');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE status = 'sending'), 2, 'two rows are sending');
SELECT is((SELECT created_at = now() - interval '3 seconds' FROM public.shopify_outbox WHERE item_id = :'item_a' AND status = 'sending'), TRUE,
  'the oldest row of the item was claimed');
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 0, 'no row is handed out for an item with a row in flight');
DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta) VALUES
  (:'item_c', 'inv-C', -1), (:'item_a', 'inv-A', -1);
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(1)), 1, 'claim honours the limit');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE status = 'pending'), 1, 'one row left pending');
SELECT throws_ok($$SELECT * FROM public.claim_shopify_outbox(NULL)$$, 'P0001', 'p_limit must be a positive integer', 'NULL limit rejected');
SELECT throws_ok($$SELECT * FROM public.claim_shopify_outbox(0)$$, 'P0001', 'p_limit must be a positive integer', 'zero limit rejected');

-- Claim bookkeeping runs even when paused: stale requeue flags unknown outcome; 12h expiry.
DELETE FROM public.shopify_outbox;
UPDATE public.shopify_config SET sync_paused = TRUE WHERE is_active;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at, claimed_at, had_unknown_outcome) VALUES
  ('c4000000-0000-0000-0000-0000000000a1', :'item_e', 'inv-E', -1, 'sending', 1, now(), now() - interval '3 minutes', FALSE);
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at, had_unknown_outcome) VALUES
  ('c4000000-0000-0000-0000-0000000000a2', :'item_e', 'inv-E', -1, 'pending', 1, now() - interval '13 hours', TRUE),
  ('c4000000-0000-0000-0000-0000000000a3', :'item_e', 'inv-E', -1, 'pending', 1, now() - interval '13 hours', FALSE);
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 0, 'paused claim hands out nothing');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000a1'), 'pending', 'stale requeue ran while paused');
SELECT is((SELECT had_unknown_outcome FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000a1'), TRUE, 'stale requeue sets had_unknown_outcome');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000a2'), 'needs_review', 'expired row with unknown outcome needs review');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000a3'), 'failed', 'expired row without unknown outcome fails');
UPDATE public.shopify_config SET sync_paused = FALSE WHERE is_active;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at, had_unknown_outcome, created_at) VALUES
  ('c4000000-0000-0000-0000-0000000000a4', :'item_c', 'inv-C', -1, 'pending', 1, now() - interval '13 hours', TRUE, now() - interval '5 days'),
  ('c4000000-0000-0000-0000-0000000000a5', :'item_d', 'inv-D', -1, 'pending', 0, NULL, FALSE, now() - interval '5 days');
SELECT is((SELECT array_agg(id::text ORDER BY id) FROM public.claim_shopify_outbox(10)),
  ARRAY['c4000000-0000-0000-0000-0000000000a1','c4000000-0000-0000-0000-0000000000a5'],
  'claim returns the requeued row and the never-attempted old row, not the expired one');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000a4'), 'needs_review', 'expired row moved out of pending');

-- Double-count scenario: one in-flight row per item; complete marks sent before apply.
DELETE FROM public.shopify_outbox;
SELECT is((public.apply_shopify_inventory_level('inv-D', 10, '2026-12-02 00:00:00+00', 'reconcile'))->>'outcome', 'applied', 'inv-D at 10');
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, created_at) VALUES
  ('c4000000-0000-0000-0000-0000000000b1', :'item_d', 'inv-D', -1, now() - interval '2 seconds'),
  ('c4000000-0000-0000-0000-0000000000b2', :'item_d', 'inv-D', -2, now() - interval '1 second');
SELECT is((public.apply_shopify_inventory_level('inv-D', 10, '2026-12-02 00:00:00+00', 'webhook'))->>'outcome', 'applied', 'apply with two pending rows');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 7, 'quantity is 10 + -1 + -2');
SELECT is((SELECT array_agg(id::text) FROM public.claim_shopify_outbox(10)), ARRAY['c4000000-0000-0000-0000-0000000000b1'],
  'claim returns only the older row of the item');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000b1', 9, '2026-12-02 00:01:00+00'))->>'outcome', 'applied', 'complete first row');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 7, 'quantity 7 (9 + -2)');
SELECT is((SELECT array_agg(id::text) FROM public.claim_shopify_outbox(10)), ARRAY['c4000000-0000-0000-0000-0000000000b2'], 'next claim returns the second row');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000b2', 7, '2026-12-02 00:02:00+00'))->>'outcome', 'applied', 'complete second row');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 7, 'quantity still 7');

-- Late complete of a requeued row while another row of the item is sending: no apply.
DELETE FROM public.shopify_outbox;
SELECT is((public.apply_shopify_inventory_level('inv-D', 10, '2026-12-03 00:00:00+00', 'reconcile'))->>'outcome', 'applied', 'inv-D back at 10');
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, created_at) VALUES
  ('c4000000-0000-0000-0000-0000000000f2', :'item_d', 'inv-D', -2, now() - interval '2 seconds'),
  ('c4000000-0000-0000-0000-0000000000f1', :'item_d', 'inv-D', -1, now() - interval '1 second');
SELECT is((public.apply_shopify_inventory_level('inv-D', 10, '2026-12-03 00:00:00+00', 'webhook'))->>'outcome', 'applied', 'apply with R2 and R1 pending');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 7, 'quantity 7 before the interleaving');
UPDATE public.shopify_outbox SET status = 'sending', attempts = 1, first_attempt_at = now(), claimed_at = now()
  WHERE id = 'c4000000-0000-0000-0000-0000000000f2';
UPDATE public.shopify_outbox SET status = 'pending', attempts = 1, first_attempt_at = now(), had_unknown_outcome = TRUE
  WHERE id = 'c4000000-0000-0000-0000-0000000000f1';
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000f1', 9, '2026-12-04 00:00:00+00'))->>'outcome', 'sent',
  'late complete of a requeued row reports sent without applying');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000f1'), 'sent', 'late-completed row is sent');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 7, 'quantity unchanged: the sending row delta is not lost');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'item_d'), 10, 'shopify_available unchanged by the late complete');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000f2', 7, '2026-12-04 00:01:00+00'))->>'outcome', 'applied', 'complete of the sending row applies');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 7, 'quantity still 7');
SELECT is(public.shopify_undelivered_delta(:'item_d'::uuid), 0, 'nothing undelivered');

-- Late complete on failed / needs_review rows with a level: marks sent, no apply.
DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, last_error) VALUES
  ('c4000000-0000-0000-0000-0000000000f3', :'item_e', 'inv-E', -1, 'needs_review', 'timeout'),
  ('c4000000-0000-0000-0000-0000000000f4', :'item_e', 'inv-E', -1, 'failed', 'bad');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000f3', 5, '2026-12-04 00:00:00+00'))->>'outcome', 'sent', 'late complete on needs_review');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000f4', 5, '2026-12-04 00:00:00+00'))->>'outcome', 'sent', 'late complete on failed');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE status = 'sent' AND last_error IS NULL AND sent_at IS NOT NULL), 2, 'both sent, last_error cleared');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_e'), 0, 'late completes left quantity unchanged');

-- fail leaves failed and needs_review rows alone.
DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, last_error) VALUES
  ('c4000000-0000-0000-0000-0000000000f5', :'item_e', 'inv-E', -1, 'failed', 'orig'),
  ('c4000000-0000-0000-0000-0000000000f6', :'item_e', 'inv-E', -1, 'needs_review', 'orig');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000000f5', 'late', 'unknown'), 'failed', 'fail on failed returns failed');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000000f6', 'late', 'retryable'), 'needs_review', 'fail on needs_review returns needs_review');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE last_error = 'orig' AND NOT had_unknown_outcome), 2, 'failed and needs_review rows untouched');

-- Housekeeping, called directly.
DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at, claimed_at, had_unknown_outcome) VALUES
  ('c4000000-0000-0000-0000-0000000000f7', :'item_e', 'inv-E', -1, 'sending', 1, now(), now() - interval '3 minutes', FALSE),
  ('c4000000-0000-0000-0000-0000000000f8', :'item_e', 'inv-E', -1, 'pending', 1, now() - interval '13 hours', NULL, TRUE),
  ('c4000000-0000-0000-0000-0000000000f9', :'item_e', 'inv-E', -1, 'pending', 1, now() - interval '13 hours', NULL, FALSE),
  ('c4000000-0000-0000-0000-0000000000fa', :'item_e', 'inv-E', -1, 'sending', 1, now(), now(), FALSE);
SELECT is(public.shopify_outbox_housekeeping(), '{"requeued":1,"expired":2,"expired_failed":1,"expired_needs_review":1}'::jsonb, 'housekeeping returns the counts');
SELECT is((SELECT status || '/' || had_unknown_outcome::text FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000f7'), 'pending/true', 'stale sending row requeued and flagged');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000f8'), 'needs_review', 'expired flagged row needs review');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000f9'), 'failed', 'expired unflagged row failed');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000fa'), 'sending', 'fresh sending row untouched');
SELECT is(public.shopify_outbox_housekeeping(), '{"requeued":0,"expired":0,"expired_failed":0,"expired_needs_review":0}'::jsonb, 'second call is a no-op');
DELETE FROM public.shopify_outbox;

-- ---------------------------------------------------------------------------
-- fail_shopify_outbox and undelivered delta statuses (item E).
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at, had_unknown_outcome) VALUES
  ('c4000000-0000-0000-0000-000000000001', :'item_e', 'inv-E',  -1, 'sending', 1,  now(), FALSE),
  ('c4000000-0000-0000-0000-000000000002', :'item_e', 'inv-E',  -2, 'sending', 5,  now(), FALSE),
  ('c4000000-0000-0000-0000-000000000003', :'item_e', 'inv-E',  -4, 'sending', 2,  now(), FALSE),
  ('c4000000-0000-0000-0000-000000000004', :'item_e', 'inv-E',  -8, 'sending', 2,  now() - interval '13 hours', FALSE),
  ('c4000000-0000-0000-0000-000000000005', :'item_e', 'inv-E', -16, 'sending', 3,  now() - interval '13 hours', FALSE),
  ('c4000000-0000-0000-0000-000000000006', :'item_e', 'inv-E', -32, 'sending', 1,  now(), FALSE),
  ('c4000000-0000-0000-0000-000000000007', :'item_e', 'inv-E', -64, 'sending', 20, now(), FALSE),
  ('c4000000-0000-0000-0000-000000000008', :'item_e', 'inv-E', -128, 'sending', 1, now() - interval '13 hours', TRUE);

SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-000000000001', 'boom', 'retryable'), 'pending', 'retryable failure goes back to pending');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000001'), 'pending', 'row is pending');
SELECT is((SELECT last_error FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000001'), 'boom', 'last_error stored');
SELECT is((SELECT next_attempt_at FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000001'),
  now() + interval '60 seconds', 'backoff is 30s * 2^attempts');
SELECT ok((SELECT next_attempt_at > now() FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000001'), 'next_attempt_at is in the future');
SELECT is((SELECT had_unknown_outcome FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000001'), FALSE, 'retryable does not set unknown outcome');

SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-000000000002', 'bad request', 'definitive'), 'failed', 'definitive at 5 attempts fails');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000002'), 'failed', 'row is failed');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-000000000003', 'bad request', 'definitive'), 'pending', 'definitive below 5 attempts retries');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-000000000004', 'boom', 'retryable'), 'failed', 'past 12 hours without unknown outcome fails');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-000000000005', 'timeout', 'unknown'), 'needs_review', 'unknown outcome past 12 hours needs review');
SELECT is((SELECT had_unknown_outcome FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000005'), TRUE, 'unknown sets had_unknown_outcome');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-000000000006', 'timeout', 'unknown'), 'pending', 'unknown inside 12 hours retries');
SELECT is((SELECT had_unknown_outcome FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000006'), TRUE, 'unknown flag set on retry');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-000000000007', 'boom', 'retryable'), 'pending', 'high attempts still pending');
SELECT is((SELECT next_attempt_at FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000007'),
  now() + interval '1 hour', 'backoff capped at one hour');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-000000000008', 'bad', 'retryable'), 'needs_review',
  'earlier unknown outcome past 12 hours needs review even for a retryable error');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-000000000008'), 'needs_review', 'row 8 is needs_review');
-- Row 8 would otherwise count; flip it to sent for the delta arithmetic below, then back.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status, sent_at) VALUES
  (:'item_e', 'inv-E', 1000, 'sent', now()),
  (:'item_e', 'inv-E', 2000, 'voided', NULL),
  (:'item_e', 'inv-E', 4000, 'sending', NULL);
-- pending -1,-4,-32,-64 ; failed -2,-8 ; needs_review -16,-128 ; sent/voided/sending ignored.
SELECT is(public.shopify_undelivered_delta(:'item_e'::uuid), -255, 'pending, failed and needs_review count; sent, voided and sending do not');
SELECT is(public.shopify_undelivered_delta('c2000000-0000-0000-0000-0000000000ff'::uuid), 0, 'no rows sums to 0');

-- Backoff does not overflow.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at) VALUES
  ('c4000000-0000-0000-0000-0000000000c1', :'item_e', 'inv-E', -1, 'sending', 60, now());
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000000c1', 'boom', 'retryable'), 'pending', 'attempts 60 does not overflow');
SELECT is((SELECT next_attempt_at FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000c1'), now() + interval '1 hour', 'attempts 60 backs off one hour');
DELETE FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000c1';

-- fail only touches rows that are still sending.
DELETE FROM public.shopify_outbox WHERE shopify_inventory_item_id = 'inv-E';
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, next_attempt_at, sent_at) VALUES
  ('c4000000-0000-0000-0000-0000000000d1', :'item_e', 'inv-E', -1, 'sent', 2, now(), now()),
  ('c4000000-0000-0000-0000-0000000000d2', :'item_e', 'inv-E', -2, 'voided', 2, now(), NULL),
  ('c4000000-0000-0000-0000-0000000000d3', :'item_e', 'inv-E', -4, 'pending', 2, now() + interval '5 minutes', NULL);
SELECT is(public.shopify_undelivered_delta(:'item_e'::uuid), -4, 'baseline undelivered');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000000d1', 'late', 'unknown'), 'sent', 'fail on sent returns sent');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000000d2', 'late', 'unknown'), 'voided', 'fail on voided returns voided');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000000d3', 'late', 'unknown'), 'pending', 'fail on pending returns pending');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000d1'), 'sent', 'sent row stays sent');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000d2'), 'voided', 'voided row stays voided');
SELECT is((SELECT attempts::text || '/' || had_unknown_outcome::text || '/' || COALESCE(last_error, '-') || '/' || (next_attempt_at = now() + interval '5 minutes')::text
  FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000d3'), '2/false/-/true', 'pending row untouched');
SELECT is(public.shopify_undelivered_delta(:'item_e'::uuid), -4, 'undelivered unchanged by late failures');

-- complete accepts late completions.
DELETE FROM public.shopify_outbox WHERE shopify_inventory_item_id = 'inv-E';
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status) VALUES
  ('c4000000-0000-0000-0000-0000000000e1', :'item_e', 'inv-E', -1, 'sending'),
  ('c4000000-0000-0000-0000-0000000000e2', :'item_e', 'inv-E', -1, 'pending'),
  ('c4000000-0000-0000-0000-0000000000e3', :'item_e', 'inv-E', -1, 'failed'),
  ('c4000000-0000-0000-0000-0000000000e4', :'item_e', 'inv-E', -1, 'needs_review'),
  ('c4000000-0000-0000-0000-0000000000e5', :'item_e', 'inv-E', -1, 'sent'),
  ('c4000000-0000-0000-0000-0000000000e6', :'item_e', 'inv-E', -1, 'voided');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000e1', NULL, NULL))->>'outcome', 'sent', 'complete sending');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000e2', NULL, NULL))->>'outcome', 'sent', 'complete stale-requeued pending');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000e3', NULL, NULL))->>'outcome', 'sent', 'complete failed');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000e4', NULL, NULL))->>'outcome', 'sent', 'complete needs_review');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE id::text LIKE 'c4000000-0000-0000-0000-0000000000e%' AND status = 'sent'), 5,
  'all four plus the already-sent row are sent');
SELECT is((public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000e5', NULL, NULL))->>'outcome', 'already_sent', 'complete sent is already_sent');
SELECT throws_ok($$SELECT public.complete_shopify_outbox('c4000000-0000-0000-0000-0000000000e6', NULL, NULL)$$, 'SHV01',
  'Outbox row is voided: c4000000-0000-0000-0000-0000000000e6', 'complete voided is refused with SQLSTATE SHV01');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000000e6'), 'voided', 'voided stays voided');
SELECT is(public.shopify_undelivered_delta(:'item_e'::uuid), 0, 'completed rows no longer undelivered');

-- ---------------------------------------------------------------------------
-- reconcile candidates.
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_outbox WHERE shopify_inventory_item_id = 'inv-E';
SELECT is((SELECT COUNT(*)::int FROM public.shopify_reconcile_candidates(
    '[{"inventory_item_id":"inv-C","available":10}]'::jsonb) WHERE item_id = :'item_c'), 0, 'matching level yields no candidate');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_reconcile_candidates('[]'::jsonb) WHERE item_id = :'item_off'), 0,
  'disabled item is never a candidate');

CREATE TEMP TABLE rc ON COMMIT DROP AS
SELECT * FROM public.shopify_reconcile_candidates(
  '[{"inventory_item_id":"inv-C","available":12}]'::jsonb);
SELECT is((SELECT COUNT(*)::int FROM rc WHERE item_id = :'item_c'), 1, 'mismatched level yields a candidate');
SELECT is((SELECT expected FROM rc WHERE item_id = :'item_c'), 12, 'expected = available + undelivered');
SELECT is((SELECT ravenpos_quantity FROM rc WHERE item_id = :'item_c'), 10, 'ravenpos_quantity reported');
SELECT is((SELECT shopify_available FROM rc WHERE item_id = :'item_c'), 12, 'shopify_available reported');
SELECT is((SELECT undelivered FROM rc WHERE item_id = :'item_c'), 0, 'undelivered reported');
SELECT is((SELECT busy FROM rc WHERE item_id = :'item_c'), FALSE, 'quiet item is not busy');
SELECT is((SELECT missing_in_shopify FROM rc WHERE item_id = :'item_c'), FALSE, 'present item is not missing');
SELECT is((SELECT sku FROM rc WHERE item_id = :'item_c'), 'SHOPTEST-C3', 'sku reported');
SELECT is((SELECT shopify_inventory_item_id FROM rc WHERE item_id = :'item_c'), 'inv-C', 'inventory item id reported');
SELECT is((SELECT missing_in_shopify FROM rc WHERE item_id = :'item_d'), TRUE, 'item absent from the levels is missing_in_shopify');
SELECT is((SELECT busy FROM rc WHERE item_id = :'item_d'), FALSE, 'missing quiet item is not busy');
SELECT is((SELECT shopify_available FROM rc WHERE item_id = :'item_d'), NULL, 'missing item has no shopify_available');

SELECT is((SELECT missing_in_shopify FROM public.shopify_reconcile_candidates(
    '[{"inventory_item_id":"inv-C","available":null}]'::jsonb) WHERE item_id = :'item_c'), TRUE, 'null available is reported as missing');

-- Undelivered counted in expected.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status, created_at) VALUES
  (:'item_c', 'inv-C', -3, 'failed', now() - interval '1 hour');
SELECT is((SELECT expected FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-C","available":12}]'::jsonb) WHERE item_id = :'item_c'),
  9, 'expected subtracts undelivered');
SELECT is((SELECT undelivered FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-C","available":12}]'::jsonb) WHERE item_id = :'item_c'),
  -3, 'undelivered reported as -3');
SELECT is((SELECT busy FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-C","available":12}]'::jsonb) WHERE item_id = :'item_c'),
  FALSE, 'old failed row does not make the item busy');
DELETE FROM public.shopify_outbox WHERE item_id = :'item_c';

-- Busy: recent outbox row, recent webhook, sending row.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status, created_at) VALUES
  (:'item_c', 'inv-C', 5, 'sent', now() - interval '30 seconds');
SELECT is((SELECT busy FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-C","available":12}]'::jsonb) WHERE item_id = :'item_c'),
  TRUE, 'outbox row in the last 2 minutes makes the item busy');
DELETE FROM public.shopify_outbox WHERE item_id = :'item_c';
INSERT INTO public.shopify_webhook_events (webhook_id, topic, inventory_item_id, outcome, received_at)
VALUES ('wh-core-1', 'inventory_levels/update', 'inv-C', 'applied', now() - interval '30 seconds');
SELECT is((SELECT busy FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-C","available":12}]'::jsonb) WHERE item_id = :'item_c'),
  TRUE, 'webhook event in the last 2 minutes makes the item busy');
UPDATE public.shopify_webhook_events SET received_at = now() - interval '1 hour' WHERE webhook_id = 'wh-core-1';
SELECT is((SELECT busy FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-C","available":12}]'::jsonb) WHERE item_id = :'item_c'),
  FALSE, 'an old webhook event does not make the item busy');
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status, created_at) VALUES
  (:'item_c', 'inv-C', -1, 'sending', now() - interval '1 hour');
SELECT is((SELECT busy FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-C","available":12}]'::jsonb) WHERE item_id = :'item_c'),
  TRUE, 'a sending row makes the item busy');
DELETE FROM public.shopify_outbox WHERE item_id = :'item_c';

-- ---------------------------------------------------------------------------
-- status.
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_webhook_events;
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status, sent_at) VALUES
  (:'item_a', 'inv-A', -1, 'sent', '2026-12-01 09:00:00+00'),
  (:'item_a', 'inv-A', -1, 'sent', '2026-12-01 09:30:00+00'),
  (:'item_a', 'inv-A', -1, 'pending', NULL),
  (:'item_a', 'inv-A', -1, 'failed', NULL);
INSERT INTO public.shopify_webhook_events (webhook_id, topic, inventory_item_id, outcome, received_at) VALUES
  ('wh-core-2', 'inventory_levels/update', 'inv-A', 'applied', '2026-12-01 08:00:00+00'),
  ('wh-core-3', 'inventory_levels/update', 'inv-A', 'stale', '2026-12-01 08:15:00+00');
INSERT INTO public.shopify_sync_alerts (kind, acknowledged_at) VALUES
  ('outbox_failed', NULL), ('sync_paused', NULL), ('outbox_failed', now());
INSERT INTO public.sync_log (item_id, direction, old_quantity, new_quantity, success, created_at) VALUES
  (:'item_a', 'reconcile', 1, 2, TRUE, '2026-12-01 07:00:00+00'),
  (:'item_a', 'webhook_from_shopify', 1, 2, TRUE, '2030-01-01 00:00:00+00');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
CREATE TEMP TABLE st ON COMMIT DROP AS SELECT public.shopify_sync_status() AS s;
SELECT isnt((SELECT s FROM st), NULL, 'admin gets a status object');
SELECT throws_ok($$SELECT public.apply_shopify_inventory_level('inv-A', 1, now(), 'webhook')$$,
  '42501', NULL, 'authenticated cannot call apply');
SELECT throws_ok($$SELECT public.claim_shopify_outbox(1)$$, '42501', NULL, 'authenticated cannot call claim');
SELECT throws_ok($$SELECT public.shopify_reconcile_candidates('[]'::jsonb)$$, '42501', NULL, 'authenticated cannot call reconcile candidates');
RESET ROLE;

SELECT is((SELECT s->'config'->>'store_name' FROM st), 'shoptest', 'config.store_name');
SELECT is((SELECT s->'config'->>'location_name' FROM st), 'Test Location', 'config.location_name');
SELECT is((SELECT (s->'config'->>'sync_paused')::boolean FROM st), FALSE, 'config.sync_paused');
SELECT ok((SELECT s->'config' ? 'paused_reason' AND s->'config' ? 'paused_at' FROM st), 'config carries paused_reason and paused_at');
SELECT is((SELECT (s->>'linked')::int FROM st), (SELECT COUNT(*)::int FROM public.items WHERE shopify_inventory_item_id IS NOT NULL), 'linked count');
SELECT is((SELECT (s->>'enabled')::int FROM st), (SELECT COUNT(*)::int FROM public.items WHERE sync_enabled IS TRUE), 'enabled count');
SELECT is((SELECT s->'outbox' FROM st), '{"pending":1,"sending":0,"sent":2,"failed":1,"needs_review":0,"voided":0}'::jsonb, 'outbox counts per status');
SELECT is((SELECT (s->>'last_push_at')::timestamptz FROM st), '2026-12-01 09:30:00+00'::timestamptz, 'last_push_at is the latest sent_at');
SELECT is((SELECT (s->>'last_webhook_at')::timestamptz FROM st), '2026-12-01 08:15:00+00'::timestamptz, 'last_webhook_at is the latest received_at');
SELECT is((SELECT (s->>'last_reconcile_at')::timestamptz FROM st),
  (SELECT MAX(created_at) FROM public.sync_log WHERE direction = 'reconcile'), 'last_reconcile_at is the latest reconcile log row');
SELECT is((SELECT (s->>'open_alerts')::int FROM st), 2, 'open_alerts counts unacknowledged alerts');

-- Vendor gets null.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'vendor_id', TRUE);
SELECT is(public.shopify_sync_status(), NULL, 'vendor gets null status');
RESET ROLE;

-- Status with nothing recorded: null timestamps.
DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_webhook_events;
DELETE FROM public.sync_log WHERE direction = 'reconcile';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
CREATE TEMP TABLE st2 ON COMMIT DROP AS SELECT public.shopify_sync_status() AS s;
RESET ROLE;
SELECT is((SELECT s->>'last_push_at' FROM st2), NULL, 'last_push_at null when nothing sent');
SELECT is((SELECT s->>'last_webhook_at' FROM st2), NULL, 'last_webhook_at null when no events');
SELECT is((SELECT s->>'last_reconcile_at' FROM st2), NULL, 'last_reconcile_at null when none');


-- ---------------------------------------------------------------------------
-- release_shopify_outbox and the 'review' failure kind.
-- ---------------------------------------------------------------------------
SELECT has_function('public', 'release_shopify_outbox', ARRAY['uuid','timestamp with time zone'], 'release exists');
SELECT is(has_function_privilege('anon', 'public.release_shopify_outbox(uuid,timestamptz)', 'EXECUTE'), FALSE, 'anon cannot execute release');
SELECT is(has_function_privilege('authenticated', 'public.release_shopify_outbox(uuid,timestamptz)', 'EXECUTE'), FALSE, 'authenticated cannot execute release');
SELECT is(has_function_privilege('service_role', 'public.release_shopify_outbox(uuid,timestamptz)', 'EXECUTE'), TRUE, 'service_role can execute release');

DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at, claimed_at, had_unknown_outcome) VALUES
  ('c4000000-0000-0000-0000-0000000001a1', :'item_e', 'inv-E', -1, 'sending', 1, '2026-12-04 00:00:00+00', '2026-12-04 00:00:05+00', TRUE),
  ('c4000000-0000-0000-0000-0000000001a2', :'item_e', 'inv-E', -1, 'sending', 3, '2026-12-04 00:00:00+00', '2026-12-04 00:00:05+00', FALSE),
  ('c4000000-0000-0000-0000-0000000001a3', :'item_e', 'inv-E', -1, 'sending', 2, '2026-12-04 00:00:00+00', '2026-12-04 00:00:05+00', FALSE),
  ('c4000000-0000-0000-0000-0000000001a4', :'item_e', 'inv-E', -1, 'pending', 2, '2026-12-04 00:00:00+00', NULL, FALSE),
  ('c4000000-0000-0000-0000-0000000001a5', :'item_e', 'inv-E', -1, 'sent', 2, '2026-12-04 00:00:00+00', '2026-12-04 00:00:05+00', FALSE);
SELECT is(public.release_shopify_outbox('c4000000-0000-0000-0000-0000000001a1', '2026-12-04 00:00:05+00'), 'pending', 'release returns pending');
SELECT is((SELECT status || '/' || attempts || '/' || COALESCE(first_attempt_at::text, 'null') || '/' || COALESCE(claimed_at::text, 'null') FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001a1'),
  'pending/0/null/null', 'release: attempts 1 -> 0, first_attempt_at and claimed_at cleared');
SELECT is((SELECT had_unknown_outcome FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001a1'), TRUE, 'release leaves had_unknown_outcome untouched');
SELECT ok((SELECT next_attempt_at <= now() FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001a1'), 'released row is due immediately');
SELECT is(public.release_shopify_outbox('c4000000-0000-0000-0000-0000000001a2', '2026-12-04 00:00:05+00'), 'pending', 'release of attempts 3 returns pending');
SELECT is((SELECT attempts FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001a2'), 2, 'attempts 3 -> 2');
SELECT is((SELECT first_attempt_at FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001a2'), '2026-12-04 00:00:00+00'::timestamptz, 'first_attempt_at kept when attempts stay above 0');
SELECT is(public.release_shopify_outbox('c4000000-0000-0000-0000-0000000001a3', '2026-12-04 00:09:00+00'), 'sending', 'wrong claimed_at: no change');
SELECT is((SELECT attempts FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001a3'), 2, 'wrong claimed_at leaves attempts');
SELECT is(public.release_shopify_outbox('c4000000-0000-0000-0000-0000000001a4', NULL), 'pending', 'pending row: unchanged status');
SELECT is((SELECT attempts FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001a4'), 2, 'pending row attempts unchanged');
SELECT is(public.release_shopify_outbox('c4000000-0000-0000-0000-0000000001a5', '2026-12-04 00:00:05+00'), 'sent', 'sent row: unchanged status');
SELECT is((SELECT attempts FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001a5'), 2, 'sent row attempts unchanged');

-- 'review' kind.
DELETE FROM public.shopify_outbox;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, first_attempt_at) VALUES
  ('c4000000-0000-0000-0000-0000000001b1', :'item_e', 'inv-E', -1, 'sending', 1, now()),
  ('c4000000-0000-0000-0000-0000000001b2', :'item_e', 'inv-E', -1, 'voided', 1, now()),
  ('c4000000-0000-0000-0000-0000000001b3', :'item_e', 'inv-E', -1, 'pending', 1, now());
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000001b1', 'idem', 'review'), 'needs_review', 'review kind goes straight to needs_review');
SELECT is((SELECT had_unknown_outcome::text || '/' || last_error FROM public.shopify_outbox WHERE id = 'c4000000-0000-0000-0000-0000000001b1'), 'true/idem', 'review sets had_unknown_outcome and last_error');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000001b2', 'idem', 'review'), 'voided', 'review on voided returns voided');
SELECT is(public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000001b3', 'idem', 'review'), 'pending', 'review on non-sending row changes nothing');
SELECT throws_ok($$SELECT public.fail_shopify_outbox('c4000000-0000-0000-0000-0000000001b3', 'x', 'bogus')$$, 'P0001', 'Invalid failure kind: bogus', 'unknown kind still raises');
DELETE FROM public.shopify_outbox;

SELECT * FROM finish();
ROLLBACK;
