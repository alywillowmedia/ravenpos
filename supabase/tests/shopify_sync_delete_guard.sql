-- Deleting a synced item while it has changes that have not reached Shopify is refused
-- (migration 20261210132000). Every other delete behaves exactly as before. Synthetic, rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set other 'ca000000-0000-0000-0000-000000000001'
\set admin_id 'ca000000-0000-0000-0000-000000000021'
\set aly_vendor 'ca000000-0000-0000-0000-000000000022'
\set other_vendor 'ca000000-0000-0000-0000-000000000023'
\set msg 'This item has changes that have not reached Shopify yet. Resolve them on the Shopify setup page before deleting.'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
VALUES ('shoptest', 'loc-1', :'aly', TRUE);
INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active)
VALUES (:'other', 'SHOPTEST-DEL-OTHER', 'Shopify Delete Other Vendor', 0.60, TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO auth.users (id) VALUES (:'admin_id'), (:'aly_vendor'), (:'other_vendor');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-del@example.test', 'admin', NULL, NULL),
  (:'aly_vendor', 'aly-shopify-del@example.test', 'vendor', :'aly', NULL),
  (:'other_vendor', 'other-shopify-del@example.test', 'vendor', :'other', NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- Items: one per case. d1..d4 synced with a waiting change in each undelivered state; d5 synced with only
-- delivered / cancelled changes; d6 synced with none; d7 Alywillow without sync but with a stray pending row;
-- d8 another vendor's item with a stray pending row; d9 another vendor's item for its own vendor to delete.
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id) VALUES
  ('ca000000-0000-0000-0000-0000000000d1', :'aly', 'SHOPTEST-DEL-1', 'Del pending', 10, 1, TRUE, 'inv-DEL-1'),
  ('ca000000-0000-0000-0000-0000000000d2', :'aly', 'SHOPTEST-DEL-2', 'Del sending', 10, 1, TRUE, 'inv-DEL-2'),
  ('ca000000-0000-0000-0000-0000000000d3', :'aly', 'SHOPTEST-DEL-3', 'Del failed', 10, 1, TRUE, 'inv-DEL-3'),
  ('ca000000-0000-0000-0000-0000000000d4', :'aly', 'SHOPTEST-DEL-4', 'Del review', 10, 1, TRUE, 'inv-DEL-4'),
  ('ca000000-0000-0000-0000-0000000000d5', :'aly', 'SHOPTEST-DEL-5', 'Del delivered', 10, 1, TRUE, 'inv-DEL-5'),
  ('ca000000-0000-0000-0000-0000000000d6', :'aly', 'SHOPTEST-DEL-6', 'Del quiet', 10, 1, TRUE, 'inv-DEL-6'),
  ('ca000000-0000-0000-0000-0000000000d7', :'aly', 'SHOPTEST-DEL-7', 'Del sync off', 10, 1, FALSE, NULL);
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  ('ca000000-0000-0000-0000-0000000000d8', :'other', 'SHOPTEST-DEL-8', 'Del other', 10, 1),
  ('ca000000-0000-0000-0000-0000000000d9', :'other', 'SHOPTEST-DEL-9', 'Del other own', 10, 1);

INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, status) VALUES
  ('ca000000-0000-0000-0000-0000000000d1', 'inv-DEL-1', -1, 'pending'),
  ('ca000000-0000-0000-0000-0000000000d2', 'inv-DEL-2', -1, 'sending'),
  ('ca000000-0000-0000-0000-0000000000d3', 'inv-DEL-3', -1, 'failed'),
  ('ca000000-0000-0000-0000-0000000000d4', 'inv-DEL-4', -1, 'needs_review'),
  ('ca000000-0000-0000-0000-0000000000d5', 'inv-DEL-5', -1, 'sent'),
  ('ca000000-0000-0000-0000-0000000000d5', 'inv-DEL-5', -1, 'voided'),
  ('ca000000-0000-0000-0000-0000000000d7', 'inv-DEL-7', -1, 'pending'),
  ('ca000000-0000-0000-0000-0000000000d8', 'inv-DEL-8', -1, 'pending');

-- ---------------------------------------------------------------------------
-- The trigger and its function
-- ---------------------------------------------------------------------------
SELECT has_trigger('public', 'items', 'items_shopify_delete_guard', 'the delete guard trigger exists');
SELECT is((SELECT tgtype & 2 = 2 AND tgtype & 8 = 8 FROM pg_trigger WHERE tgname = 'items_shopify_delete_guard'), TRUE,
  'it runs BEFORE DELETE');
SELECT is(has_function_privilege('anon', 'public.items_shopify_delete_guard()', 'EXECUTE'), FALSE, 'anon cannot call the guard function');
SELECT is(has_function_privilege('authenticated', 'public.items_shopify_delete_guard()', 'EXECUTE'), FALSE, 'authenticated cannot call the guard function');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.items_shopify_delete_guard()'::regprocedure), TRUE,
  'security definer (vendors cannot read the queue)');

-- ---------------------------------------------------------------------------
-- Refused: synced item with an undelivered change, for every role that may delete it
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT throws_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d1'$$, 'P0001', :'msg', 'admin: a pending change refuses the delete');
SELECT throws_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d2'$$, 'P0001', :'msg', 'admin: a change being sent refuses the delete');
SELECT throws_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d3'$$, 'P0001', :'msg', 'admin: a failed change refuses the delete');
SELECT throws_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d4'$$, 'P0001', :'msg', 'admin: a change needing review refuses the delete');
SELECT set_config('request.jwt.claim.sub', :'aly_vendor', TRUE);
SELECT throws_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d1'$$, 'P0001', :'msg', 'the Alywillow vendor is refused too');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT throws_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d1'$$, 'P0001', :'msg', 'the service role is refused too');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.items WHERE id IN ('ca000000-0000-0000-0000-0000000000d1', 'ca000000-0000-0000-0000-0000000000d2',
                                                              'ca000000-0000-0000-0000-0000000000d3', 'ca000000-0000-0000-0000-0000000000d4')), 4,
  'the refused items are all still there');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id IS NULL), 0, 'no queued change lost its item');

-- ---------------------------------------------------------------------------
-- Allowed: everything else, exactly as before
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT lives_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d5'$$, 'synced, only delivered or cancelled changes: deleted');
SELECT lives_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d6'$$, 'synced, no changes at all: deleted');
SELECT lives_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d7'$$, 'Alywillow item without sync, even with a stray waiting row: deleted');
SELECT lives_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d8'$$, 'another vendor''s item, even with a stray waiting row: deleted');
-- A vendor still cannot delete someone else's item (no error, nothing deleted), and can delete their own.
SELECT set_config('request.jwt.claim.sub', :'other_vendor', TRUE);
SELECT lives_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d4'$$,
  'another vendor deleting a synced Alywillow item: no error (row security hides it, as before)');
SELECT lives_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d9'$$,
  'another vendor deletes its own item');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d4'), 1,
  '...and the Alywillow item is still there');
SELECT is((SELECT COUNT(*)::int FROM public.items WHERE id IN ('ca000000-0000-0000-0000-0000000000d5', 'ca000000-0000-0000-0000-0000000000d6',
                                                              'ca000000-0000-0000-0000-0000000000d7', 'ca000000-0000-0000-0000-0000000000d8',
                                                              'ca000000-0000-0000-0000-0000000000d9')), 0,
  'the allowed deletes really deleted');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id IS NULL AND status IN ('sent', 'voided')), 2,
  'the deleted synced item''s delivered changes keep their history (item link cleared, as before)');

-- Once the waiting change is resolved, the item can be deleted. Nothing is ever sent to Shopify for a delete.
UPDATE public.shopify_outbox SET status = 'voided' WHERE item_id = 'ca000000-0000-0000-0000-0000000000d1';
SELECT lives_ok($$DELETE FROM public.items WHERE id = 'ca000000-0000-0000-0000-0000000000d1'$$, 'after the change is resolved, the delete goes through');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE shopify_inventory_item_id = 'inv-DEL-1' AND status <> 'voided'), 0, 'a delete queues nothing for Shopify');

SELECT * FROM finish();
ROLLBACK;
