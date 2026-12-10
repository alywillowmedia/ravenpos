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
\set rr 'c5000000-0000-0000-0000-000000000017'
\set q1 'c5000000-0000-0000-0000-000000000018'
\set q2 'c5000000-0000-0000-0000-000000000019'
\set sa 'c5000000-0000-0000-0000-000000000031'
\set sb 'c5000000-0000-0000-0000-000000000032'
\set ru 'c5000000-0000-0000-0000-000000000033'
\set rn 'c5000000-0000-0000-0000-000000000034'
\set rs 'c5000000-0000-0000-0000-000000000035'
\set rh 'c5000000-0000-0000-0000-000000000036'
\set rf 'c5000000-0000-0000-0000-000000000037'
\set rt 'c5000000-0000-0000-0000-000000000038'
\set zz 'c5000000-0000-0000-0000-000000000041'
\set xx 'c5000000-0000-0000-0000-000000000042'
\set yy 'c5000000-0000-0000-0000-000000000043'
\set vv 'c5000000-0000-0000-0000-000000000044'
\set ww 'c5000000-0000-0000-0000-000000000045'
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
  (:'rz', :'aly', 'SHOPTEST-R5', 'Rollout Z (outbox fixtures)', 10, 4),
  (:'rr', :'aly', 'SHOPTEST-R6', 'Rollout R (recovery sequence)', 10, 12),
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
SELECT has_function('public', 'void_shopify_outbox', ARRAY['uuid'], 'void exists');
SELECT has_function('public', 'shopify_outbox_row_eligible', ARRAY['uuid','text','text'], 'eligibility helper exists');
SELECT is(has_function_privilege('anon', 'public.void_shopify_outbox(uuid)', 'EXECUTE'), FALSE, 'anon cannot execute void');
SELECT is(has_function_privilege('authenticated', 'public.void_shopify_outbox(uuid)', 'EXECUTE'), FALSE, 'authenticated cannot execute void');
SELECT is(has_function_privilege('service_role', 'public.void_shopify_outbox(uuid)', 'EXECUTE'), TRUE, 'service_role can execute void');
SELECT is(has_function_privilege('anon', 'public.shopify_outbox_row_eligible(uuid,text,text)', 'EXECUTE'), FALSE, 'anon cannot execute eligibility helper');
SELECT is(has_function_privilege('authenticated', 'public.shopify_outbox_row_eligible(uuid,text,text)', 'EXECUTE'), FALSE, 'authenticated cannot execute eligibility helper');
SELECT is(has_function_privilege('service_role', 'public.shopify_outbox_row_eligible(uuid,text,text)', 'EXECUTE'), TRUE, 'service_role can execute eligibility helper');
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

-- Backdate the batch so outbox rows created later in this transaction count as "after".
UPDATE public.shopify_sync_snapshots SET created_at = now() - interval '1 hour' WHERE batch_id = :'batch';
-- A never-synced item sold after the snapshot: restore must keep this quantity.
UPDATE public.items SET quantity = 7 WHERE id = :'rc';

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

-- An ordinary open row (stale delta) blocks enabling; it must be voided first.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, claimed_at, first_attempt_at)
VALUES ('c5000000-0000-0000-0000-0000000000d0', :'rb', 'inv-RB2', -1, 'sending', 1, now(), now());
SELECT throws_ok(
  format($f$SELECT public.enable_shopify_item_sync(%L::uuid, 5, now())$f$, :'rb'),
  'P0001', 'Item has open Shopify sync changes', 'enable with an open ordinary row is rejected');
DELETE FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000d0';

-- Deferred: a reversal row in flight means enable changes nothing and reports the outcome.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, claimed_at, first_attempt_at, reason)
VALUES ('c5000000-0000-0000-0000-0000000000d1', :'rb', 'inv-RB2', -1, 'sending', 1, now(), now(), 'reversal');
SELECT is((public.enable_shopify_item_sync(:'rb'::uuid, 5, now()))->>'outcome', 'deferred', 'enable is deferred while a reversal row is sending');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'rb'), FALSE, 'deferred enable leaves sync_enabled false');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rb'), 8, 'deferred enable leaves quantity alone');
DELETE FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000d1';
SELECT is((public.enable_shopify_item_sync(:'rb'::uuid, 5, now()))->>'outcome', 'applied', 'enable succeeds once nothing is in flight');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'rb'), TRUE, 'rb is enabled');
SELECT throws_ok(
  format($f$SELECT public.link_shopify_items(%L::uuid, %L::jsonb)$f$, :'batch',
    jsonb_build_array(jsonb_build_object('item_id', :'rb', 'shopify_product_id', 'p-B',
      'shopify_variant_id', 'v-B', 'shopify_inventory_item_id', 'inv-RB3'))::text),
  'P0001', 'Disable sync before relinking', 'relinking a synced item to another inventory item is rejected');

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
  'service_role may change sync fields');
SELECT lives_ok(
  format($f$UPDATE public.items SET shopify_available = 42 WHERE id = %L$f$, :'ra'),
  'service_role may change sync fields on a synced item');
RESET ROLE;
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'rz'), 42, 'service_role change on rz took effect');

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
-- rd is outside the batch: its outbox rows must survive every restore.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status)
VALUES ('c5000000-0000-0000-0000-0000000000d3', :'rd', 'inv-RD', -1, 'pending');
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
SELECT public.restore_shopify_sync_snapshot(:'batch'::uuid, FALSE) AS res1 \gset
SELECT (:'res1'::jsonb)->>'pre_restore_batch_id' AS pre1 \gset

SELECT is((:'res1'::jsonb)->>'restored', '2', 'restore reports the two items whose sync state changed (ra, rb)');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'pre1'),
  (SELECT COUNT(*)::int FROM public.items WHERE consignor_id = :'aly'),
  'restore took a pre-restore snapshot of every Alywillow item');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots
           WHERE batch_id = :'pre1' AND note = 'pre-restore of ' || :'batch'), (SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'pre1'),
  'pre-restore snapshot rows carry the note');
SELECT is((SELECT (item_row->>'quantity')::int FROM public.shopify_sync_snapshots WHERE batch_id = :'pre1' AND item_id = :'ra'),
  41, 'pre-restore snapshot holds the overwritten quantity');
SELECT is((SELECT item_row->>'sync_enabled' FROM public.shopify_sync_snapshots WHERE batch_id = :'pre1' AND item_id = :'ra'),
  'true', 'pre-restore snapshot holds the overwritten sync state');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ra'), 10, 'restore puts the snapshot quantity back');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'ra'), FALSE, 'restore puts sync_enabled back');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'ra'), NULL, 'restore puts the link back (unlinked)');
SELECT is((SELECT shopify_product_id FROM public.items WHERE id = :'ra'), NULL, 'restore puts the product id back');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'ra'), NULL, 'restore puts shopify_available back');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rb'), 8, 'restore puts rb quantity back');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rc'), 7, 'a never-synced item keeps the quantity it has now');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'rc' AND direction = 'restore'), 0, 'never-synced item has no restore log row');
SELECT is((SELECT old_quantity::text || '>' || new_quantity::text FROM public.sync_log WHERE item_id = :'ra' AND direction = 'restore'),
  '41>10', 'restore logs the quantity change of a synced item');
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), TRUE, 'restore pauses sync');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_alerts
           WHERE kind = 'sync_paused' AND detail->>'reason' = 'Snapshot restore of ' || :'batch'), 1,
  'restore inserts a sync_paused alert naming the restore');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'ra'), 'pending', 'restore without void keeps the pending row');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'ra'), 1, 'restore queued nothing new');
SELECT is((SELECT status || '/' || had_unknown_outcome::text FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000d2'),
  'pending/true', 'restore without void requeues a stale sending row to pending (not voided)');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000d3'), 'pending', 'outbox row of an item outside the batch is untouched');
SELECT is(COALESCE(current_setting('ravenpos.sync_origin', true), ''), '', 'sync_origin is not left set after restore');
-- Other vendor and post-snapshot items are untouched.
SELECT is((SELECT updated_at FROM public.items WHERE id = :'ro'), '2020-01-01 00:00:00+00'::timestamptz, 'other vendor updated_at unchanged');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ro'), 3, 'other vendor quantity unchanged');
SELECT is((SELECT updated_at FROM public.items WHERE id = :'rd'), '2020-01-01 00:00:00+00'::timestamptz, 'item outside the batch updated_at unchanged');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rd'), 6, 'item outside the batch quantity unchanged');

-- Restoring the same batch again is harmless: nothing changes; it still raises its own alert.
SELECT public.restore_shopify_sync_snapshot(:'batch'::uuid, FALSE) AS res1b \gset
SELECT is((:'res1b'::jsonb)->>'restored', '0', 'second restore of the same batch restores nothing');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_alerts
           WHERE kind = 'sync_paused' AND detail->>'batch_id' = :'batch'), 2,
  'restore while already paused still inserts its own alert');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_alerts
           WHERE kind = 'sync_paused' AND detail->>'batch_id' = :'batch' AND detail->>'pre_restore_batch_id' = :'pre1'), 1,
  'the alert names both batch ids');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rc'), 7, 'second restore leaves the never-synced item alone');

-- ---------------------------------------------------------------------------
-- Claim eligibility and stranded rows: resuming after a restore sends nothing for
-- unlinked items.
-- ---------------------------------------------------------------------------
SELECT public.set_shopify_sync_paused(FALSE, NULL);
SET LOCAL ROLE service_role;
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 0,
  'claim hands out nothing for rows of restored (disabled, unlinked) items');
RESET ROLE;
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'ra'), 'pending', 'the restored item row is still pending');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((public.shopify_sync_status())->>'stranded', '3', 'status counts the pending rows claim will never hand out (ra, rb, rd)');
RESET ROLE;

-- void_shopify_outbox clears a stranded row.
SELECT lives_ok(format($f$SELECT public.void_shopify_outbox(%L::uuid)$f$,
  (SELECT id FROM public.shopify_outbox WHERE item_id = :'ra' AND status = 'pending')), 'void clears the stranded ra row');
SELECT throws_ok(format($f$SELECT public.void_shopify_outbox(%L::uuid)$f$,
  (SELECT id FROM public.shopify_outbox WHERE item_id = :'ra' AND status = 'voided')),
  'P0001', 'Only undelivered changes can be voided', 'void of an already voided row is rejected');
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, sent_at)
VALUES ('c5000000-0000-0000-0000-0000000000d4', :'rd', 'inv-RD', -1, 'sent', now());
SELECT throws_ok($$SELECT public.void_shopify_outbox('c5000000-0000-0000-0000-0000000000d4')$$,
  'P0001', 'Only undelivered changes can be voided', 'void of a sent row is rejected');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((public.shopify_sync_status())->>'stranded', '2', 'stranded drops to 2 after the void');
RESET ROLE;

-- Re-enabling with a stale pending row is refused until it is voided.
SELECT is(public.link_shopify_items(:'batch'::uuid, jsonb_build_array(
  jsonb_build_object('item_id', :'rb', 'shopify_product_id', 'p-B', 'shopify_variant_id', 'v-B', 'shopify_inventory_item_id', 'inv-RB2'))),
  1, 'rb relinked after the restore');
SELECT throws_ok(
  format($f$SELECT public.enable_shopify_item_sync(%L::uuid, 5, now())$f$, :'rb'),
  'P0001', 'Item has open Shopify sync changes', 'enable with a stale pending row is rejected');
SELECT lives_ok($$SELECT public.void_shopify_outbox('c5000000-0000-0000-0000-0000000000d2')$$, 'stale row voided');
SELECT is((public.enable_shopify_item_sync(:'rb'::uuid, 5, now()))->>'outcome', 'applied', 'enable succeeds after voiding the stale row');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rb'), 5, 'enable did not fold the voided delta');

-- ---------------------------------------------------------------------------
-- Restore with void, round trip through the pre-restore snapshot.
-- ---------------------------------------------------------------------------
SELECT public.restore_shopify_sync_snapshot(:'batch'::uuid, TRUE) AS res2 \gset
SELECT (:'res2'::jsonb)->>'pre_restore_batch_id' AS pre2 \gset
SELECT is((:'res2'::jsonb)->>'restored', '1', 'restore with void restores only rb (ra is unchanged)');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rb'), 8, 'rb is back at the snapshot quantity');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'rb'), FALSE, 'rb is disabled again');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id IN (:'ra', :'rb') AND status NOT IN ('voided', 'sent')), 0,
  'restore with void leaves no undelivered rows for the batch items');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000d3'), 'pending', 'void restore leaves the outside-batch row pending');

SELECT public.restore_shopify_sync_snapshot(:'pre2'::uuid, FALSE) AS res3 \gset
SELECT is((:'res3'::jsonb)->>'restored', '1', 'restoring the pre-restore batch restores rb');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rb'), 5, 'round trip: rb quantity is back');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'rb'), TRUE, 'round trip: rb is synced again');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'rb'), 'inv-RB2', 'round trip: rb link is back');
SELECT is((SELECT COUNT(*)::int FROM public.sync_log WHERE item_id = :'rb' AND direction = 'restore'), 3, 'each restore of rb was logged');

-- Back to the snapshot state for the recovery sequence.
SELECT is(((public.restore_shopify_sync_snapshot(:'batch'::uuid, TRUE))->>'restored'), '1', 'rb restored again');

-- ---------------------------------------------------------------------------
-- Recovery sequence: enable, adjust, delivered, restore, reverse, claim, complete.
-- ---------------------------------------------------------------------------
SELECT is(public.link_shopify_items(:'batch'::uuid, jsonb_build_array(
  jsonb_build_object('item_id', :'rr', 'shopify_product_id', 'p-R', 'shopify_variant_id', 'v-R', 'shopify_inventory_item_id', 'inv-RR'))),
  1, 'rr linked');
SELECT is((public.enable_shopify_item_sync(:'rr'::uuid, 30, now()))->>'outcome', 'applied', 'rr enabled at 30');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is(public.adjust_synced_item_quantity(:'rr'::uuid, -1, 'scan'), 29, 'rr adjusted to 29');
RESET ROLE;
UPDATE public.shopify_outbox SET status = 'sent', sent_at = now() WHERE item_id = :'rr';
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'rr' AND status = 'sent' AND delta = -1), 1, 'rr delta marked delivered');

SELECT public.restore_shopify_sync_snapshot(:'batch'::uuid, TRUE) AS res5 \gset
SELECT is((:'res5'::jsonb)->>'restored', '1', 'restore restores rr');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rr'), 12, 'rr quantity restored');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'rr'), FALSE, 'rr disabled by the restore');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'rr'), NULL, 'rr unlinked by the restore');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = -1), 'sent', 'the delivered row stays sent');

SELECT is(public.queue_shopify_reversal(ARRAY[(SELECT id FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = -1)]), 1, 'reversal queued after the restore');
SELECT lives_ok(format($f$SELECT public.void_shopify_outbox(%L::uuid)$f$,
  (SELECT id FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = 1 AND status = 'pending')), 'reversal row voided');
SELECT is(public.queue_shopify_reversal(ARRAY[(SELECT id FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = -1)]), 1, 'a voided reversal can be queued again');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = 1), 2, 'two reversal rows exist (one voided)');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = 1 AND status = 'pending' AND reason = 'reversal'), 1, 'one pending reversal row');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((public.shopify_sync_status())->>'stranded', '1', 'a pending reversal is not stranded (only rd is)');
RESET ROLE;

SELECT public.set_shopify_sync_paused(FALSE, NULL);
SET LOCAL ROLE service_role;
SELECT COALESCE(array_agg(id)::text, '{}') AS claimed FROM public.claim_shopify_outbox(10) \gset
RESET ROLE;
SELECT is(cardinality(:'claimed'::uuid[]), 1, 'claim hands out exactly the reversal row');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = 1 AND status = 'sending' AND id = ANY (:'claimed'::uuid[])), 1,
  'the claimed row is the pending reversal of the unlinked item');
SELECT (public.complete_shopify_outbox(
  (SELECT id FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = 1 AND status = 'sending'), 12, now()))->>'outcome' AS comp \gset
SELECT is(:'comp'::text, 'unknown_item'::text,'completing a reversal row of an unlinked item reports unknown_item and does not error');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'rr' AND delta = 1 AND status = 'sent'), 1, 'reversal row is sent');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rr'), 12, 'completing the reversal left the quantity alone');

-- An ordinary pending row for a restored item is stranded, never claimed.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status)
VALUES ('c5000000-0000-0000-0000-0000000000d5', :'rr', 'inv-RR', -1, 'pending');
SET LOCAL ROLE service_role;
SELECT is((SELECT COUNT(*)::int FROM public.claim_shopify_outbox(10)), 0, 'an ordinary row of the restored item is not claimed');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((public.shopify_sync_status())->>'stranded', '2', 'the ordinary row counts as stranded');
RESET ROLE;
SELECT lives_ok($$SELECT public.void_shopify_outbox('c5000000-0000-0000-0000-0000000000d5')$$, 'stranded row voided');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is((public.shopify_sync_status())->>'stranded', '1', 'stranded drops back after the void');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Restore pre-checks unique conflicts.
-- ---------------------------------------------------------------------------
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, shopify_product_id, shopify_variant_id, shopify_inventory_item_id)
VALUES (:'q1', :'aly', 'SHOPTEST-Q1', 'Conflict one', 5, 1, 'p-Q', 'v-Q', 'inv-Q');
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS batch3 \gset
UPDATE public.items SET shopify_product_id = NULL, shopify_variant_id = NULL, shopify_inventory_item_id = NULL WHERE id = :'q1';
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, shopify_product_id, shopify_variant_id, shopify_inventory_item_id)
VALUES (:'q2', :'aly', 'SHOPTEST-Q2', 'Conflict two', 5, 1, 'p-Q2', 'v-Q2', 'inv-Q');
SELECT throws_ok(
  format($f$SELECT public.restore_shopify_sync_snapshot(%L::uuid, false)$f$, :'batch3'),
  'P0001', 'Restore conflicts with another item linked to the same Shopify variant',
  'restore is refused when another item holds an id it would assign');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'q1'), NULL, 'refused restore changed nothing');

-- ---------------------------------------------------------------------------
-- Restore: two items that swapped Shopify ids are restored without a unique violation.
-- ---------------------------------------------------------------------------
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, shopify_product_id, shopify_variant_id, shopify_inventory_item_id) VALUES
  (:'sa', :'aly', 'SHOPTEST-SA', 'Swap A', 5, 1, 'p-SA', 'v-SA', 'inv-SA'),
  (:'sb', :'aly', 'SHOPTEST-SB', 'Swap B', 5, 1, 'p-SB', 'v-SB', 'inv-SB');
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS batch4 \gset
UPDATE public.items SET shopify_product_id = NULL, shopify_variant_id = NULL, shopify_inventory_item_id = NULL
WHERE id IN (:'sa', :'sb');
UPDATE public.items SET shopify_product_id = 'p-SB', shopify_variant_id = 'v-SB', shopify_inventory_item_id = 'inv-SB' WHERE id = :'sa';
UPDATE public.items SET shopify_product_id = 'p-SA', shopify_variant_id = 'v-SA', shopify_inventory_item_id = 'inv-SA' WHERE id = :'sb';
SELECT public.restore_shopify_sync_snapshot(:'batch4'::uuid, FALSE) AS res4 \gset
SELECT is((:'res4'::jsonb)->>'restored', '2', 'restore of swapped ids restores both items');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'sa'), 'inv-SA', 'swap: sa has its own id back');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'sb'), 'inv-SB', 'swap: sb has its own id back');

-- ---------------------------------------------------------------------------
-- Relinked item: rows aimed at a previous link are not folded into the new link.
-- ---------------------------------------------------------------------------
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  (:'ru', :'aly', 'SHOPTEST-U1', 'Undo ru', 5, 10),
  (:'rn', :'aly', 'SHOPTEST-U2', 'Undo rn', 5, 10),
  (:'rs', :'aly', 'SHOPTEST-U3', 'Undo rs', 5, 10),
  (:'rh', :'aly', 'SHOPTEST-U4', 'Undo rh', 5, 10),
  (:'rf', :'aly', 'SHOPTEST-U5', 'Relink rf', 5, 3);
-- rt: synced, with a pending -1 row, and untouched by the restores below.
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
  shopify_product_id, shopify_variant_id, shopify_inventory_item_id, shopify_available)
VALUES (:'rt', :'aly', 'SHOPTEST-U6', 'Untouched synced rt', 5, 7, TRUE, 'p-UT', 'v-UT', 'inv-UT', 8);
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, created_at)
VALUES ('c5000000-0000-0000-0000-0000000000b5', :'rt', 'inv-UT', -1, 'pending', now() - interval '2 hours');
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS batchu \gset
-- Rows created below count as "after" the snapshot; rt's row (2 hours old) predates it.
UPDATE public.shopify_sync_snapshots SET created_at = now() - interval '1 hour' WHERE batch_id = :'batchu';
SELECT is(public.link_shopify_items(:'batchu'::uuid, jsonb_build_array(
  jsonb_build_object('item_id', :'ru', 'shopify_product_id', 'p-U1', 'shopify_variant_id', 'v-U1', 'shopify_inventory_item_id', 'inv-U1'),
  jsonb_build_object('item_id', :'rn', 'shopify_product_id', 'p-U2', 'shopify_variant_id', 'v-U2', 'shopify_inventory_item_id', 'inv-U2'),
  jsonb_build_object('item_id', :'rs', 'shopify_product_id', 'p-U3', 'shopify_variant_id', 'v-U3', 'shopify_inventory_item_id', 'inv-U3'),
  jsonb_build_object('item_id', :'rh', 'shopify_product_id', 'p-U4', 'shopify_variant_id', 'v-U4', 'shopify_inventory_item_id', 'inv-U4'),
  jsonb_build_object('item_id', :'rf', 'shopify_product_id', 'p-NEW', 'shopify_variant_id', 'v-NEW', 'shopify_inventory_item_id', 'inv-NEW'))),
  5, 'undo fixtures linked');

INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, reason) VALUES
  ('c5000000-0000-0000-0000-0000000000b1', :'rf', 'inv-OLD', 1, 'pending', 'reversal');
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, reason, attempts, claimed_at, first_attempt_at) VALUES
  ('c5000000-0000-0000-0000-0000000000b2', :'rf', 'inv-OLD', 1, 'sending', 'reversal', 1, now(), now());
SELECT is((public.enable_shopify_item_sync(:'rf'::uuid, 5, now()))->>'outcome', 'applied', 'enable on a relinked item is not deferred by a row for the old link');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rf'), 5, 'a reversal row for the previous link is not folded into the new link quantity');
SELECT is(public.shopify_undelivered_delta(:'rf'::uuid), 0, 'undelivered delta counts only rows of the current link');
SELECT is((public.apply_shopify_inventory_level('inv-NEW', 6, now(), 'webhook'))->>'outcome', 'applied', 'a webhook is not deferred by a sending row of the old link');
SELECT is((SELECT quantity FROM public.items WHERE id = :'rf'), 6, 'webhook quantity ignores the old-link row');
DELETE FROM public.shopify_outbox WHERE id IN ('c5000000-0000-0000-0000-0000000000b1', 'c5000000-0000-0000-0000-0000000000b2');

-- ---------------------------------------------------------------------------
-- A voiding restore can be undone: the voided rows come back.
-- ---------------------------------------------------------------------------
SELECT is((public.enable_shopify_item_sync(:'ru'::uuid, 42, now()))->>'outcome', 'applied', 'ru enabled at 42');
SELECT is((public.enable_shopify_item_sync(:'rn'::uuid, 20, now()))->>'outcome', 'applied', 'rn enabled');
SELECT is((public.enable_shopify_item_sync(:'rs'::uuid, 20, now()))->>'outcome', 'applied', 'rs enabled');
SELECT is((public.enable_shopify_item_sync(:'rh'::uuid, 20, now()))->>'outcome', 'applied', 'rh enabled');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is(public.adjust_synced_item_quantity(:'ru'::uuid, -1, 'scan'), 41, 'ru adjusted to 41');
SELECT is(public.adjust_synced_item_quantity(:'rh'::uuid, -1, 'scan'), 19, 'rh adjusted to 19');
RESET ROLE;
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, had_unknown_outcome) VALUES
  ('c5000000-0000-0000-0000-0000000000b3', :'rn', 'inv-U2', -1, 'needs_review', TRUE);
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, claimed_at, first_attempt_at, had_unknown_outcome) VALUES
  ('c5000000-0000-0000-0000-0000000000b4', :'rs', 'inv-U3', -1, 'sending', 1, now() - interval '3 minutes', now() - interval '3 minutes', FALSE);

-- A row voided by hand records where it came from.
SELECT lives_ok(format($f$SELECT public.void_shopify_outbox(%L::uuid)$f$,
  (SELECT id FROM public.shopify_outbox WHERE item_id = :'rh' AND status = 'pending')), 'rh row voided by hand');
SELECT is((SELECT voided_from_status FROM public.shopify_outbox WHERE item_id = :'rh'), 'pending', 'void_shopify_outbox records voided_from_status');
SELECT is((SELECT voided_at IS NOT NULL FROM public.shopify_outbox WHERE item_id = :'rh'), TRUE, 'void_shopify_outbox records voided_at');
SELECT is((SELECT voided_by_restore_batch FROM public.shopify_outbox WHERE item_id = :'rh'), NULL, 'a hand-voided row has no restore batch');

SELECT is(public.shopify_undelivered_delta(:'ru'::uuid), -1, 'ru has -1 undelivered before the restore');
SELECT public.restore_shopify_sync_snapshot(:'batchu'::uuid, TRUE) AS res6 \gset
SELECT (:'res6'::jsonb)->>'pre_restore_batch_id' AS pre6 \gset
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE voided_by_restore_batch = :'pre6'),
  ((:'res6'::jsonb)->>'voided')::int, 'restore reports the rows it voided');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'ru'), 'voided', 'restore voided the ru row');
SELECT is((SELECT voided_from_status FROM public.shopify_outbox WHERE item_id = :'ru'), 'pending', 'ru row remembers it was pending');
SELECT is((SELECT voided_by_restore_batch::text FROM public.shopify_outbox WHERE item_id = :'ru'), :'pre6', 'ru row remembers the pre-restore batch');
SELECT is((SELECT voided_from_status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000b3'), 'needs_review', 'needs_review row remembers its status');
-- B: a stale sending row is requeued by housekeeping first, then voided; unknown outcome kept.
SELECT is((SELECT status || '/' || voided_from_status || '/' || had_unknown_outcome::text FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000b4'),
  'voided/pending/true', 'a stale sending row is voided as pending with its unknown outcome preserved');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ru'), 10, 'ru quantity restored');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'ru'), FALSE, 'ru disabled by the restore');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'rh'), 'voided', 'hand-voided row stays voided');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000b5'), 'pending',
  'a restore does not void the row of a synced item it leaves alone');
SELECT is(public.shopify_undelivered_delta(:'rt'::uuid), -1, 'untouched synced item keeps its undelivered delta');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'rt'), TRUE, 'untouched synced item stays synced');
-- Simulate rows stamped by the restore on items it did not touch (rt: configured consignor;
-- ro: another vendor). A stamped row pulls its item into the undo's restore set.
UPDATE public.shopify_outbox
SET status = 'voided', voided_from_status = 'pending', voided_at = now(), voided_by_restore_batch = :'pre6'
WHERE id = 'c5000000-0000-0000-0000-0000000000b5';
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, voided_from_status, voided_at, voided_by_restore_batch)
VALUES ('c5000000-0000-0000-0000-0000000000b6', :'ro', 'inv-RO', -1, 'voided', 'pending', now(), :'pre6');

-- Undo: restoring the pre-restore batch brings back state AND rows.
SELECT public.restore_shopify_sync_snapshot(:'pre6'::uuid, FALSE) AS res7 \gset
SELECT is((:'res7'::jsonb)->>'unvoided', '4', 'undo un-voids the rows the restore voided (ru, rn, rs, and the stamped rt row)');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000b5'), 'pending',
  'undo un-voids a stamped row of a configured-consignor item the restore did not roll back');
SELECT is((SELECT quantity::text || '/' || sync_enabled::text FROM public.items WHERE id = :'rt'), '7/true',
  'rt (in the undo set only through its stamped row) keeps its state');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000b6'), 'voided',
  'undo does not un-void a row of another consignor item');
SELECT is((:'res7'::jsonb)->>'voided', '0', 'undo without void voids nothing');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ru'), 41, 'undo: ru quantity is back at 41');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'ru'), TRUE, 'undo: ru is synced again');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'ru'), 'pending', 'undo: the -1 row is pending again');
SELECT is(public.shopify_undelivered_delta(:'ru'::uuid), -1, 'undo: undelivered delta is -1 again');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ru'),
  (SELECT shopify_available FROM public.items WHERE id = :'ru') + public.shopify_undelivered_delta(:'ru'::uuid),
  'undo: invariant quantity = available + undelivered holds (41 = 42 + -1)');
SELECT is((SELECT voided_from_status FROM public.shopify_outbox WHERE item_id = :'ru'), NULL, 'undo clears voided_from_status');
SELECT is((SELECT voided_at FROM public.shopify_outbox WHERE item_id = :'ru'), NULL, 'undo clears voided_at');
SELECT is((SELECT voided_by_restore_batch FROM public.shopify_outbox WHERE item_id = :'ru'), NULL, 'undo clears voided_by_restore_batch');
SELECT is((SELECT next_attempt_at <= now() FROM public.shopify_outbox WHERE item_id = :'ru'), TRUE, 'un-voided row is due');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000b3'), 'needs_review', 'undo: needs_review row is back as needs_review');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000b4'), 'pending', 'undo: the stale sending row comes back as pending');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'rh'), 'voided', 'undo does not un-void a row that was voided by hand');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000d3'), 'pending',
  'rd row (item outside the batch) was never voided by the restore');
-- Keep later claim assertions simple: clear the rows that are claimable again.
SELECT lives_ok(format($f$SELECT public.void_shopify_outbox(%L::uuid)$f$, (SELECT id FROM public.shopify_outbox WHERE item_id = :'ru' AND status = 'pending')), 'ru row voided by hand');
SELECT lives_ok($$SELECT public.void_shopify_outbox('c5000000-0000-0000-0000-0000000000b4')$$, 'rs row voided by hand');
SELECT lives_ok($$SELECT public.void_shopify_outbox('c5000000-0000-0000-0000-0000000000b5')$$, 'rt row voided by hand');

-- ---------------------------------------------------------------------------
-- Undo restores exactly what the restore touched (restore_touched), and the void
-- step leaves rows that predate the snapshot alone.
--  zz: synced (10 / available 10), sold after the snapshot.
--  xx: synced (9 / available 10) with a -1 row created before the snapshot; unchanged after.
--  yy: unlinked at the snapshot; linked, enabled and sold after it.
--  vv: synced (9 / available 10) with a -1 row before the snapshot, sold again after it.
--  ww: never synced, untouched.
-- ---------------------------------------------------------------------------
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
  shopify_product_id, shopify_variant_id, shopify_inventory_item_id, shopify_available) VALUES
  (:'zz', :'aly', 'SHOPTEST-T1', 'Touched zz', 5, 10, TRUE, 'p-ZZ', 'v-ZZ', 'inv-ZZ', 10),
  (:'xx', :'aly', 'SHOPTEST-T2', 'Touched xx', 5, 9, TRUE, 'p-XX', 'v-XX', 'inv-XX', 10),
  (:'vv', :'aly', 'SHOPTEST-T4', 'Touched vv', 5, 9, TRUE, 'p-VV', 'v-VV', 'inv-VV', 10);
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  (:'yy', :'aly', 'SHOPTEST-T3', 'Touched yy', 5, 6),
  (:'ww', :'aly', 'SHOPTEST-T5', 'Untouched ww', 5, 4);
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, created_at) VALUES
  ('c5000000-0000-0000-0000-0000000000c1', :'xx', 'inv-XX', -1, 'pending', now() - interval '2 hours'),
  ('c5000000-0000-0000-0000-0000000000c2', :'vv', 'inv-VV', -1, 'pending', now() - interval '2 hours');
SELECT public.snapshot_shopify_sync('[]'::jsonb) AS batcht \gset
UPDATE public.shopify_sync_snapshots SET created_at = now() - interval '1 hour' WHERE batch_id = :'batcht';

SELECT is(public.link_shopify_items(:'batcht'::uuid, jsonb_build_array(
  jsonb_build_object('item_id', :'yy', 'shopify_product_id', 'p-YY', 'shopify_variant_id', 'v-YY', 'shopify_inventory_item_id', 'inv-YY'))),
  1, 'yy linked after the snapshot');
SELECT is((public.enable_shopify_item_sync(:'yy'::uuid, 6, now()))->>'outcome', 'applied', 'yy enabled at 6');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT is(public.adjust_synced_item_quantity(:'zz'::uuid, -1, 'scan'), 9, 'zz sold: 9');
SELECT is(public.adjust_synced_item_quantity(:'yy'::uuid, -1, 'scan'), 5, 'yy sold: 5');
SELECT is(public.adjust_synced_item_quantity(:'vv'::uuid, -1, 'scan'), 8, 'vv sold again: 8');
RESET ROLE;
SELECT id AS zrow FROM public.shopify_outbox WHERE item_id = :'zz' \gset
SELECT id AS yrow FROM public.shopify_outbox WHERE item_id = :'yy' \gset
SELECT id AS vrow FROM public.shopify_outbox WHERE item_id = :'vv' AND id <> 'c5000000-0000-0000-0000-0000000000c2' \gset

SELECT public.restore_shopify_sync_snapshot(:'batcht'::uuid, TRUE) AS rest \gset
SELECT (:'rest'::jsonb)->>'pre_restore_batch_id' AS pret \gset
SELECT is((:'rest'::jsonb)->>'restored', '3', 'restore rolls back zz, yy and vv');
SELECT is((:'rest'::jsonb)->>'voided', '3', 'restore voids only the rows created after the snapshot (zz, yy, vv)');
-- Intermediate state.
SELECT is((SELECT quantity::text || '/' || sync_enabled::text FROM public.items WHERE id = :'zz'), '10/true', 'zz back at the snapshot (10, synced)');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'zrow'), 'voided', 'zz sale row voided');
SELECT is((SELECT quantity::text || '/' || sync_enabled::text || '/' || shopify_inventory_item_id FROM public.items WHERE id = :'xx'),
  '9/true/inv-XX', 'xx unchanged by the restore');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000c1'), 'pending',
  'xx row that predates the snapshot stays pending');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'yy'), FALSE, 'yy disabled by the restore');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'yy'), NULL, 'yy unlinked by the restore');
SELECT is((SELECT quantity FROM public.items WHERE id = :'yy'), 6, 'yy back at the snapshot quantity');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'yrow'), 'voided', 'yy row voided');
SELECT is((SELECT quantity FROM public.items WHERE id = :'vv'), 9, 'vv back at the snapshot quantity');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000c2'), 'pending',
  'vv row that predates the snapshot stays pending (target item)');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'vrow'), 'voided', 'vv row created after the snapshot is voided');
SELECT is((SELECT quantity FROM public.items WHERE id = :'vv'),
  (SELECT shopify_available FROM public.items WHERE id = :'vv') + public.shopify_undelivered_delta(:'vv'::uuid),
  'restored vv satisfies the invariant (9 = 10 + -1)');
SELECT is((SELECT quantity FROM public.items WHERE id = :'xx'),
  (SELECT shopify_available FROM public.items WHERE id = :'xx') + public.shopify_undelivered_delta(:'xx'::uuid),
  'untouched xx satisfies the invariant (9 = 10 + -1)');

-- restore_touched on the pre-restore batch.
SELECT is((SELECT restore_touched FROM public.shopify_sync_snapshots WHERE batch_id = :'pret' AND item_id = :'zz'), TRUE, 'restore_touched set for zz');
SELECT is((SELECT restore_touched FROM public.shopify_sync_snapshots WHERE batch_id = :'pret' AND item_id = :'yy'), TRUE, 'restore_touched set for yy');
SELECT is((SELECT restore_touched FROM public.shopify_sync_snapshots WHERE batch_id = :'pret' AND item_id = :'vv'), TRUE, 'restore_touched set for vv');
SELECT is((SELECT restore_touched FROM public.shopify_sync_snapshots WHERE batch_id = :'pret' AND item_id = :'xx'), FALSE, 'restore_touched not set for xx');
SELECT is((SELECT restore_touched FROM public.shopify_sync_snapshots WHERE batch_id = :'pret' AND item_id = :'ww'), FALSE, 'restore_touched not set for untouched ww');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'pret' AND restore_touched), 3,
  'restore_touched set on exactly the three touched items');

-- Undo.
SELECT public.restore_shopify_sync_snapshot(:'pret'::uuid, FALSE) AS resu \gset
SELECT is((:'resu'::jsonb)->>'restored', '3', 'undo rolls back zz, yy and vv');
SELECT is((:'resu'::jsonb)->>'unvoided', '3', 'undo un-voids the three rows');
-- zz (the reproduction).
SELECT is((SELECT quantity FROM public.items WHERE id = :'zz'), 9, 'undo: zz quantity 9');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'zz'), TRUE, 'undo: zz synced');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'zrow'), 'pending', 'undo: zz -1 row pending');
SELECT is(public.shopify_undelivered_delta(:'zz'::uuid), -1, 'undo: zz undelivered -1');
SELECT is((SELECT quantity FROM public.items WHERE id = :'zz'),
  (SELECT shopify_available FROM public.items WHERE id = :'zz') + public.shopify_undelivered_delta(:'zz'::uuid),
  'undo: zz invariant holds (9 = 10 + -1)');
-- xx: exactly as it started.
SELECT is((SELECT quantity::text || '/' || sync_enabled::text || '/' || shopify_product_id || '/' || shopify_variant_id || '/' || shopify_inventory_item_id
           FROM public.items WHERE id = :'xx'), '9/true/p-XX/v-XX/inv-XX', 'undo: xx as it started');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000c1'), 'pending', 'undo: xx row pending');
SELECT is(public.shopify_undelivered_delta(:'xx'::uuid), -1, 'undo: xx undelivered -1');
-- yy: exactly as before the restore.
SELECT is((SELECT quantity::text || '/' || sync_enabled::text || '/' || shopify_product_id || '/' || shopify_variant_id || '/' || shopify_inventory_item_id
           FROM public.items WHERE id = :'yy'), '5/true/p-YY/v-YY/inv-YY', 'undo: yy as before the restore');
SELECT is((SELECT shopify_available FROM public.items WHERE id = :'yy'), 6, 'undo: yy shopify_available back');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'yrow'), 'pending', 'undo: yy row pending');
SELECT is(public.shopify_undelivered_delta(:'yy'::uuid), -1, 'undo: yy undelivered -1');
SELECT is((SELECT quantity FROM public.items WHERE id = :'yy'),
  (SELECT shopify_available FROM public.items WHERE id = :'yy') + public.shopify_undelivered_delta(:'yy'::uuid),
  'undo: yy invariant holds (5 = 6 + -1)');
-- vv.
SELECT is((SELECT quantity FROM public.items WHERE id = :'vv'), 8, 'undo: vv quantity 8');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'vv' AND status = 'pending'), 2, 'undo: both vv rows pending');
SELECT is((SELECT quantity FROM public.items WHERE id = :'vv'),
  (SELECT shopify_available FROM public.items WHERE id = :'vv') + public.shopify_undelivered_delta(:'vv'::uuid),
  'undo: vv invariant holds (8 = 10 + -2)');
SELECT is((SELECT quantity FROM public.items WHERE id = :'ww'), 4, 'ww untouched throughout');
-- Keep later claim assertions exact.
UPDATE public.shopify_outbox SET status = 'voided'
WHERE item_id IN (:'zz', :'xx', :'yy', :'vv') AND status = 'pending';

-- ---------------------------------------------------------------------------
-- Positive control: relink, enable, adjust, resume -> the row is claimed.
-- ---------------------------------------------------------------------------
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
-- rz becomes a synced item so its rows are eligible (it is in the batch, no restore follows).
UPDATE public.items SET sync_enabled = TRUE, shopify_product_id = 'p-Z', shopify_variant_id = 'v-Z',
  shopify_inventory_item_id = 'inv-RZ' WHERE id = :'rz';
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
-- A failed row of an item that is not synced would be stranded: retry refuses.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, attempts, had_unknown_outcome)
VALUES ('c5000000-0000-0000-0000-0000000000f3', :'rd', 'inv-RD', -1, 'failed', 5, FALSE);
SELECT throws_ok($$SELECT public.retry_shopify_outbox('c5000000-0000-0000-0000-0000000000f3')$$,
  'P0001', 'Item is not synced with Shopify', 'retry of a row that would be stranded is rejected');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = 'c5000000-0000-0000-0000-0000000000f3'), 'failed', 'the stranded row stays failed');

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
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE reason = 'resend' AND reverses_outbox_id IS NULL
           AND item_id = :'rz' AND delta = -3), 1, 'ordinary resend has reason resend and no reversal link');
-- Resending a reversal row keeps it a reversal of the same original.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, had_unknown_outcome, reason, reverses_outbox_id)
VALUES ('c5000000-0000-0000-0000-0000000000a3', :'rz', 'inv-RZ', 1, 'needs_review', TRUE, 'reversal', 'c5000000-0000-0000-0000-0000000000e2');
SELECT lives_ok($$SELECT public.resolve_shopify_outbox('c5000000-0000-0000-0000-0000000000a3', 'resend')$$, 'resend of a reversal row works');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE id <> 'c5000000-0000-0000-0000-0000000000a3' AND status = 'pending'
           AND reason = 'reversal' AND reverses_outbox_id = 'c5000000-0000-0000-0000-0000000000e2' AND delta = 1 AND item_id = :'rz'
           AND created_at = now()), 1, 'resent reversal stays a reversal of the same original');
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
SELECT public.set_shopify_sync_paused(TRUE, 'again');
SELECT is((SELECT paused_reason FROM public.shopify_config WHERE is_active), 'again', 'pausing while paused updates the reason');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_alerts WHERE kind = 'sync_paused' AND detail->>'reason' = 'again'), 0, 'pausing while paused inserts no second alert');
SELECT COUNT(*)::int AS alerts_before FROM public.shopify_sync_alerts WHERE kind = 'sync_paused' \gset
SELECT public.set_shopify_sync_paused(FALSE, NULL);
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), FALSE, 'resume clears sync_paused');
SELECT is((SELECT paused_at FROM public.shopify_config WHERE is_active), NULL, 'resume clears paused_at');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_alerts WHERE kind = 'sync_paused'), :alerts_before, 'resume inserts no alert');

-- ---------------------------------------------------------------------------
-- No active configuration.
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_config;
SELECT throws_ok($$SELECT public.set_shopify_sync_paused(TRUE, 'x')$$, 'P0001', 'No active Shopify configuration', 'pause without config is rejected');
SELECT throws_ok($$SELECT public.snapshot_shopify_sync('[]'::jsonb)$$, 'P0001', 'No active Shopify configuration', 'snapshot without config is rejected');

SELECT * FROM finish();
ROLLBACK;
