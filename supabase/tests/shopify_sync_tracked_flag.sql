-- items.shopify_tracked, shopify_set_tracked_flags and the public read rules
-- (migration 20261210135000). A synced item that Shopify does not track stays visible to the
-- public at zero or below; nothing changes for any other item. Synthetic, rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set other 'cb000000-0000-0000-0000-000000000001'
\set admin_id 'cb000000-0000-0000-0000-000000000021'
\set guard_msg 'Shopify sync fields can only be changed by the sync'

DELETE FROM public.shopify_outbox;
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
VALUES ('shoptest', 'loc-1', :'aly', TRUE);
INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active)
VALUES (:'other', 'SHOPTEST-TRK-OTHER', 'Shopify Tracked Other Vendor', 0.60, TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO auth.users (id) VALUES (:'admin_id');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_id', 'admin-shopify-trk@example.test', 'admin', NULL, NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- t1 synced, count below zero          -> Shopify does not track it: must stay visible
-- t2 synced, count zero                -> Shopify tracks it: hidden, as before
-- t3 synced, count above zero          -> visible either way
-- t4 linked but sync off, count zero   -> hidden whatever the flag says
-- t5 synced, count zero, NOT listed    -> hidden whatever the flag says
-- t6 not linked at all, count zero     -> hidden, never gets a flag
-- o1 another vendor's item carrying old sync flags and a link, count zero -> hidden, never gets a flag
-- o2 another vendor's ordinary item, count 3 -> visible, as before
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, is_listed, sync_enabled, shopify_inventory_item_id) VALUES
  ('cb000000-0000-0000-0000-0000000000a1', :'aly', 'SHOPTEST-TRK-1', 'Trk untracked negative', 10, -5, TRUE, TRUE, 'inv-TRK-1'),
  ('cb000000-0000-0000-0000-0000000000a2', :'aly', 'SHOPTEST-TRK-2', 'Trk tracked zero', 10, 0, TRUE, TRUE, 'inv-TRK-2'),
  ('cb000000-0000-0000-0000-0000000000a3', :'aly', 'SHOPTEST-TRK-3', 'Trk untracked positive', 10, 4, TRUE, TRUE, 'inv-TRK-3'),
  ('cb000000-0000-0000-0000-0000000000a4', :'aly', 'SHOPTEST-TRK-4', 'Trk linked sync off', 10, 0, TRUE, FALSE, 'inv-TRK-4'),
  ('cb000000-0000-0000-0000-0000000000a5', :'aly', 'SHOPTEST-TRK-5', 'Trk unlisted', 10, 0, FALSE, TRUE, 'inv-TRK-5'),
  ('cb000000-0000-0000-0000-0000000000a6', :'aly', 'SHOPTEST-TRK-6', 'Trk not linked', 10, 0, TRUE, FALSE, NULL);
-- The old-flag row is written with the guards off, the way such rows came to exist before the guards did.
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, is_listed, sync_enabled, shopify_inventory_item_id) VALUES
  ('cb000000-0000-0000-0000-0000000000b1', :'other', 'SHOPTEST-TRK-O1', 'Trk other legacy', 10, 0, TRUE, TRUE, 'inv-TRK-O1');
ALTER TABLE public.items ENABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, is_listed) VALUES
  ('cb000000-0000-0000-0000-0000000000b2', :'other', 'SHOPTEST-TRK-O2', 'Trk other plain', 10, 3, TRUE);

CREATE TEMP TABLE trk_before AS
  SELECT id, quantity, sync_enabled, shopify_inventory_item_id, shopify_available, consignor_id
  FROM public.items WHERE sku LIKE 'SHOPTEST-TRK-%';
GRANT SELECT ON trk_before TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- The column and the function
-- ---------------------------------------------------------------------------
SELECT has_column('public', 'items', 'shopify_tracked', 'items.shopify_tracked exists');
SELECT col_type_is('public', 'items', 'shopify_tracked', 'boolean', 'it is a boolean');
SELECT col_is_null('public', 'items', 'shopify_tracked', 'it may be NULL (not linked)');
SELECT is((SELECT COUNT(*)::int FROM public.items WHERE sku LIKE 'SHOPTEST-TRK-%' AND shopify_tracked IS NOT NULL), 0,
  'new items start with no flag');

SELECT has_function('public', 'shopify_set_tracked_flags', ARRAY['jsonb'], 'shopify_set_tracked_flags(jsonb) exists');
SELECT is(has_function_privilege('anon', 'public.shopify_set_tracked_flags(jsonb)', 'EXECUTE'), FALSE, 'anon cannot call it');
SELECT is(has_function_privilege('authenticated', 'public.shopify_set_tracked_flags(jsonb)', 'EXECUTE'), FALSE, 'authenticated cannot call it');
SELECT is(has_function_privilege('service_role', 'public.shopify_set_tracked_flags(jsonb)', 'EXECUTE'), TRUE, 'the service role can');

-- ---------------------------------------------------------------------------
-- Before any flag: the public sees exactly what it saw before
-- ---------------------------------------------------------------------------
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.role', 'anon', TRUE);
SELECT is((SELECT array_agg(sku::text ORDER BY sku) FROM public.items WHERE sku LIKE 'SHOPTEST-TRK-%'),
  ARRAY['SHOPTEST-TRK-3', 'SHOPTEST-TRK-O2'], 'no flags yet: the public sees only items with a count above zero');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Recording the flags
-- ---------------------------------------------------------------------------
SET LOCAL ROLE service_role;
SELECT is(public.shopify_set_tracked_flags('[
    {"inventory_item_id": "inv-TRK-1", "tracked": false},
    {"inventory_item_id": "inv-TRK-2", "tracked": true},
    {"inventory_item_id": "inv-TRK-3", "tracked": false},
    {"inventory_item_id": "inv-TRK-4", "tracked": false},
    {"inventory_item_id": "inv-TRK-5", "tracked": false},
    {"inventory_item_id": "inv-TRK-O1", "tracked": false},
    {"inventory_item_id": "inv-NOT-LINKED", "tracked": false},
    {"inventory_item_id": "inv-TRK-2"},
    {"tracked": false},
    {"inventory_item_id": "", "tracked": false},
    {"inventory_item_id": "inv-TRK-1", "tracked": "no"},
    "junk"
  ]'::jsonb), 5, 'five linked Alywillow items got a flag; unknown, incomplete and other-vendor entries are ignored');
SELECT is(public.shopify_set_tracked_flags('[
    {"inventory_item_id": "inv-TRK-1", "tracked": false},
    {"inventory_item_id": "inv-TRK-2", "tracked": true}
  ]'::jsonb), 0, 'the same flags again change nothing');
SELECT is(public.shopify_set_tracked_flags('[]'::jsonb), 0, 'an empty list changes nothing');
SELECT throws_ok($$SELECT public.shopify_set_tracked_flags(NULL)$$, '22023', 'p_flags must be a JSON array', 'NULL is refused');
SELECT throws_ok($$SELECT public.shopify_set_tracked_flags('{"a": 1}'::jsonb)$$, '22023', 'p_flags must be a JSON array', 'a non-array is refused');
RESET ROLE;

SELECT is((SELECT array_agg((sku || '=' || shopify_tracked::text)::text ORDER BY sku) FROM public.items WHERE sku LIKE 'SHOPTEST-TRK-%' AND shopify_tracked IS NOT NULL),
  ARRAY['SHOPTEST-TRK-1=false', 'SHOPTEST-TRK-2=true', 'SHOPTEST-TRK-3=false', 'SHOPTEST-TRK-4=false', 'SHOPTEST-TRK-5=false'],
  'the flags are what Shopify said; the unlinked item and both other-vendor items have none');
SELECT is((SELECT COUNT(*)::int FROM public.items i JOIN trk_before b USING (id)
           WHERE i.quantity IS DISTINCT FROM b.quantity OR i.sync_enabled IS DISTINCT FROM b.sync_enabled
              OR i.shopify_inventory_item_id IS DISTINCT FROM b.shopify_inventory_item_id
              OR i.shopify_available IS DISTINCT FROM b.shopify_available OR i.consignor_id IS DISTINCT FROM b.consignor_id), 0,
  'no count, link, sync switch or vendor changed');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 0, 'nothing was queued for Shopify');

-- ---------------------------------------------------------------------------
-- What the public sees now
-- ---------------------------------------------------------------------------
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.role', 'anon', TRUE);
SELECT is((SELECT array_agg(sku::text ORDER BY sku) FROM public.items WHERE sku LIKE 'SHOPTEST-TRK-%'),
  ARRAY['SHOPTEST-TRK-1', 'SHOPTEST-TRK-3', 'SHOPTEST-TRK-O2'],
  'the public now also sees the synced item Shopify does not track, although its count is below zero; nothing else changed');
-- The filter the public pages send.
SELECT is((SELECT array_agg(sku::text ORDER BY sku) FROM public.items
           WHERE sku LIKE 'SHOPTEST-TRK-%' AND is_listed AND (quantity > 0 OR (sync_enabled IS TRUE AND shopify_tracked IS FALSE))),
  ARRAY['SHOPTEST-TRK-1', 'SHOPTEST-TRK-3', 'SHOPTEST-TRK-O2'], 'the public pages'' own filter returns the same three');
RESET ROLE;

-- A signed-in visitor who is not an admin, a vendor or an employee is under the same rule.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'cb000000-0000-0000-0000-0000000000ff', TRUE);
SELECT is((SELECT array_agg(sku::text ORDER BY sku) FROM public.items WHERE sku LIKE 'SHOPTEST-TRK-%'),
  ARRAY['SHOPTEST-TRK-1', 'SHOPTEST-TRK-3', 'SHOPTEST-TRK-O2'], 'a signed-in visitor sees the same three');
RESET ROLE;

-- Shopify starts tracking the item: it follows the normal rule again.
SET LOCAL ROLE service_role;
SELECT is(public.shopify_set_tracked_flags('[{"inventory_item_id": "inv-TRK-1", "tracked": true}]'::jsonb), 1, 'tracking turned on in Shopify: one flag flips');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.role', 'anon', TRUE);
SELECT is((SELECT array_agg(sku::text ORDER BY sku) FROM public.items WHERE sku LIKE 'SHOPTEST-TRK-%'),
  ARRAY['SHOPTEST-TRK-3', 'SHOPTEST-TRK-O2'], 'once Shopify tracks it, the item below zero is hidden again');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT is(public.shopify_set_tracked_flags('[{"inventory_item_id": "inv-TRK-1", "tracked": false}]'::jsonb), 1, 'and back');
RESET ROLE;

-- Every public read rule that filters on the count knows the flag.
SELECT is((SELECT COUNT(*)::int FROM pg_policy p
           WHERE p.polrelid = 'public.items'::regclass AND p.polcmd = 'r'
             AND pg_get_expr(p.polqual, p.polrelid) LIKE '%quantity > 0%'
             AND pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%shopify_tracked IS FALSE%'), 0,
  'no read rule on items still filters on the count alone');
SELECT is((SELECT COUNT(*)::int FROM pg_policy p
           WHERE p.polrelid = 'public.items'::regclass AND p.polcmd = 'r'
             AND pg_get_expr(p.polqual, p.polrelid) LIKE '%shopify_tracked%'
             AND pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%is_listed = true%'), 0,
  'every rewritten rule still requires the item to be listed');

-- ---------------------------------------------------------------------------
-- Nobody but the sync writes the flag
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', :'admin_id', TRUE);
SELECT throws_ok($$UPDATE public.items SET shopify_tracked = TRUE WHERE id = 'cb000000-0000-0000-0000-0000000000a1'$$, 'P0001', :'guard_msg',
  'an admin cannot change the flag on a synced item');
SELECT throws_ok($$UPDATE public.items SET shopify_tracked = FALSE WHERE id = 'cb000000-0000-0000-0000-0000000000a6'$$, 'P0001', :'guard_msg',
  'nor set it on an unlinked item');
SELECT throws_ok($$UPDATE public.items SET shopify_tracked = FALSE WHERE id = 'cb000000-0000-0000-0000-0000000000b2'$$, 'P0001', :'guard_msg',
  'nor on another vendor''s item');
SELECT throws_ok($$INSERT INTO public.items (consignor_id, sku, name, price, quantity, shopify_tracked)
                   VALUES ('3b8c16cc-b807-4c03-a9ed-de7bdb74ead8', 'SHOPTEST-TRK-NEW', 'Trk new', 1, 1, FALSE)$$, 'P0001', :'guard_msg',
  'nor insert an item with one');
SELECT lives_ok($$UPDATE public.items SET name = 'Trk renamed', shopify_tracked = FALSE WHERE id = 'cb000000-0000-0000-0000-0000000000a1'$$,
  'an edit that resends the unchanged flag goes through');
SELECT lives_ok($$UPDATE public.items SET name = 'Trk other renamed' WHERE id = 'cb000000-0000-0000-0000-0000000000b2'$$,
  'an ordinary edit of another vendor''s item goes through');
RESET ROLE;

SET LOCAL ROLE service_role;
SELECT throws_ok($$UPDATE public.items SET shopify_tracked = FALSE WHERE id = 'cb000000-0000-0000-0000-0000000000b2'$$, 'P0001', :'guard_msg',
  'even the service role cannot give another vendor''s item a flag');
SELECT throws_ok($$INSERT INTO public.items (consignor_id, sku, name, price, quantity, shopify_tracked)
                   VALUES ('cb000000-0000-0000-0000-000000000001', 'SHOPTEST-TRK-ONEW', 'Trk other new', 1, 1, FALSE)$$, 'P0001', :'guard_msg',
  'nor insert one for another vendor');
RESET ROLE;

-- An unlinked item moved to another vendor does not take a flag with it.
UPDATE public.items SET shopify_tracked = FALSE WHERE id = 'cb000000-0000-0000-0000-0000000000a6';
UPDATE public.items SET consignor_id = :'other' WHERE id = 'cb000000-0000-0000-0000-0000000000a6';
SELECT is((SELECT shopify_tracked FROM public.items WHERE id = 'cb000000-0000-0000-0000-0000000000a6'), NULL,
  'moving an item out of the synced vendor clears the flag');

SELECT * FROM finish();
ROLLBACK;
