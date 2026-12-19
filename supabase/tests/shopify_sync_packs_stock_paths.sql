-- Packs: sales and adjustments move pack stock onto the single (migration 20261219121000).
-- Everything is synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set item_s 'c2000000-0000-0000-0000-000000000041'
\set item_p1 'c2000000-0000-0000-0000-000000000042'
\set item_p2 'c2000000-0000-0000-0000-000000000043'
\set item_u 'c2000000-0000-0000-0000-000000000044'
\set item_v 'c2000000-0000-0000-0000-000000000045'
\set item_w 'c2000000-0000-0000-0000-000000000046'
\set admin_id 'c3000000-0000-0000-0000-000000000051'
\set req1 'c3000000-0000-0000-0000-0000000000b1'
\set req2 'c3000000-0000-0000-0000-0000000000b2'
\set req3 'c3000000-0000-0000-0000-0000000000b3'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_webhook_events;
DELETE FROM public.shopify_sync_alerts;

DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
VALUES ('shoptest', 'loc-1', 'Test Location', :'aly', TRUE, FALSE);

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
                          shopify_inventory_item_id, shopify_available) VALUES
  (:'item_s', :'aly', 'SHOPTEST-K1', 'Pack single', 10, 30, TRUE, 'inv-S', 30),
  (:'item_p1', :'aly', 'SHOPTEST-K2', 'Pack of 12', 100, 2, TRUE, 'inv-P1', NULL),
  (:'item_p2', :'aly', 'SHOPTEST-K3', 'Pack of 6', 50, 5, TRUE, 'inv-P2', NULL),
  (:'item_u', :'aly', 'SHOPTEST-K4', 'Unsynced pack', 50, 5, FALSE, NULL, NULL),
  (:'item_v', :'aly', 'SHOPTEST-K5', 'Unsynced single', 10, 20, FALSE, NULL, NULL),
  (:'item_w', :'aly', 'SHOPTEST-K6', 'Synced pack of unsynced single', 40, 5, TRUE, 'inv-W', NULL);

SELECT set_config('ravenpos.pack_refresh', 'on', TRUE);
UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 12 WHERE id = :'item_p1';
UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 6 WHERE id = :'item_p2';
UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 12 WHERE id = :'item_u';
UPDATE public.items SET pack_of_item_id = :'item_v', pack_size = 4 WHERE id = :'item_w';
SELECT set_config('ravenpos.pack_refresh', '', TRUE);
DELETE FROM public.shopify_outbox;

INSERT INTO auth.users (id) VALUES (:'admin_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-packs@example.test', 'admin', NULL, NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;


\set sale_head '{"subtotal":10,"tax_amount":0,"total":10,"payment_method":"cash","cash_tendered":10}'

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);

-- Sale of one P1: S 30 -> 18, P1 shows 1, one outbox row on S of -12, sale line stays on P1.
SELECT lives_ok(format($$SELECT public.create_pos_sale_with_items(%L::jsonb,
  jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-K2', 'name', 'Pack of 12',
    'price', 100, 'quantity', 1, 'commission_split', 0.6)))$$, :'sale_head', :'item_p1', :'aly'), 'sale of one P1 succeeds');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), 18, 'S went 30 -> 18');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_p1'), 1, 'P1 shows floor(18/12)');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'item_s' AND delta = -12), 1, 'one outbox row on S of -12');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox), 1, 'nothing else queued');
SELECT is((SELECT reason FROM public.shopify_outbox WHERE item_id = :'item_s' AND delta = -12), 'sale', 'the sale row carries reason sale');
SELECT is(current_setting('ravenpos.quantity_reason', true), '', 'reason setting cleared after the sale');
SELECT is((SELECT count(*)::int FROM public.sale_items WHERE item_id = :'item_p1' AND quantity = 1), 1, 'sale line stays on P1 with quantity 1');

-- One cart with S x1 and P1 x1: S 30 -> 17, one row of -13, no error.
UPDATE public.items SET quantity = 30 WHERE id = :'item_s';
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE authenticated;
SELECT lives_ok(format($$SELECT public.create_pos_sale_with_items(%L::jsonb,
  jsonb_build_array(
    jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-K1', 'name', 'Single', 'price', 10, 'quantity', 1, 'commission_split', 0.6),
    jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-K2', 'name', 'Pack of 12', 'price', 100, 'quantity', 1, 'commission_split', 0.6)))$$,
  :'sale_head', :'item_s', :'aly', :'item_p1', :'aly'), 'cart with S and P1 succeeds');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), 17, 'S went 30 -> 17');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'item_s' AND delta = -13), 1, 'one outbox row of -13');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox), 1, 'only one row queued');

-- One cart with P1 and P2: 12 + 6.
UPDATE public.items SET quantity = 30 WHERE id = :'item_s';
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE authenticated;
SELECT lives_ok(format($$SELECT public.create_pos_sale_with_items(%L::jsonb,
  jsonb_build_array(
    jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-K2', 'name', 'Pack of 12', 'price', 100, 'quantity', 1, 'commission_split', 0.6),
    jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-K3', 'name', 'Pack of 6', 'price', 50, 'quantity', 1, 'commission_split', 0.6)))$$,
  :'sale_head', :'item_p1', :'aly', :'item_p2', :'aly'), 'cart with P1 and P2 succeeds');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), 12, 'S went 30 -> 12');

-- Sale of P1 x3 with S at 30: S -6, P1 shows -1, still sellable.
UPDATE public.items SET quantity = 30 WHERE id = :'item_s';
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE authenticated;
SELECT lives_ok(format($$SELECT public.create_pos_sale_with_items(%L::jsonb,
  jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-K2', 'name', 'Pack of 12',
    'price', 100, 'quantity', 3, 'commission_split', 0.6)))$$, :'sale_head', :'item_p1', :'aly'), 'sale of three P1 with only two cases of stock succeeds');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), -6, 'S went to -6');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_p1'), -1, 'P1 shows -1');

-- Unsynced pack: own count, strict rule.
SET LOCAL ROLE authenticated;
SELECT throws_ok(format($$SELECT public.create_pos_sale_with_items(%L::jsonb,
  jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-K4', 'name', 'U',
    'price', 50, 'quantity', 6, 'commission_split', 0.6)))$$, :'sale_head', :'item_u', :'aly'),
  '23514', 'Insufficient inventory for one or more POS sale items.', 'unsynced pack keeps the strict stock rule');
SELECT lives_ok(format($$SELECT public.create_pos_sale_with_items(%L::jsonb,
  jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-K4', 'name', 'U',
    'price', 50, 'quantity', 2, 'commission_split', 0.6)))$$, :'sale_head', :'item_u', :'aly'), 'unsynced pack sells within its own stock');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_u'), 3, 'only the unsynced pack changed');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), -6, 'its single did not move');

-- Adjust on a pack: refund restock.
UPDATE public.items SET quantity = 30 WHERE id = :'item_s';
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_p1'::uuid, 1, 'refund_restock', :'req1'::uuid),
  '{"quantity": 3, "replayed": false}'::jsonb, 'refund of one P1 returns the pack count floor(42/12)');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), 42, 'S went up by 12');
SELECT is((SELECT reason FROM public.shopify_outbox WHERE request_id = :'req1'::uuid), 'refund_restock', 'an adjust keeps its own reason, not sale');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox
           WHERE item_id = :'item_s' AND delta = 12 AND request_id = :'req1'::uuid), 1, 'outbox row on S with delta 12 and the request id');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox), 1, 'one row only');

SET LOCAL ROLE authenticated;
SELECT lives_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'refund_restock', %L)$$, :'item_p1', :'req1'),
  'the same call again does not raise');
SELECT is(public.adjust_synced_item_quantity(:'item_p1'::uuid, 1, 'refund_restock', :'req1'::uuid),
  '{"quantity": 3, "replayed": true}'::jsonb, 'and reports a replay');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), 42, 'S unchanged by the replay');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox), 1, 'no second row');

SET LOCAL ROLE authenticated;
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 2, 'refund_restock', %L)$$, :'item_p1', :'req1'),
  '22023', 'Request id reused for a different change', 'same id with a different delta is refused');
-- Same id on the single itself with the resolved delta is also a different change (item differs? no: same item S, delta 12).
SELECT is(public.adjust_synced_item_quantity(:'item_s'::uuid, 12, 'refund_restock', :'req1'::uuid),
  '{"quantity": 42, "replayed": true}'::jsonb, 'the resolved target and delta are what is compared');
-- Negative adjustment on a pack.
SELECT is(public.adjust_synced_item_quantity(:'item_p2'::uuid, -2, 'manual_edit', :'req2'::uuid),
  '{"quantity": 5, "replayed": false}'::jsonb, 'removing two P2 takes 12 off S and returns floor(30/6)');
-- An unsynced pack is refused as before.
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', %L)$$, :'item_u', :'req3'),
  NULL, 'Item is not synced with Shopify', 'unsynced pack cannot be adjusted through the synced path');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), 30, 'S is 30 after all adjustments');

SELECT * FROM finish();
ROLLBACK;
