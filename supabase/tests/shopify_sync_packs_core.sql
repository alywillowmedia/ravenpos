-- Packs core: columns, redirect helper, refresh and guard triggers, pack exclusions.
-- Everything is synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set item_s 'c2000000-0000-0000-0000-000000000041'
\set item_p1 'c2000000-0000-0000-0000-000000000042'
\set item_p2 'c2000000-0000-0000-0000-000000000043'
\set item_u 'c2000000-0000-0000-0000-000000000044'
\set admin_id 'c3000000-0000-0000-0000-000000000041'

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
  (:'item_u', :'aly', 'SHOPTEST-K4', 'Unsynced pack', 50, 5, FALSE, NULL, NULL);

SELECT set_config('ravenpos.pack_refresh', 'on', TRUE);
UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 12 WHERE id = :'item_p1';
UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 6 WHERE id = :'item_p2';
UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 12 WHERE id = :'item_u';
SELECT set_config('ravenpos.pack_refresh', '', TRUE);
DELETE FROM public.shopify_outbox;

INSERT INTO auth.users (id) VALUES (:'admin_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-packs@example.test', 'admin', NULL, NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- Schema.
SELECT has_column('public', 'items', 'pack_of_item_id', 'pack_of_item_id exists');
SELECT has_column('public', 'items', 'pack_size', 'pack_size exists');
SELECT has_column('public', 'items', 'pack_unsupported_reason', 'pack_unsupported_reason exists');
SELECT has_function('public', 'resolve_stock_target', ARRAY['uuid','integer'], 'resolve_stock_target exists');
SELECT throws_ok(
  format('UPDATE public.items SET pack_size = NULL WHERE id = %L', :'item_p1'),
  '23514', NULL, 'pack columns must be set together');
SELECT throws_ok(
  format('UPDATE public.items SET pack_size = 0 WHERE id = %L', :'item_p1'),
  '23514', NULL, 'pack size must be at least 1');

-- Redirect.
SELECT results_eq(
  format('SELECT * FROM public.resolve_stock_target(%L, 2)', :'item_p1'),
  format('VALUES (%L::uuid, 24)', :'item_s'),
  'a pack movement lands on its single times the size');
SELECT results_eq(
  format('SELECT * FROM public.resolve_stock_target(%L, 2)', :'item_s'),
  format('VALUES (%L::uuid, 2)', :'item_s'),
  'a single is not redirected');
SELECT results_eq(
  format('SELECT * FROM public.resolve_stock_target(%L, 2)', :'item_u'),
  format('VALUES (%L::uuid, 2)', :'item_u'),
  'an unsynced pack is not redirected');

-- Refresh: single drops by 12; packs follow, only the single is queued.
UPDATE public.items SET quantity = 18 WHERE id = :'item_s';
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_p1'), 1, 'P1 follows: floor(18/12)');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_p2'), 3, 'P2 follows: floor(18/6)');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_u'), 5, 'unsynced pack is left alone');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'item_s' AND delta = -12), 1,
  'one outbox row for the single');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE shopify_inventory_item_id IN ('inv-P1', 'inv-P2')), 0,
  'no outbox rows for packs');

-- Negative single: floor division.
UPDATE public.items SET quantity = -1 WHERE id = :'item_s';
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_p1'), -1, 'P1 is -1 when the single is -1');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_p2'), -1, 'P2 is -1 when the single is -1');
UPDATE public.items SET quantity = 18 WHERE id = :'item_s';

-- Guard.
SELECT throws_ok(
  format('UPDATE public.items SET quantity = 5 WHERE id = %L', :'item_p1'),
  NULL, 'Pack counts follow their single; adjust the single or sell the pack',
  'a direct write to a pack count is refused');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_p1'), 1, 'P1 unchanged after the refused write');

-- Shopify level for a pack is ignored.
SELECT is(public.apply_shopify_inventory_level('inv-P1', 7, now(), 'webhook')->>'outcome', 'pack',
  'apply answers pack for a pack');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_p1'), 1, 'P1 unchanged by apply');

-- Reconcile leaves packs out.
SELECT is(
  (SELECT count(*)::int FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-S","available":0}]'::jsonb)
   WHERE item_id IN (:'item_p1', :'item_p2')),
  0, 'reconcile candidates leave packs out');
SELECT is(
  (SELECT count(*)::int FROM public.shopify_reconcile_candidates('[{"inventory_item_id":"inv-S","available":0}]'::jsonb)
   WHERE item_id = :'item_s'),
  1, 'reconcile candidates still list the single');

-- A pack_unsupported item is not queued.
SELECT set_config('ravenpos.pack_refresh', 'on', TRUE);
UPDATE public.items SET pack_of_item_id = NULL, pack_size = NULL, pack_unsupported_reason = 'mixed bundle'
  WHERE id = :'item_p2';
SELECT set_config('ravenpos.pack_refresh', '', TRUE);
DELETE FROM public.shopify_outbox;
UPDATE public.items SET quantity = 99 WHERE id = :'item_p2';
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'item_p2'), 0,
  'unsupported bundle changes are not queued');
SELECT is(public.apply_shopify_inventory_level('inv-P2', 7, now(), 'webhook')->>'outcome', 'pack',
  'apply answers pack for an unsupported bundle');

-- Alert kind.
SELECT lives_ok(
  $$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('pack_unsupported')$$,
  'pack_unsupported alert kind is allowed');

-- Client roles may not write pack columns.
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  format('UPDATE public.items SET pack_of_item_id = %L, pack_size = 3 WHERE id = %L', :'item_s', :'item_u'),
  NULL, 'Pack details can only be changed by the sync', 'authenticated cannot set pack columns');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
