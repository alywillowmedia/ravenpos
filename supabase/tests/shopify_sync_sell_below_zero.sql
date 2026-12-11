-- Shopify sync, Task 12: synced items can be sold below zero; everything else stays strict.
-- Every sale / adjustment below runs as the role the app uses (authenticated, admin or staff
-- user), so the quantity guard and the sync-fields guard are in play. Synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set other 'c1000000-0000-0000-0000-000000000022'
\set synced_zero 'c2000000-0000-0000-0000-000000000021'
\set unsynced_zero 'c2000000-0000-0000-0000-000000000022'
\set other_zero 'c2000000-0000-0000-0000-000000000023'
\set legacy_zero 'c2000000-0000-0000-0000-000000000024'
\set synced_one 'c2000000-0000-0000-0000-000000000025'
\set synced_five 'c2000000-0000-0000-0000-000000000026'
\set admin_user 'c3000000-0000-0000-0000-000000000021'
\set staff_user 'c3000000-0000-0000-0000-000000000022'
\set staff_emp 'c4000000-0000-0000-0000-000000000021'
\set aly_vendor_user 'c3000000-0000-0000-0000-000000000023'
\set other_vendor_user 'c3000000-0000-0000-0000-000000000024'

INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active) VALUES
  (:'other', 'SHOPTEST-BZOTHER', 'Below Zero Other Vendor', 0.60, TRUE);

DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
VALUES ('shoptest', 'loc-1', :'aly', TRUE);

-- Synced: sync consignor, sync_enabled, linked. Unsynced Alywillow item: same vendor, not enabled.
-- Legacy: another vendor's item still carrying the retired sync's flags and ids.
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
                          shopify_product_id, shopify_variant_id, shopify_inventory_item_id) VALUES
  (:'synced_zero', :'aly', 'SHOPTEST-BZ1', 'Below zero synced', 10, 0, TRUE, 'p1', 'v1', 'inv-bz1'),
  (:'synced_one', :'aly', 'SHOPTEST-BZ5', 'Below zero synced one', 10, 1, TRUE, 'p5', 'v5', 'inv-bz5'),
  (:'synced_five', :'aly', 'SHOPTEST-BZ6', 'Below zero synced five', 10, 5, TRUE, 'p6', 'v6', 'inv-bz6'),
  (:'legacy_zero', :'other', 'SHOPTEST-BZ4', 'Below zero legacy flags', 10, 0, TRUE, 'lp', 'lv', 'inv-legacy');
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  (:'unsynced_zero', :'aly', 'SHOPTEST-BZ2', 'Below zero unsynced', 10, 0),
  (:'other_zero', :'other', 'SHOPTEST-BZ3', 'Below zero other vendor', 10, 0);
ALTER TABLE public.items ENABLE TRIGGER USER;

INSERT INTO auth.users (id) VALUES (:'admin_user'), (:'staff_user'), (:'aly_vendor_user'), (:'other_vendor_user');
ALTER TABLE public.employees DISABLE TRIGGER USER;
INSERT INTO public.employees (id, name, pin_hash, pin_salt, hourly_rate, is_active, address_line_1)
VALUES (:'staff_emp', 'Below Zero Staff', 'hash', 'salt', 20, TRUE, '1 Test Way');
ALTER TABLE public.employees ENABLE TRIGGER USER;
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  ('c3000000-0000-0000-0000-000000000021', 'admin-shopify-bz@example.test', 'admin', NULL, NULL),
  (:'aly_vendor_user', 'aly-vendor-shopify-bz@example.test', 'vendor', :'aly', NULL),
  (:'other_vendor_user', 'other-vendor-shopify-bz@example.test', 'vendor', :'other', NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;
-- Staff at the register sign in with a PIN: an auth user with a live employee session and no
-- row in public.users (the shape EmployeePOS / the register run under).
INSERT INTO public.employee_sessions (auth_user_id, employee_id, expires_at)
VALUES (:'staff_user', :'staff_emp', NOW() + INTERVAL '1 hour');

DELETE FROM public.shopify_outbox;

-- Sanity: the fixtures are what the cases below assume.
SELECT is((SELECT COUNT(*)::int FROM public.items
           WHERE id IN (:'synced_zero', :'synced_one', :'synced_five')
             AND sync_enabled IS TRUE AND consignor_id = public.shopify_sync_consignor_id()), 3,
  'three fixture items are synced by the one definition');
SELECT is((SELECT COUNT(*)::int FROM public.items
           WHERE id = :'legacy_zero' AND sync_enabled IS TRUE
             AND shopify_inventory_item_id IS NOT NULL
             AND consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id()), 1,
  'the legacy item carries sync flags and ids but is not synced');

-- ---------------------------------------------------------------------------
-- As the admin user the app uses.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_user', TRUE);

-- Non-synced items at zero are still refused, with the same message as before.
SELECT throws_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":10,"tax_amount":0,"total":10,"payment_method":"cash","cash_tendered":10}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ3',
      'name', 'x', 'price', 10, 'quantity', 1, 'commission_split', 0.6)))$$, :'other_zero', :'other'),
  '23514', 'Insufficient inventory for one or more POS sale items.',
  'other vendor item at zero cannot be sold');
SELECT throws_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":10,"tax_amount":0,"total":10,"payment_method":"cash","cash_tendered":10}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ2',
      'name', 'x', 'price', 10, 'quantity', 1, 'commission_split', 0.6)))$$, :'unsynced_zero', :'aly'),
  '23514', 'Insufficient inventory for one or more POS sale items.',
  'unsynced Alywillow item at zero cannot be sold');
SELECT throws_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":10,"tax_amount":0,"total":10,"payment_method":"cash","cash_tendered":10}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ4',
      'name', 'x', 'price', 10, 'quantity', 1, 'commission_split', 0.6)))$$, :'legacy_zero', :'other'),
  '23514', 'Insufficient inventory for one or more POS sale items.',
  'legacy-flagged item of another vendor at zero cannot be sold');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'other_zero'::uuid), 0, 'refused sale left the other vendor item at 0');
SELECT is((SELECT quantity FROM public.items WHERE id = :'legacy_zero'::uuid), 0, 'refused sale left the legacy item at 0');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'refused sales queued nothing');
SELECT is((SELECT COUNT(*)::int FROM public.sales WHERE total = 10
           AND id IN (SELECT sale_id FROM public.sale_items WHERE sku LIKE 'SHOPTEST-BZ%')), 0,
  'refused sales left no sale rows behind');

-- Synced item at zero: the sale goes through, the count goes to -1, one outbox row.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'admin_user', TRUE);
SELECT lives_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":10,"tax_amount":0,"total":10,"payment_method":"cash","cash_tendered":10}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ1',
      'name', 'Below zero synced', 'price', 10, 'quantity', 1, 'commission_split', 0.6)))$$, :'synced_zero', :'aly'),
  'admin: synced item at zero can be sold');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'synced_zero'::uuid), -1, 'synced item went to -1');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 1, 'exactly one outbox row queued');
SELECT is((SELECT delta FROM public.shopify_outbox), -1, 'outbox delta is -1');
SELECT is((SELECT shopify_inventory_item_id FROM public.shopify_outbox), 'inv-bz1', 'outbox row carries the inventory item id');
SELECT is((SELECT item_id FROM public.shopify_outbox), :'synced_zero'::uuid, 'outbox row points at the item');
SELECT is((SELECT COUNT(*)::int FROM public.sale_items WHERE item_id = :'synced_zero'::uuid), 1, 'sale item row was written');

-- ---------------------------------------------------------------------------
-- As a PIN-session staff user: same behaviour. Two units from a count of one: -1, one row of -2.
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'staff_user', TRUE);
SELECT lives_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":20,"tax_amount":0,"total":20,"payment_method":"cash","cash_tendered":20}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ5',
      'name', 'Below zero synced one', 'price', 10, 'quantity', 2, 'commission_split', 0.6)))$$, :'synced_one', :'aly'),
  'staff: selling 2 of a synced item with a count of 1 succeeds');
SELECT throws_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":10,"tax_amount":0,"total":10,"payment_method":"cash","cash_tendered":10}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ3',
      'name', 'x', 'price', 10, 'quantity', 1, 'commission_split', 0.6)))$$, :'other_zero', :'other'),
  '23514', 'Insufficient inventory for one or more POS sale items.',
  'staff: other vendor item at zero cannot be sold');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'synced_one'::uuid), -1, 'count 1 minus 2 is -1');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 1, 'staff sale queued exactly one outbox row');
SELECT is((SELECT delta FROM public.shopify_outbox), -2, 'staff sale outbox delta is -2');

-- A cart of two synced items: one below zero, one with stock (an ordinary item in the cart is covered below).
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'staff_user', TRUE);
SELECT lives_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":20,"tax_amount":0,"total":20,"payment_method":"cash","cash_tendered":20}'::jsonb,
    jsonb_build_array(
      jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ1',
        'name', 'Below zero synced', 'price', 10, 'quantity', 1, 'commission_split', 0.6),
      jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ6',
        'name', 'Below zero synced five', 'price', 10, 'quantity', 3, 'commission_split', 0.6)))$$,
    :'synced_zero', :'aly', :'synced_five', :'aly'),
  'staff: mixed cart of two synced items sells');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'synced_zero'::uuid), -2, 'second sale took the synced item to -2');
SELECT is((SELECT quantity FROM public.items WHERE id = :'synced_five'::uuid), 2, 'ordinary decrement still works on a synced item with stock');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 2, 'one outbox row per synced item');
SELECT is((SELECT SUM(delta)::int FROM public.shopify_outbox), -4, 'outbox deltas add up (-1 and -3)');

-- ---------------------------------------------------------------------------
-- Refund restock path (record_pos_refund does not touch items; the app restocks with a
-- non-quantity update plus the adjust RPC). As staff: qty_unlabeled write is allowed,
-- the adjustment queues exactly one row with a positive delta.
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'staff_user', TRUE);
SELECT lives_ok(format($$UPDATE public.items SET qty_unlabeled = 2 WHERE id = %L$$, :'synced_five'),
  'staff: updating qty_unlabeled on a synced item is allowed');
SELECT is((public.adjust_synced_item_quantity(:'synced_five'::uuid, 2, 'refund_restock', gen_random_uuid())->>'quantity')::int, 4,
  'staff: refund restock adjustment returns the new count');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 1, 'restock queued exactly one outbox row');
SELECT is((SELECT delta FROM public.shopify_outbox), 2, 'restock delta is +2');
SELECT is((SELECT reason FROM public.shopify_outbox), 'refund_restock', 'restock row records its reason');

-- A legacy-flagged item cannot be adjusted through the RPC (the client must write it directly).
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'staff_user', TRUE);
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'refund_restock', gen_random_uuid())$$, :'legacy_zero'),
  'P0001', 'Item is not synced with Shopify', 'adjust RPC refuses the legacy-flagged item');
SELECT lives_ok(format($$UPDATE public.items SET quantity = quantity + 1, qty_unlabeled = qty_unlabeled + 1 WHERE id = %L$$, :'legacy_zero'),
  'direct restock of the legacy-flagged item still works');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 1, 'legacy restock queued nothing');

-- A real mixed cart: synced item at zero plus an ORDINARY item at zero. The ordinary item
-- blocks the whole sale; nothing changes, nothing is queued.
UPDATE public.items SET quantity = 0 WHERE id = :'synced_zero';
DELETE FROM public.shopify_outbox;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'staff_user', TRUE);
SELECT throws_ok(
  format($$SELECT public.create_pos_sale_with_items(
    '{"subtotal":20,"tax_amount":0,"total":20,"payment_method":"cash","cash_tendered":20}'::jsonb,
    jsonb_build_array(
      jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ1',
        'name', 'Below zero synced', 'price', 10, 'quantity', 1, 'commission_split', 0.6),
      jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'SHOPTEST-BZ3',
        'name', 'Below zero other vendor', 'price', 10, 'quantity', 1, 'commission_split', 0.6)))$$,
    :'synced_zero', :'aly', :'other_zero', :'other'),
  '23514', 'Insufficient inventory for one or more POS sale items.',
  'mixed cart with an ordinary item at zero is refused');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'synced_zero'::uuid), 0, 'the synced item in the refused cart is unchanged');
SELECT is((SELECT quantity FROM public.items WHERE id = :'other_zero'::uuid), 0, 'the ordinary item in the refused cart is unchanged');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'refused mixed cart queued no outbox row');

-- adjust_synced_item_quantity as vendors.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'aly_vendor_user', TRUE);
SELECT is((public.adjust_synced_item_quantity(:'synced_zero'::uuid, 3, 'manual_edit', gen_random_uuid())->>'quantity')::int, 3, 'the sync vendor can adjust their own synced item');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', gen_random_uuid())$$, :'unsynced_zero'),
  'P0001', 'Item is not synced with Shopify', 'the sync vendor cannot adjust their unsynced item');
SELECT set_config('request.jwt.claim.sub', :'other_vendor_user', TRUE);
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', gen_random_uuid())$$, :'synced_zero'),
  'P0001', 'Not allowed', 'another vendor cannot adjust the synced item');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'synced_zero'::uuid), 3, 'only the permitted adjustment applied');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 1, 'exactly one outbox row from the vendor adjustment');

SELECT * FROM finish();
ROLLBACK;
