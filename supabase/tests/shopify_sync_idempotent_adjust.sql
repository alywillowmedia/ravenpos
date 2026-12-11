-- adjust_synced_item_quantity is idempotent per request id (migration 20261210130000).
-- A retry after a lost response must not apply the change twice. Everything is synthetic and rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set item_a 'c8000000-0000-0000-0000-000000000011'
\set item_b 'c8000000-0000-0000-0000-000000000012'
\set admin_id 'c8000000-0000-0000-0000-000000000021'
\set vendor_id 'c8000000-0000-0000-0000-000000000022'
\set other 'c8000000-0000-0000-0000-000000000031'
\set req1 'c8000000-0000-0000-0000-0000000000a1'
\set req2 'c8000000-0000-0000-0000-0000000000a2'
\set req3 'c8000000-0000-0000-0000-0000000000a3'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
VALUES ('shoptest', 'loc-1', :'aly', TRUE);
INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active)
VALUES (:'other', 'SHOPTEST-IDEM-OTHER', 'Shopify Idempotency Other Vendor', 0.60, TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id) VALUES
  (:'item_a', :'aly', 'SHOPTEST-IDEM-A', 'Idempotent A', 10, 10, TRUE, 'inv-IDEM-A'),
  (:'item_b', :'aly', 'SHOPTEST-IDEM-B', 'Idempotent B', 10, 5, TRUE, 'inv-IDEM-B');

INSERT INTO auth.users (id) VALUES (:'admin_id'), (:'vendor_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-idem@example.test', 'admin', NULL, NULL),
  (:'vendor_id', 'vendor-shopify-idem@example.test', 'vendor', :'other', NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- ---------------------------------------------------------------------------
-- Shape: exactly one function of that name, the new signature, privileges as before.
-- ---------------------------------------------------------------------------
SELECT has_function('public', 'adjust_synced_item_quantity', ARRAY['uuid','integer','text','uuid'],
  'adjust RPC takes a request id');
SELECT hasnt_function('public', 'adjust_synced_item_quantity', ARRAY['uuid','integer','text'],
  'the three-argument signature is gone');
SELECT is((SELECT COUNT(*)::int FROM pg_proc WHERE proname = 'adjust_synced_item_quantity'
             AND pronamespace = 'public'::regnamespace), 1, 'exactly one adjust_synced_item_quantity exists');
SELECT is(has_function_privilege('anon', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), FALSE,
  'anon cannot execute the adjust RPC');
SELECT is(has_function_privilege('authenticated', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), TRUE,
  'authenticated can execute the adjust RPC');
SELECT is(has_function_privilege('service_role', 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)', 'EXECUTE'), TRUE,
  'service_role can execute the adjust RPC');
SELECT is((SELECT prosecdef FROM pg_proc WHERE oid = 'public.adjust_synced_item_quantity(uuid,integer,text,uuid)'::regprocedure), TRUE,
  'adjust RPC is security definer');
SELECT has_column('public', 'shopify_outbox', 'request_id', 'the queue has a request_id column');
SELECT col_type_is('public', 'shopify_outbox', 'request_id', 'uuid', 'request_id is a uuid');
SELECT col_is_null('public', 'shopify_outbox', 'request_id', 'request_id is nullable');
SELECT ok((SELECT indisunique FROM pg_index WHERE indexrelid = 'public.shopify_outbox_request_id_key'::regclass),
  'request_id has a unique index');
SELECT ok((SELECT pg_get_expr(indpred, indrelid) FROM pg_index WHERE indexrelid = 'public.shopify_outbox_request_id_key'::regclass)
            ILIKE '%request_id IS NOT NULL%', 'the unique index is partial (request_id IS NOT NULL)');

-- ---------------------------------------------------------------------------
-- First call applies and stamps the queue row.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);

SELECT is(public.adjust_synced_item_quantity(:'item_a'::uuid, 12, 'manual_edit', :'req1'::uuid),
  '{"quantity": 22, "replayed": false}'::jsonb, 'first call applies the change and says it was not a replay');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'::uuid), 22, 'the count really went up by 12');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_a'::uuid), 1, 'one queue row');
SELECT is((SELECT request_id FROM public.shopify_outbox WHERE item_id = :'item_a'::uuid), :'req1'::uuid,
  'the queue row carries the request id');
SELECT is((SELECT delta FROM public.shopify_outbox WHERE item_id = :'item_a'::uuid), 12, 'the queue row carries the delta');
SELECT is(current_setting('ravenpos.quantity_request_id', true), '', 'request id setting cleared after the RPC');
SELECT is(current_setting('ravenpos.quantity_reason', true), '', 'reason setting cleared after the RPC');

-- ---------------------------------------------------------------------------
-- The same request again (the response was lost, staff pressed Save again): nothing changes.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_a'::uuid, 12, 'manual_edit', :'req1'::uuid),
  '{"quantity": 22, "replayed": true}'::jsonb, 'a retry with the same request id is a replay');
SELECT is(public.adjust_synced_item_quantity(:'item_a'::uuid, 12, 'bulk_edit', :'req1'::uuid),
  '{"quantity": 22, "replayed": true}'::jsonb, 'a replay does not depend on the reason');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'::uuid), 22, 'the count did not move on replay');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_a'::uuid), 1, 'no second queue row');

-- A new change (new id) applies; a later replay of the first id reports the CURRENT count.
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_a'::uuid, -2, 'scan_inventory', :'req2'::uuid),
  '{"quantity": 20, "replayed": false}'::jsonb, 'a new request id applies');
SELECT is(public.adjust_synced_item_quantity(:'item_a'::uuid, 12, 'manual_edit', :'req1'::uuid),
  '{"quantity": 20, "replayed": true}'::jsonb, 'a replay returns the item''s current count');
RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'item_a'::uuid), 2, 'two queue rows, one per request');

-- ---------------------------------------------------------------------------
-- Misuse: reused id for another change, missing id.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE idem_before AS
SELECT (SELECT quantity FROM public.items WHERE id = :'item_a'::uuid) AS qty_a,
       (SELECT quantity FROM public.items WHERE id = :'item_b'::uuid) AS qty_b,
       (SELECT COUNT(*)::int FROM public.shopify_outbox) AS rows;
SET LOCAL ROLE authenticated;
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 5, 'manual_edit', %L)$$, :'item_a', :'req1'),
  '22023', 'Request id reused for a different change', 'same id with a different delta is refused');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 12, 'manual_edit', %L)$$, :'item_b', :'req1'),
  '22023', 'Request id reused for a different change', 'same id for a different item is refused');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', NULL)$$, :'item_a'),
  '22023', 'A request id is required', 'a NULL request id is refused');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'sale', %L)$$, :'item_a', :'req3'),
  '22023', NULL, 'the reason check still comes first');
-- Someone not allowed to adjust the item learns nothing about an existing request id.
SELECT set_config('request.jwt.claim.sub', :'vendor_id', TRUE);
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 12, 'manual_edit', %L)$$, :'item_a', :'req1'),
  'P0001', 'Not allowed', 'a caller without access gets Not allowed, not a replay');
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_a'::uuid), (SELECT qty_a FROM idem_before), 'refusals left item A alone');
SELECT is((SELECT quantity FROM public.items WHERE id = :'item_b'::uuid), (SELECT qty_b FROM idem_before), 'refusals left item B alone');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), (SELECT rows FROM idem_before), 'refusals queued nothing');

-- ---------------------------------------------------------------------------
-- A replay is answered even after the item's sync was switched off (the change did happen).
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_b'::uuid, 3, 'refund_restock', :'req3'::uuid),
  '{"quantity": 8, "replayed": false}'::jsonb, 'item B restocked by 3');
RESET ROLE;
UPDATE public.items SET sync_enabled = FALSE WHERE id = :'item_b'::uuid;
SET LOCAL ROLE authenticated;
SELECT is(public.adjust_synced_item_quantity(:'item_b'::uuid, 3, 'refund_restock', :'req3'::uuid),
  '{"quantity": 8, "replayed": true}'::jsonb, 'the replay is still recognised after sync was switched off');
SELECT throws_ok(format($$SELECT public.adjust_synced_item_quantity(%L, 3, 'refund_restock', gen_random_uuid())$$, :'item_b'),
  'P0001', 'Item is not synced with Shopify', 'a new request for the unsynced item is still refused');
RESET ROLE;

-- Rows without a request id (sales, reversals, resends) are unaffected by the unique index.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta, reason)
VALUES (:'item_a', 'inv-IDEM-A', 1, 'reversal'), (:'item_a', 'inv-IDEM-A', 1, 'reversal');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE request_id IS NULL AND item_id = :'item_a'::uuid), 2,
  'many rows may have no request id');

SELECT * FROM finish();
ROLLBACK;
