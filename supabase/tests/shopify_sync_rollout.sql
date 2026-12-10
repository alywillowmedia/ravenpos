-- Shopify sync rollout RPCs: snapshot, link, enable, restore, reversal, pause, retry,
-- resolve, plus the client-role sync-field guard and the claim eligibility rule.
-- Everything is synthetic and rolled back; the ~569 real Alywillow items are only
-- counted and restored inside the rolled-back transaction.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set other_consignor 'c5000000-0000-0000-0000-000000000001'
\set ra 'c5000000-0000-0000-0000-000000000011'
\set rb 'c5000000-0000-0000-0000-000000000012'
\set rc 'c5000000-0000-0000-0000-000000000013'
\set ro 'c5000000-0000-0000-0000-000000000014'
\set rd 'c5000000-0000-0000-0000-000000000015'
\set rz 'c5000000-0000-0000-0000-000000000016'
\set admin_id 'c5000000-0000-0000-0000-000000000021'

-- Shared-database hygiene (rolled back).
DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_webhook_events;
DELETE FROM public.shopify_sync_alerts;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
VALUES ('shoptest', 'loc-1', 'Test Location', :'aly', TRUE, TRUE);

INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active)
VALUES (:'other_consignor', 'SHOP-RO-1', 'Rollout Other Vendor', 0.60, TRUE);

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  (:'ra', :'aly', 'SHOPTEST-R1', 'Rollout A', 10, 10),
  (:'rb', :'aly', 'SHOPTEST-R2', 'Rollout B', 10, 8),
  (:'rc', :'aly', 'SHOPTEST-R3', 'Rollout C (never linked)', 10, 5),
  (:'ro', :'other_consignor', 'SHOPTEST-RO', 'Other vendor item', 10, 3);

-- Sentinel timestamps (the updated_at trigger is paused only for this fixture write).
ALTER TABLE public.items DISABLE TRIGGER items_updated_at;
UPDATE public.items SET updated_at = '2020-01-01 00:00:00+00' WHERE id = :'ro';
ALTER TABLE public.items ENABLE TRIGGER items_updated_at;

INSERT INTO auth.users (id) VALUES (:'admin_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id)
VALUES (:'admin_id', 'admin-shopify-rollout@example.test', 'admin', NULL, NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- ---------------------------------------------------------------------------
-- Existence and privileges.
-- ---------------------------------------------------------------------------
SELECT has_function('public', 'snapshot_shopify_sync', ARRAY['jsonb'], 'snapshot exists');
SELECT has_function('public', 'link_shopify_items', ARRAY['uuid','jsonb'], 'link exists');
SELECT has_function('public', 'enable_shopify_item_sync', ARRAY['uuid','integer','timestamp with time zone'], 'enable exists');
SELECT has_function('public', 'restore_shopify_sync_snapshot', ARRAY['uuid','boolean'], 'restore exists');
SELECT has_function('public', 'queue_shopify_reversal', ARRAY['uuid[]'], 'reversal exists');
SELECT has_function('public', 'set_shopify_sync_paused', ARRAY['boolean','text'], 'pause exists');
SELECT has_function('public', 'retry_shopify_outbox', ARRAY['uuid'], 'retry exists');
SELECT has_function('public', 'shopify_recent_alert_exists', ARRAY['text'], 'alert lookup exists');
SELECT has_function('public', 'resolve_shopify_outbox', ARRAY['uuid','text'], 'resolve exists');
SELECT has_function('public', 'items_shopify_sync_fields_guard', ARRAY[]::text[], 'sync fields guard exists');

SELECT is(has_function_privilege('anon', 'public.snapshot_shopify_sync(jsonb)', 'EXECUTE'), FALSE, 'anon cannot execute snapshot');
SELECT is(has_function_privilege('authenticated', 'public.snapshot_shopify_sync(jsonb)', 'EXECUTE'), FALSE, 'authenticated cannot execute snapshot');
SELECT is(has_function_privilege('service_role', 'public.snapshot_shopify_sync(jsonb)', 'EXECUTE'), TRUE, 'service_role can execute snapshot');
SELECT is(has_function_privilege('anon', 'public.link_shopify_items(uuid,jsonb)', 'EXECUTE'), FALSE, 'anon cannot execute link');
SELECT is(has_function_privilege('authenticated', 'public.link_shopify_items(uuid,jsonb)', 'EXECUTE'), FALSE, 'authenticated cannot execute link');
SELECT is(has_function_privilege('service_role', 'public.link_shopify_items(uuid,jsonb)', 'EXECUTE'), TRUE, 'service_role can execute link');
SELECT is(has_function_privilege('anon', 'public.enable_shopify_item_sync(uuid,integer,timestamptz)', 'EXECUTE'), FALSE, 'anon cannot execute enable');
SELECT is(has_function_privilege('authenticated', 'public.enable_shopify_item_sync(uuid,integer,timestamptz)', 'EXECUTE'), FALSE, 'authenticated cannot execute enable');
SELECT is(has_function_privilege('service_role', 'public.enable_shopify_item_sync(uuid,integer,timestamptz)', 'EXECUTE'), TRUE, 'service_role can execute enable');
SELECT is(has_function_privilege('anon', 'public.restore_shopify_sync_snapshot(uuid,boolean)', 'EXECUTE'), FALSE, 'anon cannot execute restore');
SELECT is(has_function_privilege('authenticated', 'public.restore_shopify_sync_snapshot(uuid,boolean)', 'EXECUTE'), FALSE, 'authenticated cannot execute restore');
SELECT is(has_function_privilege('service_role', 'public.restore_shopify_sync_snapshot(uuid,boolean)', 'EXECUTE'), TRUE, 'service_role can execute restore');
SELECT is(has_function_privilege('anon', 'public.queue_shopify_reversal(uuid[])', 'EXECUTE'), FALSE, 'anon cannot execute reversal');
SELECT is(has_function_privilege('authenticated', 'public.queue_shopify_reversal(uuid[])', 'EXECUTE'), FALSE, 'authenticated cannot execute reversal');
SELECT is(has_function_privilege('service_role', 'public.queue_shopify_reversal(uuid[])', 'EXECUTE'), TRUE, 'service_role can execute reversal');
SELECT is(has_function_privilege('anon', 'public.set_shopify_sync_paused(boolean,text)', 'EXECUTE'), FALSE, 'anon cannot execute pause');
SELECT is(has_function_privilege('authenticated', 'public.set_shopify_sync_paused(boolean,text)', 'EXECUTE'), FALSE, 'authenticated cannot execute pause');
SELECT is(has_function_privilege('service_role', 'public.set_shopify_sync_paused(boolean,text)', 'EXECUTE'), TRUE, 'service_role can execute pause');
SELECT is(has_function_privilege('anon', 'public.retry_shopify_outbox(uuid)', 'EXECUTE'), FALSE, 'anon cannot execute retry');
SELECT is(has_function_privilege('authenticated', 'public.retry_shopify_outbox(uuid)', 'EXECUTE'), FALSE, 'authenticated cannot execute retry');
SELECT is(has_function_privilege('service_role', 'public.retry_shopify_outbox(uuid)', 'EXECUTE'), TRUE, 'service_role can execute retry');
SELECT is(has_function_privilege('anon', 'public.shopify_recent_alert_exists(text)', 'EXECUTE'), FALSE, 'anon cannot execute alert lookup');
SELECT is(has_function_privilege('authenticated', 'public.shopify_recent_alert_exists(text)', 'EXECUTE'), FALSE, 'authenticated cannot execute alert lookup');
SELECT is(has_function_privilege('service_role', 'public.shopify_recent_alert_exists(text)', 'EXECUTE'), TRUE, 'service_role can execute alert lookup');
SELECT is(has_function_privilege('anon', 'public.resolve_shopify_outbox(uuid,text)', 'EXECUTE'), FALSE, 'anon cannot execute resolve');
SELECT is(has_function_privilege('authenticated', 'public.resolve_shopify_outbox(uuid,text)', 'EXECUTE'), FALSE, 'authenticated cannot execute resolve');
SELECT is(has_function_privilege('service_role', 'public.resolve_shopify_outbox(uuid,text)', 'EXECUTE'), TRUE, 'service_role can execute resolve');
SELECT is(has_function_privilege('anon', 'public.items_shopify_sync_fields_guard()', 'EXECUTE'), FALSE, 'anon cannot execute sync fields guard');
SELECT is(has_function_privilege('authenticated', 'public.items_shopify_sync_fields_guard()', 'EXECUTE'), FALSE, 'authenticated cannot execute sync fields guard');

-- ---------------------------------------------------------------------------
-- Snapshot.
-- ---------------------------------------------------------------------------
SELECT public.snapshot_shopify_sync(
  jsonb_build_array(jsonb_build_object('item_id', :'ra'::uuid, 'available', 7))) AS batch \gset

SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'batch'),
  (SELECT COUNT(*)::int FROM public.items WHERE consignor_id = :'aly'),
  'snapshot has one row per Alywillow item');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'batch' AND item_id = :'ro'), 0,
  'snapshot excludes the other vendor');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots s
           JOIN public.items i ON i.id = s.item_id
           WHERE s.batch_id = :'batch' AND i.consignor_id <> :'aly'), 0,
  'snapshot holds only Alywillow items');
SELECT is((SELECT (item_row->>'quantity')::int FROM public.shopify_sync_snapshots WHERE batch_id = :'batch' AND item_id = :'ra'),
  10, 'snapshot item_row carries the quantity');
SELECT is((SELECT shopify_available FROM public.shopify_sync_snapshots WHERE batch_id = :'batch' AND item_id = :'ra'),
  7, 'snapshot takes shopify_available from the levels');
SELECT is((SELECT shopify_available FROM public.shopify_sync_snapshots WHERE batch_id = :'batch' AND item_id = :'rb'),
  NULL, 'snapshot leaves shopify_available null where no level was given');

-- An item created after the snapshot is outside the batch; the other vendor is outside too.
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity)
VALUES (:'rd', :'aly', 'SHOPTEST-R4', 'Rollout D (after snapshot)', 10, 6);
ALTER TABLE public.items DISABLE TRIGGER items_updated_at;
UPDATE public.items SET updated_at = '2020-01-01 00:00:00+00' WHERE id = :'rd';
ALTER TABLE public.items ENABLE TRIGGER items_updated_at;

-- ---------------------------------------------------------------------------
-- Link.
-- ---------------------------------------------------------------------------
SELECT throws_ok(
  $$SELECT public.link_shopify_items('c5ffffff-0000-0000-0000-000000000000'::uuid, '[]'::jsonb)$$,
  'P0001', 'Snapshot required before linking', 'link with an unknown batch is rejected');
SELECT throws_ok(
  format($f$SELECT public.link_shopify_items(%L::uuid, %L::jsonb)$f$, :'batch',
    jsonb_build_array(jsonb_build_object('item_id', :'ro', 'shopify_product_id', 'p-O',
      'shopify_variant_id', 'v-O', 'shopify_inventory_item_id', 'inv-O'))::text),
  'P0001', NULL, 'link of an other-vendor item is rejected');
SELECT throws_ok(
  format($f$SELECT public.link_shopify_items(%L::uuid, %L::jsonb)$f$, :'batch',
    jsonb_build_array(jsonb_build_object('item_id', :'rd', 'shopify_product_id', 'p-D',
      'shopify_variant_id', 'v-D', 'shopify_inventory_item_id', 'inv-D'))::text),
  'P0001', NULL, 'link of an item outside the batch is rejected');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'ro'), NULL, 'other-vendor item stays unlinked');

SELECT is(public.link_shopify_items(:'batch'::uuid, jsonb_build_array(
  jsonb_build_object('item_id', :'ra', 'shopify_product_id', 'p-A', 'shopify_variant_id', 'v-A', 'shopify_inventory_item_id', 'inv-RA'),
  jsonb_build_object('item_id', :'rb', 'shopify_product_id', 'p-B', 'shopify_variant_id', 'v-B', 'shopify_inventory_item_id', 'inv-RB'))),
  2, 'link returns rows updated');
SELECT is((SELECT shopify_product_id || '/' || shopify_variant_id || '/' || shopify_inventory_item_id FROM public.items WHERE id = :'ra'),
  'p-A/v-A/inv-RA', 'link sets the three ids');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'ra'), FALSE, 'link leaves sync_enabled false');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ra'), 10, 'link leaves quantity alone');

-- No open rows: relinking to a different inventory item id is allowed.
SELECT is(public.link_shopify_items(:'batch'::uuid, jsonb_build_array(
  jsonb_build_object('item_id', :'rb', 'shopify_product_id', 'p-B', 'shopify_variant_id', 'v-B', 'shopify_inventory_item_id', 'inv-RB2'))),
  1, 'relink without open outbox rows is allowed');

-- ---------------------------------------------------------------------------
-- Enable.
-- ---------------------------------------------------------------------------
SELECT throws_ok(
  format($f$SELECT public.enable_shopify_item_sync(%L::uuid, 1, now())$f$, :'rc'),
  'P0001', NULL, 'enable of an unlinked item is rejected');
SELECT throws_ok(
  format($f$SELECT public.enable_shopify_item_sync(%L::uuid, 1, now())$f$, :'ro'),
  'P0001', NULL, 'enable of an other-vendor item is rejected');

SELECT is((public.enable_shopify_item_sync(:'ra'::uuid, 42, now()))->>'outcome', 'applied', 'enable applies');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ra'), 42, 'enable sets quantity to the Shopify level');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'ra'), TRUE, 'enable sets sync_enabled');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'ra'), 42, 'enable stores shopify_available');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'ra'), 0, 'enable queued nothing');
SELECT is(COALESCE(current_setting('ravenpos.sync_origin', true), ''), '', 'sync_origin is not left set after enable');

-- Deferred: a row in flight means enable changes nothing and reports the outcome.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, claimed_at, first_attempt_at)
VALUES ('c5000000-0000-0000-0000-0000000000d1', :'rb', 'inv-RB2', -1, 'sending', 1, now(), now());
SELECT is((public.enable_shopify_item_sync(:'rb'::uuid, 5, now()))->>'outcome', 'deferred', 'enable is deferred while a row is sending');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'rb'), FALSE, 'deferred enable leaves sync_enabled false');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rb'), 8, 'deferred enable leaves quantity alone');
DELETE FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000d1';
SELECT is((public.enable_shopify_item_sync(:'rb'::uuid, 5, now()))->>'outcome', 'applied', 'enable succeeds once nothing is in flight');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'rb'), TRUE, 'rb is enabled');

-- ---------------------------------------------------------------------------
-- Client roles cannot change sync fields.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);

SELECT throws_ok(
  format($f$UPDATE public.items SET sync_enabled = false, quantity = 99 WHERE id = %L$f$, :'ra'),
  'P0001', NULL, 'authenticated cannot disable sync and set quantity in one statement');
SELECT throws_ok(
  format($f$UPDATE public.items SET sync_enabled = false WHERE id = %L$f$, :'ra'),
  'P0001', 'Shopify sync fields can only be changed by the sync', 'authenticated cannot disable sync');
SELECT throws_ok(
  format($f$UPDATE public.items SET shopify_inventory_item_id = 'inv-HACK' WHERE id = %L$f$, :'ra'),
  'P0001', 'Shopify sync fields can only be changed by the sync', 'authenticated cannot relink');
SELECT throws_ok(
  format($f$UPDATE public.items SET shopify_available = 1 WHERE id = %L$f$, :'ra'),
  'P0001', 'Shopify sync fields can only be changed by the sync', 'authenticated cannot set shopify_available');
SELECT throws_ok(
  format($f$UPDATE public.items SET sync_enabled = true WHERE id = %L$f$, :'rc'),
  'P0001', 'Shopify sync fields can only be changed by the sync', 'authenticated cannot enable sync');
SELECT lives_ok(
  format($f$UPDATE public.items SET name = 'Renamed A', sync_enabled = true, shopify_product_id = 'p-A',
    shopify_variant_id = 'v-A', shopify_inventory_item_id = 'inv-RA', shopify_available = 42,
    shopify_level_updated_at = shopify_level_updated_at WHERE id = %L$f$, :'ra'),
  'authenticated update with unchanged sync values lives');
SELECT lives_ok(
  $$INSERT INTO public.items (consignor_id, sku, name, price, quantity)
    VALUES ('3b8c16cc-b807-4c03-a9ed-de7bdb74ead8', 'SHOPTEST-R9', 'Ordinary insert', 5, 1)$$,
  'authenticated insert of an ordinary item lives');
SELECT throws_ok(
  $$INSERT INTO public.items (consignor_id, sku, name, price, quantity, sync_enabled)
    VALUES ('3b8c16cc-b807-4c03-a9ed-de7bdb74ead8', 'SHOPTEST-R8', 'Synced insert', 5, 1, true)$$,
  'P0001', 'Shopify sync fields can only be changed by the sync', 'authenticated insert with sync_enabled is rejected');
SELECT throws_ok(
  $$INSERT INTO public.items (consignor_id, sku, name, price, quantity, shopify_inventory_item_id)
    VALUES ('3b8c16cc-b807-4c03-a9ed-de7bdb74ead8', 'SHOPTEST-R7', 'Linked insert', 5, 1, 'inv-X')$$,
  'P0001', 'Shopify sync fields can only be changed by the sync', 'authenticated insert with an inventory id is rejected');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'ra'), 42, 'rejected statements left quantity alone');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'ra'), TRUE, 'rejected statements left sync_enabled alone');

SET LOCAL ROLE service_role;
SELECT lives_ok(
  format($f$UPDATE public.items SET shopify_available = 42, shopify_level_updated_at = now() WHERE id = %L$f$, :'rz'),
  'service_role may change sync fields (no rows needed)');
SELECT lives_ok(
  format($f$UPDATE public.items SET shopify_available = 42 WHERE id = %L$f$, :'ra'),
  'service_role may change sync fields on a synced item');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Open changes block relinking to a different inventory item.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is(public.adjust_synced_item_quantity(:'ra'::uuid, -1, 'scan'), 41, 'adjust queues a delta for ra');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'ra' AND status = 'pending'), 1, 'ra has one pending row');

SELECT throws_ok(
  format($f$SELECT public.link_shopify_items(%L::uuid, %L::jsonb)$f$, :'batch',
    jsonb_build_array(jsonb_build_object('item_id', :'ra', 'shopify_product_id', 'p-A',
      'shopify_variant_id', 'v-A', 'shopify_inventory_item_id', 'inv-OTHER'))::text),
  'P0001', 'Item has open Shopify sync changes', 'relink to a different inventory item with open rows is rejected');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'ra'), 'inv-RA', 'rejected relink left the link alone');
SELECT is(public.link_shopify_items(:'batch'::uuid, jsonb_build_array(
  jsonb_build_object('item_id', :'ra', 'shopify_product_id', 'p-A', 'shopify_variant_id', 'v-A', 'shopify_inventory_item_id', 'inv-RA'))),
  1, 'relink to the same inventory item with open rows is allowed');

-- ---------------------------------------------------------------------------
-- Restore: refused while changes are being sent.
-- ---------------------------------------------------------------------------
SELECT public.set_shopify_sync_paused(FALSE, NULL);
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, claimed_at, first_attempt_at)
VALUES ('c5000000-0000-0000-0000-0000000000d2', :'rb', 'inv-RB2', -1, 'sending', 1, now(), now());
SELECT throws_ok(
  format($f$SELECT public.restore_shopify_sync_snapshot(%L::uuid, false)$f$, :'batch'),
  'P0001', 'Shopify sync changes are being sent; try again in a moment', 'restore is refused while a row is being sent');
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), FALSE, 'refused restore did not pause (check happens first)');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ra'), 41, 'refused restore left quantity alone');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'ra'), TRUE, 'refused restore left sync_enabled alone');

-- A sending row older than 2 minutes no longer blocks.
UPDATE public.shopify_outbox SET claimed_at = now() - interval '3 minutes'
WHERE id = 'c5000000-0000-0000-0000-0000000000d2';

-- ---------------------------------------------------------------------------
-- Restore (keep pending rows).
-- ---------------------------------------------------------------------------
SELECT is(public.restore_shopify_sync_snapshot(:'batch'::uuid, FALSE),
  (SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'batch'),
  'restore returns the number of items restored');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ra'), 10, 'restore puts the snapshot quantity back');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'ra'), FALSE, 'restore puts sync_enabled back');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'ra'), NULL, 'restore puts the link back (unlinked)');
SELECT is((SELECT shopify_product_id FROM public.items WHERE id = :'ra'), NULL, 'restore puts the product id back');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'ra'), NULL, 'restore puts shopify_available back');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rb'), 8, 'restore puts rb quantity back');
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), TRUE, 'restore pauses sync');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'ra'), 'pending', 'restore without void keeps the pending row');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'ra'), 1, 'restore queued nothing new');
SELECT is(COALESCE(current_setting('ravenpos.sync_origin', true), ''), '', 'sync_origin is not left set after restore');
-- Other vendor and post-snapshot items are untouched.
SELECT is((SELECT updated_at FROM public.items WHERE id = :'ro'), '2020-01-01 00:00:00+00'::timestamptz, 'other vendor updated_at unchanged');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ro'), 3, 'other vendor quantity unchanged');
SELECT is((SELECT updated_at FROM public.items WHERE id = :'rd'), '2020-01-01 00:00:00+00'::timestamptz, 'item outside the batch updated_at unchanged');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rd'), 6, 'item outside the batch quantity unchanged');

-- ---------------------------------------------------------------------------
-- Claim eligibility: resuming after a restore sends nothing for unlinked items.
-- ---------------------------------------------------------------------------
SELECT public.set_shopify_sync_paused(FALSE, NULL);
SET LOCAL ROLE service_role;
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 0,
  'claim hands out nothing for rows of restored (disabled, unlinked) items');
RESET ROLE;
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'ra'), 'pending', 'the restored item row is still pending');

-- ---------------------------------------------------------------------------
-- Restore with void.
-- ---------------------------------------------------------------------------
SELECT is(public.restore_shopify_sync_snapshot(:'batch'::uuid, TRUE),
  (SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'batch'),
  'restore with void returns items restored');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'ra'), 'voided', 'restore with void voids the pending row');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'rb' AND status <> 'voided'), 0, 'restore with void voids rb rows too');

-- Positive control: relink, enable, adjust, resume -> the row is claimed.
SELECT public.link_shopify_items(:'batch'::uuid, jsonb_build_array(
  jsonb_build_object('item_id', :'ra', 'shopify_product_id', 'p-A', 'shopify_variant_id', 'v-A', 'shopify_inventory_item_id', 'inv-RA')));
SELECT is((public.enable_shopify_item_sync(:'ra'::uuid, 20, now()))->>'outcome', 'applied', 'ra enabled again');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is(public.adjust_synced_item_quantity(:'ra'::uuid, -1, 'scan'), 19, 'adjust queues a new delta');
RESET ROLE;
SELECT public.set_shopify_sync_paused(FALSE, NULL);
SET LOCAL ROLE service_role;
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 1, 'claim hands out the row of a synced, linked item');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Reversal.
-- ---------------------------------------------------------------------------
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity)
VALUES (:'rz', :'aly', 'SHOPTEST-R5', 'Rollout Z (outbox fixtures)', 10, 4);
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, sent_at) VALUES
  ('c5000000-0000-0000-0000-0000000000e1', :'rz', 'inv-RZ', -1, 'sent', now()),
  ('c5000000-0000-0000-0000-0000000000e2', :'rz', 'inv-RZ', 2, 'sent', now());
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status) VALUES
  ('c5000000-0000-0000-0000-0000000000e3', :'rz', 'inv-RZ', -1, 'pending'),
  ('c5000000-0000-0000-0000-0000000000e4', :'rz', 'inv-RZ', -1, 'failed');

SELECT is(public.queue_shopify_reversal(ARRAY['c5000000-0000-0000-0000-0000000000e1']::uuid[]), 1, 'reversal of a sent row queues one row');
SELECT is((SELECT delta FROM public.shopify_outbox WHERE reverses_outbox_id = 'c5000000-0000-0000-0000-0000000000e1'), 1, 'reversal row has the opposite delta');
SELECT is((SELECT status FROM public.shopify_outbox WHERE reverses_outbox_id = 'c5000000-0000-0000-0000-0000000000e1'), 'pending', 'reversal row is pending');
SELECT is((SELECT item_id || '/' || shopify_inventory_item_id || '/' || reason FROM public.shopify_outbox WHERE reverses_outbox_id = 'c5000000-0000-0000-0000-0000000000e1'),
  :'rz' || '/inv-RZ/reversal', 'reversal row copies item and inventory item and sets the reason');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rz'), 4, 'reversal does not change items.quantity');
SELECT is(public.queue_shopify_reversal(ARRAY['c5000000-0000-0000-0000-0000000000e1']::uuid[]), 0, 'a second reversal of the same row queues nothing');
SELECT is(public.queue_shopify_reversal(ARRAY['c5000000-0000-0000-0000-0000000000e3', 'c5000000-0000-0000-0000-0000000000e4']::uuid[]), 0, 'pending and failed rows are not reversed');
SELECT is(public.queue_shopify_reversal(ARRAY['c5000000-0000-0000-0000-0000000000e1', 'c5000000-0000-0000-0000-0000000000e2', 'c5000000-0000-0000-0000-0000000000e3']::uuid[]), 1, 'a mixed list reverses only the new sent row');

-- ---------------------------------------------------------------------------
-- Retry.
-- ---------------------------------------------------------------------------
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, had_unknown_outcome, first_attempt_at) VALUES
  ('c5000000-0000-0000-0000-0000000000f1', :'rz', 'inv-RZ', -1, 'failed', 5, FALSE, now() - interval '13 hours'),
  ('c5000000-0000-0000-0000-0000000000f2', :'rz', 'inv-RZ', -1, 'failed', 5, TRUE, now() - interval '13 hours');
SELECT throws_ok($$SELECT public.retry_shopify_outbox('c5000000-0000-0000-0000-0000000000f2')$$,
  'P0001', NULL, 'retry of a failed row with unknown outcome is rejected');
SELECT throws_ok($$SELECT public.retry_shopify_outbox('c5000000-0000-0000-0000-0000000000e3')$$,
  'P0001', NULL, 'retry of a pending row is rejected');
SELECT lives_ok($$SELECT public.retry_shopify_outbox('c5000000-0000-0000-0000-0000000000f1')$$, 'retry of a failed known-outcome row works');
SELECT is((SELECT status || '/' || attempts FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000f1'), 'pending/0', 'retry resets status and attempts');
SELECT is((SELECT first_attempt_at FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000f1'), NULL, 'retry starts a fresh retry window');
SELECT is((SELECT next_attempt_at <= now() FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000f1'), TRUE, 'retry makes the row due');
SELECT is((public.shopify_outbox_housekeeping())->>'expired', '0', 'a retried row is not expired again by housekeeping');

-- ---------------------------------------------------------------------------
-- Resolve.
-- ---------------------------------------------------------------------------
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, had_unknown_outcome) VALUES
  ('c5000000-0000-0000-0000-0000000000a1', :'rz', 'inv-RZ', -3, 'needs_review', TRUE),
  ('c5000000-0000-0000-0000-0000000000a2', :'rz', 'inv-RZ', -1, 'needs_review', TRUE);
SELECT throws_ok($$SELECT public.resolve_shopify_outbox('c5000000-0000-0000-0000-0000000000a1', 'bogus')$$,
  'P0001', NULL, 'unknown resolution is rejected');
SELECT throws_ok($$SELECT public.resolve_shopify_outbox('c5000000-0000-0000-0000-0000000000e3', 'resend')$$,
  'P0001', NULL, 'resolving a pending row is rejected');
SELECT throws_ok($$SELECT public.resolve_shopify_outbox('c5000000-0000-0000-0000-0000000000e1', 'delivered')$$,
  'P0001', NULL, 'resolving a sent row is rejected');
SELECT lives_ok($$SELECT public.resolve_shopify_outbox('c5000000-0000-0000-0000-0000000000a1', 'resend')$$, 'resend works');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000a1'), 'voided', 'resend voids the original');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE reason = 'resend' AND item_id = :'rz' AND delta = -3 AND status = 'pending'
           AND id <> 'c5000000-0000-0000-0000-0000000000a1' AND shopify_inventory_item_id = 'inv-RZ'), 1, 'resend queues one new pending row with a new id and the same delta');
SELECT lives_ok($$SELECT public.resolve_shopify_outbox('c5000000-0000-0000-0000-0000000000a2', 'delivered')$$, 'delivered works');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000a2'), 'sent', 'delivered marks the row sent');
SELECT is((SELECT sent_at IS NOT NULL FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000a2'), TRUE, 'delivered sets sent_at');

-- ---------------------------------------------------------------------------
-- Pause, resume, alert lookup.
-- ---------------------------------------------------------------------------
SELECT public.set_shopify_sync_paused(TRUE, 'manual check');
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), TRUE, 'pause sets sync_paused');
SELECT is((SELECT paused_reason FROM public.shopify_config WHERE is_active), 'manual check', 'pause stores the reason');
SELECT is((SELECT paused_at IS NOT NULL FROM public.shopify_config WHERE is_active), TRUE, 'pause stamps paused_at');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_alerts WHERE kind = 'sync_paused' AND detail->>'reason' = 'manual check'), 1, 'pause inserts a sync_paused alert');
SELECT is(public.shopify_recent_alert_exists('sync_paused'), TRUE, 'recent unacknowledged alert is found');
SELECT is(public.shopify_recent_alert_exists('outbox_failed'), FALSE, 'no alert of another kind');
UPDATE public.shopify_sync_alerts SET acknowledged_at = now() WHERE kind = 'sync_paused';
SELECT is(public.shopify_recent_alert_exists('sync_paused'), FALSE, 'acknowledged alert is not recent');
UPDATE public.shopify_sync_alerts SET acknowledged_at = NULL, created_at = now() - interval '2 hours' WHERE kind = 'sync_paused';
SELECT is(public.shopify_recent_alert_exists('sync_paused'), FALSE, 'old alert is not recent');
SELECT public.set_shopify_sync_paused(FALSE, NULL);
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), FALSE, 'resume clears sync_paused');
SELECT is((SELECT paused_at FROM public.shopify_config WHERE is_active), NULL, 'resume clears paused_at');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_alerts WHERE kind = 'sync_paused'), 1, 'resume inserts no alert');

-- ---------------------------------------------------------------------------
-- No active configuration.
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_config;
SELECT throws_ok($$SELECT public.set_shopify_sync_paused(TRUE, 'x')$$, 'P0001', 'No active Shopify configuration', 'pause without config is rejected');
SELECT throws_ok($$SELECT public.snapshot_shopify_sync('[]'::jsonb)$$, 'P0001', 'No active Shopify configuration', 'snapshot without config is rejected');

SELECT * FROM finish();
ROLLBACK;
