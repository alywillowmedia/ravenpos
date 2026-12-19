-- shopify_sync_packs: dry run, apply, resize, unlink, unsupported, cleared, single change.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set item_s 'c2000000-0000-0000-0000-000000000051'
\set item_d 'c2000000-0000-0000-0000-000000000052'
\set item_t 'c2000000-0000-0000-0000-000000000053'
\set item_x 'c2000000-0000-0000-0000-000000000054'
\set item_u 'c2000000-0000-0000-0000-000000000055'
\set item_n 'c2000000-0000-0000-0000-000000000056'
\set admin_id 'c3000000-0000-0000-0000-000000000051'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_sync_alerts;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
VALUES ('shoptest', 'loc-1', 'Test Location', :'aly', TRUE, FALSE);

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
                          shopify_inventory_item_id, shopify_available) VALUES
  (:'item_s', :'aly', 'SHOPTEST-R1', 'Single S', 10, 30, TRUE, 'inv-S', 30),
  (:'item_d', :'aly', 'SHOPTEST-R2', 'Case D', 100, 5, TRUE, 'inv-D', 5),
  (:'item_t', :'aly', 'SHOPTEST-R3', 'Single T', 10, 60, TRUE, 'inv-T', 60),
  (:'item_x', :'aly', 'SHOPTEST-R4', 'Bundle X', 50, 7, TRUE, 'inv-X', 7),
  (:'item_u', :'aly', 'SHOPTEST-R5', 'Unsynced single', 10, 9, FALSE, 'inv-U', 9),
  (:'item_n', :'aly', 'SHOPTEST-R6', 'Unsynced bundle', 10, 4, FALSE, 'inv-N', 4);
DELETE FROM public.shopify_outbox;
-- Outbox rows on D (pending, failed, sent), inserted while D is still ordinary.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status) VALUES
  (:'item_d', 'inv-D', -1, 'pending'),
  (:'item_d', 'inv-D', -2, 'failed'),
  (:'item_d', 'inv-D', -3, 'sent');

INSERT INTO auth.users (id) VALUES (:'admin_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-packs-rpc@example.test', 'admin', NULL, NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- Dry run changes nothing.
SELECT is(
  (SELECT jsonb_array_length(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-S","pack_size":12,"multi_component":false}]', true))),
  1, 'dry run returns one change');
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-S","pack_size":12,"multi_component":false}]', true)->0->>'change',
  'became_pack', 'dry run reports became_pack');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 5, 'dry run leaves quantity');
SELECT is((SELECT pack_of_item_id FROM public.items WHERE id = :'item_d'), NULL, 'dry run leaves pack columns');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status = 'voided'), 0, 'dry run voids nothing');
SELECT is((SELECT count(*)::int FROM public.sync_log WHERE direction = 'pack_change'), 0, 'dry run logs nothing');

-- Real run equals the dry run.
CREATE TEMP TABLE d1 AS SELECT public.shopify_sync_packs(
  '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-S","pack_size":12,"multi_component":false}]', true) AS j;
CREATE TEMP TABLE r1 AS SELECT public.shopify_sync_packs(
  '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-S","pack_size":12,"multi_component":false}]', false) AS j;
SELECT is((SELECT j->0->>'change' FROM r1), 'became_pack', 'real run: became_pack');
SELECT is((SELECT j FROM r1), (SELECT j FROM d1), 'real run returns exactly the dry-run list');
SELECT is((SELECT (j->0->>'voided_rows')::int FROM r1), 2, 'voided_rows is 2');
SELECT is((SELECT (j->0->>'new_quantity')::int FROM r1), 2, 'reports new quantity 2');
SELECT is((SELECT pack_of_item_id FROM public.items WHERE id = :'item_d'), :'item_s'::uuid, 'D is a pack of S');
SELECT is((SELECT pack_size FROM public.items WHERE id = :'item_d'), 12, 'size 12');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 2, 'quantity floor(30/12)');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox
           WHERE item_id = :'item_d' AND status = 'voided' AND last_error = 'item became a pack'
             AND voided_at IS NOT NULL), 2, 'pending and failed rows voided with the reason');
SELECT is((SELECT voided_from_status FROM public.shopify_outbox WHERE item_id = :'item_d' AND delta = -2),
  'failed', 'voided_from_status recorded');
SELECT is((SELECT status FROM public.shopify_outbox WHERE item_id = :'item_d' AND delta = -3), 'sent', 'sent row untouched');
SELECT is((SELECT count(*)::int FROM public.sync_log
           WHERE direction = 'pack_change' AND item_id = :'item_d' AND old_quantity = 5 AND new_quantity = 2 AND success),
  1, 'pack_change logged');

-- Same input again: nothing to do.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-S","pack_size":12,"multi_component":false}]', false),
  '[]'::jsonb, 'same input again returns []');

-- Size 12 -> 6.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-S","pack_size":6,"multi_component":false}]', false)->0->>'change',
  'size_changed', 'size change reported');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 5, 'quantity recomputed floor(30/6)');

-- Single changes S -> T.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-T","pack_size":6,"multi_component":false}]', false)->0->>'change',
  'single_changed', 'single change reported');
SELECT is((SELECT pack_of_item_id FROM public.items WHERE id = :'item_d'), :'item_t'::uuid, 'D is a pack of T');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 10, 'quantity floor(60/6)');

-- Self reference and bundle-of-bundle are refused.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-T","pack_size":6,"multi_component":false},
      {"inventory_item_id":"inv-X","component_inventory_item_id":"inv-X","pack_size":2,"multi_component":false}]', true)->0->>'reason',
  'invalid_component', 'self-reference is invalid_component');
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-X","component_inventory_item_id":"inv-D","pack_size":2,"multi_component":false},
      {"inventory_item_id":"inv-D","component_inventory_item_id":"inv-T","pack_size":6,"multi_component":false}]', true)->0->>'reason',
  'invalid_component', 'component that is itself a bundle is invalid_component');

-- Unsupported: component not a synced item.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-T","pack_size":6,"multi_component":false},
      {"inventory_item_id":"inv-X","component_inventory_item_id":"inv-U","pack_size":3,"multi_component":false}]', false)::jsonb,
  (SELECT jsonb_build_array(jsonb_build_object(
      'item_id', :'item_x'::uuid, 'sku', 'SHOPTEST-R4', 'name', 'Bundle X', 'change', 'unsupported',
      'old_quantity', 7, 'new_quantity', 7, 'pack_size', NULL, 'single_item_id', NULL,
      'voided_rows', 0, 'reason', 'single_not_synced'))),
  'unsynced component is unsupported / single_not_synced');
SELECT is((SELECT pack_unsupported_reason FROM public.items WHERE id = :'item_x'), 'single_not_synced', 'reason stored');

-- Multi component.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-T","pack_size":6,"multi_component":false},
      {"inventory_item_id":"inv-X","component_inventory_item_id":null,"pack_size":null,"multi_component":true}]', false)->0->>'reason',
  'multi_component', 'multi component reported');

-- Unsupported becomes valid.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-T","pack_size":6,"multi_component":false},
      {"inventory_item_id":"inv-X","component_inventory_item_id":"inv-S","pack_size":3,"multi_component":false}]', false)->0->>'change',
  'became_pack', 'unsupported item becomes a pack');
SELECT is((SELECT pack_unsupported_reason FROM public.items WHERE id = :'item_x'), NULL, 'reason cleared');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_x'), 10, 'X quantity floor(30/3)');

-- Unsynced bundle is ignored.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-D","component_inventory_item_id":"inv-T","pack_size":6,"multi_component":false},
      {"inventory_item_id":"inv-X","component_inventory_item_id":"inv-S","pack_size":3,"multi_component":false},
      {"inventory_item_id":"inv-N","component_inventory_item_id":"inv-S","pack_size":3,"multi_component":false}]', false),
  '[]'::jsonb, 'unsynced bundle is ignored');

-- D left out: no longer a pack, quantity unchanged.
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-X","component_inventory_item_id":"inv-S","pack_size":3,"multi_component":false}]', false)->0->>'change',
  'no_longer_pack', 'left out -> no_longer_pack');
SELECT is((SELECT pack_of_item_id FROM public.items WHERE id = :'item_d'), NULL, 'pack columns cleared');
SELECT is((SELECT pack_size FROM public.items WHERE id = :'item_d'), NULL, 'size cleared');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_d'), 10, 'quantity unchanged');

-- Single loses sync: X (still a bundle in Shopify) becomes unsupported, never ordinary.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status)
  VALUES (:'item_x', 'inv-X', -1, 'pending');
UPDATE public.items SET sync_enabled = FALSE WHERE id = :'item_s';
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-X","component_inventory_item_id":"inv-S","pack_size":3,"multi_component":false}]', false)->0->>'change',
  'unsupported', 'single unsynced -> unsupported');
SELECT is((SELECT pack_of_item_id FROM public.items WHERE id = :'item_x'), NULL, 'X pack columns cleared');
SELECT is((SELECT pack_unsupported_reason FROM public.items WHERE id = :'item_x'), 'single_not_synced', 'X reason set');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox
           WHERE item_id = :'item_x' AND status = 'voided' AND last_error = 'item became unsupported'),
  1, 'pending row of the newly unsupported item voided');

-- Ordinary synced item becoming unsupported voids its pending row and reports it.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status)
  VALUES (:'item_t', 'inv-T', -1, 'pending');
SELECT is(public.shopify_sync_packs(
    '[{"inventory_item_id":"inv-T","component_inventory_item_id":null,"pack_size":null,"multi_component":true}]', false)->0->>'voided_rows',
  '1', 'ordinary item -> unsupported reports voided_rows');
SELECT is((SELECT last_error FROM public.shopify_outbox WHERE item_id = :'item_t' AND status = 'voided'),
  'item became unsupported', 'voided with the unsupported reason');

-- A pack whose OWN sync is off is cleared.
SELECT set_config('ravenpos.pack_refresh', 'on', TRUE);
UPDATE public.items SET sync_enabled = TRUE WHERE id = :'item_s';
UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 2, sync_enabled = FALSE WHERE id = :'item_n';
SELECT set_config('ravenpos.pack_refresh', '', TRUE);
SELECT is((SELECT e->>'change' FROM jsonb_array_elements(public.shopify_sync_packs('[]', false)) e
           WHERE e->>'item_id' = :'item_n'), 'cleared_not_synced', 'pack with own sync off is cleared');
SELECT is((SELECT pack_of_item_id FROM public.items WHERE id = :'item_n'), NULL, 'N pack columns cleared');

-- A missing or malformed bundle list is refused, never read as "no bundles" (which would clear every pack).
CREATE TEMP TABLE packs_before AS
SELECT COUNT(*)::int AS packs FROM public.items WHERE pack_of_item_id IS NOT NULL;
SELECT throws_ok($$SELECT public.shopify_sync_packs(NULL, false)$$, '22023',
  'shopify_sync_packs: p_bundles must be a JSON array', 'a NULL bundle list is refused');
SELECT throws_ok($$SELECT public.shopify_sync_packs('{}'::jsonb, false)$$, '22023',
  'shopify_sync_packs: p_bundles must be a JSON array', 'a JSON object instead of an array is refused');
SELECT throws_ok($$SELECT public.shopify_sync_packs('null'::jsonb, true)$$, '22023',
  'shopify_sync_packs: p_bundles must be a JSON array', 'a JSON null is refused, preview included');
SELECT is((SELECT COUNT(*)::int FROM public.items WHERE pack_of_item_id IS NOT NULL), (SELECT packs FROM packs_before),
  'no pack was cleared by the refused calls');

-- Client roles may not call it.
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT public.shopify_sync_packs('[]', true)$$, '42501', NULL, 'authenticated cannot call');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
