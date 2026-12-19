-- Shopify sync quantity paths: stale-write guard, outbox trigger, adjust RPC.
-- Everything is synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set other 'c1000000-0000-0000-0000-000000000012'
\set other2 'c1000000-0000-0000-0000-000000000013'
\set synced 'c2000000-0000-0000-0000-000000000011'
\set unsynced 'c2000000-0000-0000-0000-000000000012'
\set other_item 'c2000000-0000-0000-0000-000000000013'
\set synced_b 'c2000000-0000-0000-0000-000000000014'

INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active) VALUES
  (:'other', 'SHOPTEST-QOTHER', 'Shopify Qty Other Vendor', 0.60, TRUE),
  (:'other2', 'SHOPTEST-QOTHER2', 'Shopify Qty Second Vendor', 0.60, TRUE);

DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
VALUES ('shoptest', 'loc-1', :'aly', TRUE);

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id) VALUES
  (:'synced', :'aly', 'SHOPTEST-Q1', 'Qty synced', 10, 10, TRUE, 'inv-A'),
  (:'synced_b', :'aly', 'SHOPTEST-Q4', 'Qty synced B', 10, 5, TRUE, 'inv-B');
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  (:'unsynced', :'aly', 'SHOPTEST-Q2', 'Qty unsynced', 10, 10),
  (:'other_item', :'other', 'SHOPTEST-Q3', 'Qty other', 10, 10);

INSERT INTO auth.users (id) VALUES
  ('c3000000-0000-0000-0000-000000000011'),
  ('c3000000-0000-0000-0000-000000000012'),
  ('c3000000-0000-0000-0000-000000000013');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  ('c3000000-0000-0000-0000-000000000011', 'admin-shopify-qty@example.test', 'admin', NULL, NULL),
  ('c3000000-0000-0000-0000-000000000012', 'vendor-shopify-qty@example.test', 'vendor', :'other2', NULL),
  ('c3000000-0000-0000-0000-000000000013', 'avendor-shopify-qty@example.test', 'vendor', :'aly', NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- Functions exist.
SELECT has_function('public', 'kick_shopify_sync_worker', ARRAY[]::text[], 'kick function exists');
SELECT has_function('public', 'adjust_synced_item_quantity', ARRAY['uuid','integer','text','uuid'], 'adjust RPC exists');

-- kick never raises with settings unset (set explicitly so shared db state cannot matter).
SELECT set_config('app.settings.supabase_url', '', TRUE);
SELECT set_config('app.settings.shopify_sync_cron_secret', '', TRUE);
SELECT is(has_function_privilege('anon', 'public.kick_shopify_sync_worker()', 'EXECUTE'), FALSE, 'anon cannot execute kick');
SELECT is(has_function_privilege('authenticated', 'public.kick_shopify_sync_worker()', 'EXECUTE'), FALSE, 'authenticated cannot execute kick');
SELECT is(has_function_privilege('anon', 'public.items_shopify_quantity_guard()', 'EXECUTE'), FALSE, 'anon cannot execute guard fn');
SELECT is(has_function_privilege('authenticated', 'public.items_shopify_quantity_guard()', 'EXECUTE'), FALSE, 'authenticated cannot execute guard fn');
SELECT is(has_function_privilege('anon', 'public.items_shopify_outbox()', 'EXECUTE'), FALSE, 'anon cannot execute outbox fn');
SELECT is(has_function_privilege('authenticated', 'public.items_shopify_outbox()', 'EXECUTE'), FALSE, 'authenticated cannot execute outbox fn');
SELECT lives_ok($$SELECT public.kick_shopify_sync_worker()$$, 'kick is a silent no-op without settings');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000011', TRUE);

-- Non-synced items: strict no-op.
SELECT lives_ok(format($$UPDATE public.items SET quantity = 3 WHERE id = %L$$, :'other_item'),
  'other vendor quantity write succeeds');
SELECT lives_ok(format($$UPDATE public.items SET quantity = 3 WHERE id = %L$$, :'unsynced'),
  'unsynced Alywillow quantity write succeeds');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'no outbox rows for unsynced items');
SELECT is((SELECT quantity FROM public.items WHERE id = :'other_item'::uuid), 3, 'other vendor quantity really changed');
SELECT is((SELECT quantity FROM public.items WHERE id = :'unsynced'::uuid), 3, 'unsynced quantity really changed');

SET LOCAL ROLE authenticated;
-- Synced item: absolute writes blocked.
SELECT throws_ok(format($$UPDATE public.items SET quantity = 12 WHERE id = %L$$, :'synced'),
  'P0001', 'This item is synced with Shopify. Use an adjustment instead of setting the quantity.',
  'authenticated absolute quantity write on synced item is blocked');
SELECT lives_ok(format($$UPDATE public.items SET name = 'x', quantity = 10 WHERE id = %L$$, :'synced'),
  'unchanged quantity passes the guard');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'no outbox row for unchanged quantity');
SELECT is((SELECT name FROM public.items WHERE id = :'synced'::uuid), 'x', 'name really changed');
SELECT is((SELECT quantity FROM public.items WHERE id = :'synced'::uuid), 10, 'quantity untouched');

-- anon holds UPDATE on items here, so the guard itself is what stops it.
SET LOCAL ROLE anon;
SELECT throws_ok(format($$UPDATE public.items SET quantity = 12 WHERE id = %L$$, :'synced'),
  'P0001', 'This item is synced with Shopify. Use an adjustment instead of setting the quantity.',
  'anon absolute quantity write on synced item is blocked by the guard');
RESET ROLE;

-- Adjust RPC as admin.
SET LOCAL ROLE authenticated;
SELECT is((public.adjust_synced_item_quantity(:'synced'::uuid, -2, 'scan_inventory', gen_random_uuid())->>'quantity')::int, 8, 'admin adjust returns new quantity');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 1, 'adjust created exactly one outbox row');
SELECT is((SELECT delta FROM public.shopify_outbox), -2, 'outbox delta is -2');
SELECT is((SELECT shopify_inventory_item_id FROM public.shopify_outbox), 'inv-A', 'outbox carries inventory item id');
SELECT is((SELECT status FROM public.shopify_outbox), 'pending', 'outbox row is pending');
SELECT is((SELECT item_id FROM public.shopify_outbox), :'synced'::uuid, 'outbox row points at the item');
SELECT is((SELECT reason FROM public.shopify_outbox), 'scan_inventory', 'outbox row records the adjustment reason');
SELECT is(current_setting('ravenpos.quantity_reason', true), '', 'reason setting cleared after the RPC');

-- Vendor of another consignor and error cases.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000012', TRUE);
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, -1, 'manual_edit', gen_random_uuid())$$, :'synced'),
  'P0001', 'Not allowed', 'other vendor cannot adjust');
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000013', TRUE);
SELECT is((public.adjust_synced_item_quantity(:'synced'::uuid, 1, 'manual_edit', gen_random_uuid())->>'quantity')::int, 9, 'owning vendor can adjust');
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000011', TRUE);
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 0, 'manual_edit', gen_random_uuid())$$, :'synced'),
  'P0001', 'Adjustment cannot be zero', 'zero adjustment rejected');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, -1, 'manual_edit', gen_random_uuid())$$, :'unsynced'),
  'P0001', 'Item is not synced with Shopify', 'unsynced item rejected');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 2, 'rejected adjustments queued nothing');

-- anon cannot execute the RPC.
SELECT is(has_function_privilege('anon', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), FALSE,
  'anon cannot execute the adjust RPC');
SELECT is(has_function_privilege('authenticated', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), TRUE,
  'authenticated can execute the adjust RPC');

-- Shopify-origin writes do not queue; service role is not blocked by the guard.
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE service_role;
SELECT set_config('ravenpos.sync_origin', 'shopify', TRUE);
SELECT lives_ok(format($$UPDATE public.items SET quantity = 20 WHERE id = %L$$, :'synced'),
  'service role can write absolute quantity');
SELECT set_config('ravenpos.sync_origin', '', TRUE);
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'shopify-origin write queued nothing');

SET LOCAL ROLE service_role;
SELECT lives_ok(format($$UPDATE public.items SET quantity = 21 WHERE id = %L$$, :'synced'),
  'service role write without origin allowed');
RESET ROLE;
SELECT is((SELECT delta FROM public.shopify_outbox), 1, 'service role write without origin queues a delta');
DELETE FROM public.shopify_outbox;

-- POS sale RPC queues a -1.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000011', TRUE);
SELECT lives_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":10,"tax_amount":0,"total":10,"payment_method":"cash","cash_tendered":10}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-Q1',
      'name', 'Qty synced', 'price', 10, 'quantity', 1, 'commission_split', 0.6)))$$, :'synced', :'aly'),
  'POS sale of a synced item succeeds');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 1, 'sale queued one outbox row');
SELECT is((SELECT delta FROM public.shopify_outbox), -1, 'sale delta is -1');
SELECT is((SELECT reason FROM public.shopify_outbox), 'sale', 'sale-created row carries reason sale');

-- NULL quantity on a synced item: no raise, delta counts NULL as 0.
DELETE FROM public.shopify_outbox;
UPDATE public.items SET quantity = 4 WHERE id = :'synced';
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE service_role;
SELECT lives_ok(format($$UPDATE public.items SET quantity = NULL WHERE id = %L$$, :'synced'),
  'setting quantity NULL on a synced item does not raise');
RESET ROLE;
SELECT is((SELECT delta FROM public.shopify_outbox), -4, 'NULL quantity queues delta -4');
DELETE FROM public.shopify_outbox;

-- sync_enabled NULL is treated as not synced by the RPC.
ALTER TABLE public.items DISABLE TRIGGER USER;
UPDATE public.items SET sync_enabled = NULL WHERE id = :'unsynced';
ALTER TABLE public.items ENABLE TRIGGER USER;
SET LOCAL ROLE authenticated;
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, -1, 'manual_edit', gen_random_uuid())$$, :'unsynced'),
  'P0001', 'Item is not synced with Shopify', 'NULL sync_enabled is rejected by the RPC');
RESET ROLE;

-- Deleting a synced item with a waiting change is refused (20261210132000); once nothing is waiting the delete
-- goes through and the queue row survives, detached.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta) VALUES (:'synced_b', 'inv-B', -1);
SET LOCAL ROLE service_role;
SELECT throws_ok(format($$DELETE FROM public.items WHERE id = %L$$, :'synced_b'), 'P0001',
  'This item has changes that have not reached Shopify yet. Resolve them on the Shopify setup page before deleting.',
  'service role cannot delete a synced item while a change is waiting');
RESET ROLE;
UPDATE public.shopify_outbox SET status = 'sent' WHERE shopify_inventory_item_id = 'inv-B';
SET LOCAL ROLE service_role;
SELECT lives_ok(format($$DELETE FROM public.items WHERE id = %L$$, :'synced_b'), 'service role can delete a synced item');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE shopify_inventory_item_id = 'inv-B' AND item_id IS NULL), 1,
  'the outbox row survives with item_id NULL');

-- ---------------------------------------------------------------------------
-- Task 10b: a legacy-flagged item of another vendor behaves like an unsynced item.
-- ---------------------------------------------------------------------------
\set legacy_item 'c2000000-0000-0000-0000-000000000015'
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
                          shopify_product_id, shopify_variant_id, shopify_inventory_item_id)
VALUES (:'legacy_item', :'other', 'SHOPTEST-Q5', 'Qty legacy', 10, 10, TRUE, 'lprod', 'lvar', 'inv-legacy');
ALTER TABLE public.items ENABLE TRIGGER USER;
DELETE FROM public.shopify_outbox;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000011', TRUE);
SELECT lives_ok(format($$UPDATE public.items SET quantity = 7 WHERE id = %L$$, :'legacy_item'),
  'client quantity write on a legacy-flagged item of another vendor succeeds');
SELECT lives_ok(format($$UPDATE public.items SET name = 'Qty legacy renamed', price = 12 WHERE id = %L$$, :'legacy_item'),
  'client name and price write on a legacy-flagged item succeeds');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, -1, 'manual_edit', gen_random_uuid())$$, :'legacy_item'),
  'P0001', 'Item is not synced with Shopify', 'adjust_synced_item_quantity refuses a legacy-flagged item');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'legacy_item'::uuid), 7, 'legacy-flagged quantity really changed');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'client edits of a legacy-flagged item queued nothing');
SET LOCAL ROLE service_role;
SELECT lives_ok(format($$UPDATE public.items SET quantity = 6 WHERE id = %L$$, :'legacy_item'),
  'service role quantity write on a legacy-flagged item succeeds');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'service role write on a legacy-flagged item queued nothing');

-- ---------------------------------------------------------------------------
-- Task 15b: the adjustment reason must be one of the four the app sends.
-- ---------------------------------------------------------------------------
\set reason_item 'c2000000-0000-0000-0000-000000000016'
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id)
VALUES (:'reason_item', :'aly', 'SHOPTEST-Q6', 'Qty reason item', 10, 10, TRUE, 'inv-R1');
DELETE FROM public.shopify_outbox;
CREATE TEMP TABLE shoptest_reason_before AS
SELECT (SELECT quantity FROM public.items WHERE id = :'reason_item'::uuid) AS qty,
       (SELECT COUNT(*)::int FROM public.shopify_outbox) AS outbox_rows;
GRANT SELECT ON shoptest_reason_before TO authenticated;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000011', TRUE);
SELECT is((public.adjust_synced_item_quantity(:'reason_item'::uuid, 1, 'manual_edit', gen_random_uuid())->>'quantity')::int,
  (SELECT qty FROM shoptest_reason_before) + 1, 'reason manual_edit is accepted');
SELECT is((public.adjust_synced_item_quantity(:'reason_item'::uuid, 1, 'bulk_edit', gen_random_uuid())->>'quantity')::int,
  (SELECT qty FROM shoptest_reason_before) + 2, 'reason bulk_edit is accepted');
SELECT is((public.adjust_synced_item_quantity(:'reason_item'::uuid, 1, 'scan_inventory', gen_random_uuid())->>'quantity')::int,
  (SELECT qty FROM shoptest_reason_before) + 3, 'reason scan_inventory is accepted');
SELECT is((public.adjust_synced_item_quantity(:'reason_item'::uuid, 1, 'refund_restock', gen_random_uuid())->>'quantity')::int,
  (SELECT qty FROM shoptest_reason_before) + 4, 'reason refund_restock is accepted');
RESET ROLE;
SELECT is((SELECT array_agg(reason ORDER BY created_at, reason) FROM (
    SELECT reason, created_at FROM public.shopify_outbox WHERE item_id = :'reason_item'::uuid
    ORDER BY created_at DESC, id LIMIT 4) r),
  (SELECT array_agg(reason ORDER BY reason) FROM unnest(ARRAY['manual_edit','bulk_edit','scan_inventory','refund_restock']) AS reason),
  'the four accepted reasons are recorded on the queued changes');

CREATE TEMP TABLE shoptest_reason_mid AS
SELECT (SELECT quantity FROM public.items WHERE id = :'reason_item'::uuid) AS qty,
       (SELECT COUNT(*)::int FROM public.shopify_outbox) AS outbox_rows;

SET LOCAL ROLE authenticated;
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, NULL, gen_random_uuid())$$, :'reason_item'),
  '22023', NULL, 'a NULL reason is refused with 22023');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, '', gen_random_uuid())$$, :'reason_item'),
  '22023', NULL, 'an empty reason is refused with 22023');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'reversal', gen_random_uuid())$$, :'reason_item'),
  '22023', NULL, 'reason reversal is refused with 22023');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'resend', gen_random_uuid())$$, :'reason_item'),
  '22023', NULL, 'reason resend is refused with 22023');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'sale', gen_random_uuid())$$, :'reason_item'),
  '22023', NULL, 'reason sale is refused with 22023');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'Manual_Edit', gen_random_uuid())$$, :'reason_item'),
  '22023', NULL, 'a differently-cased reason is refused with 22023');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'any free text at all', gen_random_uuid())$$, :'reason_item'),
  '22023', 'Invalid adjustment reason: must be one of manual_edit, bulk_edit, scan_inventory, refund_restock',
  'arbitrary text is refused with 22023 and the message names the allowed reasons');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'sale', gen_random_uuid())$$, :'unsynced'),
  '22023', NULL, 'a bad reason is refused before the item is even looked at');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'reason_item'::uuid), (SELECT qty FROM shoptest_reason_mid),
  'refused reasons left the quantity unchanged');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), (SELECT outbox_rows FROM shoptest_reason_mid),
  'refused reasons queued nothing');
SELECT is(current_setting('ravenpos.quantity_reason', true), '', 'refused reasons left the reason setting clear');
SELECT is(has_function_privilege('anon', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), FALSE,
  'anon still cannot execute the adjust RPC after the reason check');
SELECT is(has_function_privilege('authenticated', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), TRUE,
  'authenticated can still execute the adjust RPC after the reason check');

SELECT * FROM finish();
ROLLBACK;
