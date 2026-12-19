-- A retried adjustment is applied once, whether or not the change is queued for Shopify
-- (migration 20261219124000). Unsupported bundles and inactive packs write no queue row, so the
-- replay check must not depend on one. Everything is synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set item_u 'c9000000-0000-0000-0000-000000000011'
\set item_v 'c9000000-0000-0000-0000-000000000012'
\set item_w 'c9000000-0000-0000-0000-000000000013'
\set item_o 'c9000000-0000-0000-0000-000000000014'
\set item_s 'c9000000-0000-0000-0000-000000000015'
\set item_p 'c9000000-0000-0000-0000-000000000016'
\set admin_id 'c9000000-0000-0000-0000-000000000021'
\set req1 'c9000000-0000-0000-0000-0000000000a1'
\set req2 'c9000000-0000-0000-0000-0000000000a2'
\set req3 'c9000000-0000-0000-0000-0000000000a3'
\set req4 'c9000000-0000-0000-0000-0000000000a4'
\set req5 'c9000000-0000-0000-0000-0000000000a5'
\set req6 'c9000000-0000-0000-0000-0000000000a6'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
VALUES ('shoptest', 'loc-1', :'aly', TRUE);

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id) VALUES
  (:'item_u', :'aly', 'SHOPTEST-RPL-U', 'Unsupported bundle', 10, 5, TRUE, 'inv-RPL-U'),
  (:'item_v', :'aly', 'SHOPTEST-RPL-V', 'Unsynced single', 10, 20, FALSE, NULL),
  (:'item_w', :'aly', 'SHOPTEST-RPL-W', 'Synced pack of unsynced single', 40, 5, TRUE, 'inv-RPL-W'),
  (:'item_o', :'aly', 'SHOPTEST-RPL-O', 'Ordinary synced item', 10, 10, TRUE, 'inv-RPL-O'),
  (:'item_s', :'aly', 'SHOPTEST-RPL-S', 'Active single', 10, 30, TRUE, 'inv-RPL-S'),
  (:'item_p', :'aly', 'SHOPTEST-RPL-P', 'Active pack of 12', 100, 2, TRUE, 'inv-RPL-P');

SELECT set_config('ravenpos.pack_refresh', 'on', TRUE);
UPDATE public.items SET pack_unsupported_reason = 'multi_component' WHERE id = :'item_u';
UPDATE public.items SET pack_of_item_id = :'item_v', pack_size = 4 WHERE id = :'item_w';
UPDATE public.items SET pack_of_item_id = :'item_s', pack_size = 12 WHERE id = :'item_p';
SELECT set_config('ravenpos.pack_refresh', '', TRUE);
DELETE FROM public.shopify_outbox;

INSERT INTO auth.users (id) VALUES (:'admin_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-replay@example.test', 'admin', NULL, NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- ---------------------------------------------------------------------------
-- Shape: the request table exists, is closed to clients, and the RPC keeps its privileges.
-- ---------------------------------------------------------------------------
SELECT has_table('public', 'shopify_adjust_requests', 'the request table exists');
SELECT col_is_pk('public', 'shopify_adjust_requests', 'request_id', 'request_id is the primary key');
SELECT col_type_is('public', 'shopify_adjust_requests', 'request_id', 'uuid', 'request_id is a uuid');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.shopify_adjust_requests'::regclass),
  'RLS is on for the request table');
SELECT is((SELECT COUNT(*)::int FROM pg_policy WHERE polrelid = 'public.shopify_adjust_requests'::regclass), 0,
  'the request table has no policies');
SELECT is(has_table_privilege('anon', 'public.shopify_adjust_requests', 'SELECT'), FALSE, 'anon cannot read it');
SELECT is(has_table_privilege('authenticated', 'public.shopify_adjust_requests', 'SELECT'), FALSE,
  'authenticated cannot read it');
SELECT is(has_table_privilege('authenticated', 'public.shopify_adjust_requests', 'INSERT'), FALSE,
  'authenticated cannot write it');
SELECT is(has_function_privilege('anon', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), FALSE,
  'anon still cannot execute the adjust RPC');
SELECT is(has_function_privilege('authenticated', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), TRUE,
  'authenticated can still execute the adjust RPC');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)'::regprocedure), TRUE,
  'adjust RPC is still security definer');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);

-- ---------------------------------------------------------------------------
-- Unsupported bundle: no queue row is ever written, yet a retry is a replay.
-- ---------------------------------------------------------------------------
SELECT is(public.adjust_synced_item_quantity(:'item_u'::uuid, 2, 'refund_restock', :'req1'::uuid),
  '{"quantity": 7, "replayed": false}'::jsonb, 'unsupported bundle: first call applies (5 -> 7)');
SELECT is(public.adjust_synced_item_quantity(:'item_u'::uuid, 2, 'refund_restock', :'req1'::uuid),
  '{"quantity": 7, "replayed": true}'::jsonb, 'unsupported bundle: the retry is a replay');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_u'), 7, 'unsupported bundle applied once: 7, not 9');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_u'), 0,
  'unsupported bundle: still no queue row');
SELECT is((SELECT row(item_id, target_item_id, delta)::text FROM public.shopify_adjust_requests WHERE request_id = :'req1'),
  row(:'item_u'::uuid, :'item_u'::uuid, 2)::text, 'the request is recorded with item, target and delta');

-- ---------------------------------------------------------------------------
-- Inactive pack (synced pack, single not synced): an ordinary item that is never queued.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_w'::uuid, 3, 'manual_edit', :'req2'::uuid),
  '{"quantity": 8, "replayed": false}'::jsonb, 'inactive pack: first call applies to its own count (5 -> 8)');
SELECT is(public.adjust_synced_item_quantity(:'item_w'::uuid, 3, 'manual_edit', :'req2'::uuid),
  '{"quantity": 8, "replayed": true}'::jsonb, 'inactive pack: the retry is a replay');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_w'), 8, 'inactive pack applied once');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_v'), 20, 'its unsynced single is untouched');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id IN (:'item_w', :'item_v')), 0,
  'inactive pack: no queue row');

-- ---------------------------------------------------------------------------
-- Ordinary synced item: unchanged behaviour (one queue row), plus the record.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_o'::uuid, 4, 'manual_edit', :'req3'::uuid),
  '{"quantity": 14, "replayed": false}'::jsonb, 'ordinary item: first call applies (10 -> 14)');
SELECT is(public.adjust_synced_item_quantity(:'item_o'::uuid, 4, 'manual_edit', :'req3'::uuid),
  '{"quantity": 14, "replayed": true}'::jsonb, 'ordinary item: the retry is a replay');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_o'), 14, 'ordinary item applied once');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_o'), 1, 'ordinary item: one queue row');
SELECT is((SELECT request_id FROM public.shopify_outbox WHERE item_id = :'item_o'), :'req3'::uuid,
  'ordinary item: the queue row still carries the request id');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_adjust_requests WHERE request_id = :'req3'), 1,
  'ordinary item: the request is recorded too');

-- ---------------------------------------------------------------------------
-- Active pack: recorded on the single with the resolved delta; a retry is a replay.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_p'::uuid, 1, 'manual_edit', :'req4'::uuid),
  '{"quantity": 3, "replayed": false}'::jsonb, 'active pack: +1 pack applies as +12 on the single (30 -> 42, pack 3)');
SELECT is(public.adjust_synced_item_quantity(:'item_p'::uuid, 1, 'manual_edit', :'req4'::uuid),
  '{"quantity": 3, "replayed": true}'::jsonb, 'active pack: the retry is a replay');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), 42, 'active pack applied once to the single');
SELECT is((SELECT row(item_id, target_item_id, delta)::text FROM public.shopify_adjust_requests WHERE request_id = :'req4'),
  row(:'item_p'::uuid, :'item_s'::uuid, 12)::text, 'active pack: recorded with the single as target and delta 12');

-- ---------------------------------------------------------------------------
-- A queue row stamped before this migration (no request record) still counts as applied.
-- ---------------------------------------------------------------------------
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, reason, request_id)
VALUES (:'item_o', 'inv-RPL-O', 6, 'manual_edit', :'req6');
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_o'::uuid, 6, 'manual_edit', :'req6'::uuid),
  '{"quantity": 14, "replayed": true}'::jsonb, 'an id found only in the queue is still a replay');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Misuse: the same id for a different change is refused, and nothing moves.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 3, 'refund_restock', %L)$$, :'item_u', :'req1'),
  '22023', 'Request id reused for a different change', 'unsupported bundle: same id with a different delta is refused');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 2, 'refund_restock', %L)$$, :'item_w', :'req1'),
  '22023', 'Request id reused for a different change', 'same id for a different item is refused');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 5, 'manual_edit', %L)$$, :'item_o', :'req3'),
  '22023', 'Request id reused for a different change', 'ordinary item: same id with a different delta is refused');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 2, 'manual_edit', %L)$$, :'item_p', :'req4'),
  '22023', 'Request id reused for a different change', 'active pack: same id with a different pack count is refused');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_u'), 7, 'unsupported bundle still 7 after the refusals');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_w'), 8, 'inactive pack still 8 after the refusals');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_o'), 14, 'ordinary item still 14 after the refusals');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_s'), 42, 'active single still 42 after the refusals');
SELECT is((SELECT delta FROM public.shopify_adjust_requests WHERE request_id = :'req1'), 2,
  'a refused call leaves the original record as it was');

-- ---------------------------------------------------------------------------
-- A new id on the unsupported bundle still applies (the record does not block other changes).
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_u'::uuid, -1, 'manual_edit', :'req5'::uuid),
  '{"quantity": 6, "replayed": false}'::jsonb, 'a new id applies (7 -> 6)');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
