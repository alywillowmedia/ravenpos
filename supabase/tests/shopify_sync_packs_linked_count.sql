-- shopify_linked_item_count leaves out packs and unsupported bundles, like the candidates query.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set item_s 'c2000000-0000-0000-0000-000000000051'
\set item_p 'c2000000-0000-0000-0000-000000000052'
\set item_u 'c2000000-0000-0000-0000-000000000053'

DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
VALUES ('shoptest', 'loc-1', 'Test Location', :'aly', TRUE, FALSE);

UPDATE public.items SET sync_enabled = FALSE WHERE consignor_id = :'aly' AND sync_enabled IS TRUE;

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
                          shopify_inventory_item_id, shopify_available) VALUES
  (:'item_s', :'aly', 'SHOPTEST-L1', 'Single', 10, 30, TRUE, 'inv-LS', 30),
  (:'item_p', :'aly', 'SHOPTEST-L2', 'Pack of 12', 100, 2, TRUE, 'inv-LP', NULL),
  (:'item_u', :'aly', 'SHOPTEST-L3', 'Unsupported', 50, 5, TRUE, 'inv-LU', NULL);

SELECT is(public.shopify_linked_item_count(), 3, 'all three count before any pack is recorded');

UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 12 WHERE id = :'item_p';
UPDATE public.items SET pack_unsupported_reason = 'multi_component' WHERE id = :'item_u';

SELECT is(public.shopify_linked_item_count(), 1, 'a pack and an unsupported item are left out; the ordinary item still counts');

SELECT * FROM finish();
ROLLBACK;
