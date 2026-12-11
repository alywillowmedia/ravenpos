-- Shopify sync schema foundation and the vendor link guard.
-- Everything is synthetic and rolled back. The real Alywillow consignor already
-- exists locally, so it is reused; test items hang off it with SHOPTEST- SKUs.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set other 'c1000000-0000-0000-0000-000000000002'
\set aly_item1 'c2000000-0000-0000-0000-000000000001'
\set aly_item2 'c2000000-0000-0000-0000-000000000002'
\set other_item 'c2000000-0000-0000-0000-000000000003'

INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active)
VALUES (:'other', 'SHOPTEST-OTHER', 'Shopify Test Other Vendor', 0.60, TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  (:'aly_item1', :'aly', 'SHOPTEST-A1', 'Shopify test A1', 10, 1),
  (:'aly_item2', :'aly', 'SHOPTEST-A2', 'Shopify test A2', 10, 1),
  (:'other_item', :'other', 'SHOPTEST-O1', 'Shopify test O1', 10, 1);

INSERT INTO auth.users (id) VALUES
  ('c3000000-0000-0000-0000-000000000001'),
  ('c3000000-0000-0000-0000-000000000002'),
  ('c3000000-0000-0000-0000-000000000003');

ALTER TABLE public.employees DISABLE TRIGGER USER;
INSERT INTO public.employees (id, name, pin_hash, pin_salt, hourly_rate, is_active) VALUES
  ('c4000000-0000-0000-0000-000000000001', 'Shopify Guard Employee', 'hash-1', 'salt-1', 20, TRUE);
ALTER TABLE public.employees ENABLE TRIGGER USER;

ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  ('c3000000-0000-0000-0000-000000000001', 'admin-shopify-guard@example.test', 'admin', NULL, NULL),
  ('c3000000-0000-0000-0000-000000000002', 'vendor-shopify-guard@example.test', 'vendor', :'aly', NULL),
  ('c3000000-0000-0000-0000-000000000003', 'employee-shopify-guard@example.test', 'employee', NULL, 'c4000000-0000-0000-0000-000000000001');
ALTER TABLE public.users ENABLE TRIGGER USER;

-- shopify_config: remove any rows, then check the vendor constraint.
DELETE FROM public.shopify_config;

SELECT throws_ok(
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
           VALUES ('shoptest', 'loc-1', %L, TRUE)$$, :'other'),
  '23514', NULL,
  'shopify_config rejects a consignor other than Alywillow'
);

SELECT lives_ok(
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
           VALUES ('shoptest', 'loc-1', %L, TRUE)$$, :'aly'),
  'shopify_config accepts Alywillow'
);

-- Store-name normaliser: trims, lower-cases, strips scheme, path and .myshopify.com.
SELECT is(public.shopify_normalize_store_name('Alywillow'), 'alywillow', 'normaliser lower-cases');
SELECT is(public.shopify_normalize_store_name(' alywillow.myshopify.com '), 'alywillow', 'normaliser trims and strips .myshopify.com');
SELECT is(public.shopify_normalize_store_name('https://alywillow.myshopify.com/'), 'alywillow', 'normaliser strips scheme and trailing slash');
SELECT is(public.shopify_normalize_store_name('HTTP://Alywillow.MyShopify.com/admin/x'), 'alywillow', 'normaliser strips scheme, path and domain');
SELECT is(public.shopify_normalize_store_name('alywillow'), 'alywillow', 'normaliser leaves a plain handle alone');
SELECT is(public.shopify_normalize_store_name('bad name!'), 'bad name!', 'normaliser returns a non-conforming name unchanged (the constraint decides)');
SELECT is(has_function_privilege('anon', 'public.shopify_normalize_store_name(text)', 'EXECUTE'), FALSE, 'anon cannot execute the normaliser');
SELECT is(has_function_privilege('authenticated', 'public.shopify_normalize_store_name(text)', 'EXECUTE'), FALSE, 'authenticated cannot execute the normaliser');
SELECT is(has_function_privilege('service_role', 'public.shopify_normalize_store_name(text)', 'EXECUTE'), TRUE, 'service_role can execute the normaliser');

-- The store-name constraint covers ACTIVE rows only (legacy inactive rows may keep odd names).
SELECT throws_ok(
  $$UPDATE public.shopify_config SET store_name = 'Bad Name' WHERE is_active$$,
  '23514', NULL,
  'an active config cannot be updated to an invalid store name'
);
SELECT lives_ok(
  $$UPDATE public.shopify_config SET store_name = 'good-shop-2' WHERE is_active$$,
  'an active config accepts a valid store name'
);
UPDATE public.shopify_config SET store_name = 'shoptest', is_active = FALSE WHERE is_active;
SELECT throws_ok(
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
           VALUES ('evil.example/x#', 'loc-1', %L, TRUE)$$, :'aly'),
  '23514', NULL,
  'an active config cannot be inserted with an invalid store name'
);
SELECT lives_ok(
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
           VALUES ('Https://Legacy.example/x', 'loc-9', %L, FALSE)$$, :'aly'),
  'an inactive legacy row with an odd store name is accepted'
);
SELECT lives_ok(
  $$UPDATE public.shopify_config SET location_name = 'renamed', sync_paused = TRUE WHERE store_name = 'Https://Legacy.example/x'$$,
  'another column of that inactive row can still be updated'
);
SELECT throws_ok(
  $$UPDATE public.shopify_config SET is_active = TRUE WHERE store_name = 'Https://Legacy.example/x'$$,
  '23514', NULL,
  'that row cannot be activated while its name is invalid'
);
DELETE FROM public.shopify_config WHERE store_name = 'Https://Legacy.example/x';
UPDATE public.shopify_config SET is_active = TRUE WHERE store_name = 'shoptest';

SELECT is(
  (SELECT sync_paused FROM public.shopify_config WHERE is_active),
  TRUE,
  'sync_paused defaults to true'
);

-- Link guard with an active config.
SELECT lives_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-1' WHERE id = %L$$, :'aly_item1'),
  'an Alywillow item can be linked'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-9' WHERE id = %L$$, :'other_item'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'another vendor''s item cannot be linked'
);
SELECT throws_ok(
  format($$UPDATE public.items SET sync_enabled = TRUE WHERE id = %L$$, :'other_item'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'sync_enabled cannot be turned on for another vendor''s item'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_product_id = 'prod-9' WHERE id = %L$$, :'other_item'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'a product id cannot be set on another vendor''s item'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_variant_id = 'var-9' WHERE id = %L$$, :'other_item'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'a variant id cannot be set on another vendor''s item'
);
SELECT throws_ok(
  format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_inventory_item_id)
           VALUES (%L, 'SHOPTEST-O2', 'Shopify test O2', 5, 'inv-10')$$, :'other'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'a linked item cannot be inserted for another vendor'
);
SELECT throws_ok(
  format($$UPDATE public.items SET consignor_id = %L WHERE id = %L$$, :'other', :'aly_item1'),
  'P0001', NULL,
  'consignor_id cannot change on a linked item'
);
SELECT throws_ok(
  format($$UPDATE public.items SET consignor_id = %L, shopify_inventory_item_id = NULL WHERE id = %L$$, :'other', :'aly_item1'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'consignor_id cannot change on a linked item even when the link is cleared in the same update'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-1' WHERE id = %L$$, :'aly_item2'),
  '23505', NULL,
  'the same inventory item id cannot link two items'
);
SELECT lives_ok(
  format($$UPDATE public.items SET name = 'Shopify test O1 renamed' WHERE id = %L$$, :'other_item'),
  'unlinked items of other vendors stay editable'
);

-- Every outcome the webhook handler or apply_shopify_inventory_level can store is allowed.
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-received', 'received')$$, 'webhook event outcome received is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-applied', 'applied')$$, 'webhook event outcome applied is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-stale', 'stale')$$, 'webhook event outcome stale is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-deferred', 'deferred')$$, 'webhook event outcome deferred is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-unknown_item', 'unknown_item')$$, 'webhook event outcome unknown_item is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-not_enabled', 'not_enabled')$$, 'webhook event outcome not_enabled is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-untracked', 'untracked')$$, 'webhook event outcome untracked is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-wrong_location', 'wrong_location')$$, 'webhook event outcome wrong_location is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-paused', 'paused')$$, 'webhook event outcome paused is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-ignored_topic', 'ignored_topic')$$, 'webhook event outcome ignored_topic is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-bad_payload', 'bad_payload')$$, 'webhook event outcome bad_payload is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-error', 'error')$$, 'webhook event outcome error is allowed');
SELECT throws_ok($$INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('outcome-bogus', 'bogus')$$, '23514', NULL, 'an unknown webhook event outcome is rejected');
DELETE FROM public.shopify_webhook_events WHERE webhook_id LIKE 'outcome-%';

-- Visibility and write access per role.
INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta)
VALUES (:'aly_item1', 'inv-1', -1);
INSERT INTO public.shopify_webhook_events (webhook_id, outcome) VALUES ('shoptest-wh-1', 'applied');
INSERT INTO public.shopify_sync_snapshots (id, batch_id, item_id, item_row)
VALUES (uuid_generate_v4(), uuid_generate_v4(), :'aly_item1', '{}'::jsonb);
INSERT INTO public.shopify_sync_alerts (kind) VALUES ('sync_paused');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);

SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);
SELECT is((SELECT COUNT(*)::int FROM public.shopify_config), 1, 'admin reads shopify_config');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox), 1, 'admin reads shopify_outbox');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_webhook_events), 1, 'admin reads shopify_webhook_events');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots), 1, 'admin reads shopify_sync_snapshots');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_alerts), 1, 'admin reads shopify_sync_alerts');

SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000002', TRUE);
SELECT is_empty($$SELECT * FROM public.shopify_config$$, 'vendor sees no shopify_config');
SELECT is_empty($$SELECT * FROM public.shopify_outbox$$, 'vendor sees no shopify_outbox');
SELECT is_empty($$SELECT * FROM public.shopify_webhook_events$$, 'vendor sees no shopify_webhook_events');
SELECT is_empty($$SELECT * FROM public.shopify_sync_snapshots$$, 'vendor sees no shopify_sync_snapshots');
SELECT is_empty($$SELECT * FROM public.shopify_sync_alerts$$, 'vendor sees no shopify_sync_alerts');
SELECT lives_ok(
  format($$UPDATE public.items SET name = 'Shopify test A1 by vendor' WHERE id = %L$$, :'aly_item1'),
  'a vendor can edit their linked item (guard reads config as definer)'
);
SELECT is(
  (SELECT name FROM public.items WHERE id = :'aly_item1'::uuid),
  'Shopify test A1 by vendor',
  'the vendor edit took effect'
);

SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000003', TRUE);
SELECT is_empty($$SELECT * FROM public.shopify_config$$, 'employee sees no shopify_config');
SELECT is_empty($$SELECT * FROM public.shopify_outbox$$, 'employee sees no shopify_outbox');
SELECT is_empty(
  $$WITH u AS (UPDATE public.shopify_config SET sync_paused = FALSE RETURNING id) SELECT * FROM u$$,
  'employee cannot update shopify_config'
);
SELECT throws_ok(
  $$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('sync_paused')$$,
  '42501', NULL,
  'employee cannot write shopify_sync_alerts'
);

RESET ROLE;
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), TRUE, 'sync_paused untouched by the employee');

-- No active config: nothing can be linked.
UPDATE public.shopify_config SET is_active = FALSE;
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-2' WHERE id = %L$$, :'aly_item2'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'no active config: linking an Alywillow item is refused'
);
SELECT throws_ok(
  format($$UPDATE public.items SET sync_enabled = TRUE WHERE id = %L$$, :'aly_item2'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'no active config: sync_enabled is refused'
);

-- Ordinary edits to an already-linked item must pass regardless of config state.
SELECT lives_ok(
  format($$UPDATE public.items SET quantity = quantity - 1 WHERE id = %L$$, :'aly_item1'),
  'inactive config: an ordinary update to a linked item still works'
);
DELETE FROM public.shopify_config;
SELECT lives_ok(
  format($$UPDATE public.items SET quantity = quantity + 1, price = 12 WHERE id = %L$$, :'aly_item1'),
  'deleted config: an ordinary update to a linked item still works'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-3' WHERE id = %L$$, :'aly_item2'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'deleted config: newly linking an item is still refused'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-4' WHERE id = %L$$, :'aly_item1'),
  'P0001', 'Shopify sync is limited to the configured vendor',
  'deleted config: changing an existing link is refused'
);

-- Alert kinds and the emailed flag.
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('sync_paused')$$, 'alert kind sync_paused is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('outbox_failed')$$, 'alert kind outbox_failed is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('outbox_needs_review')$$, 'alert kind outbox_needs_review is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('webhook_recreated')$$, 'alert kind webhook_recreated is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('scope_check_failed')$$, 'alert kind scope_check_failed is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('variant_missing')$$, 'alert kind variant_missing is allowed');
SELECT lives_ok($$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('reconcile_failed')$$, 'alert kind reconcile_failed is allowed');
SELECT throws_ok($$INSERT INTO public.shopify_sync_alerts (kind) VALUES ('bogus_kind')$$, '23514', NULL, 'an unknown alert kind is rejected');
SELECT is((SELECT emailed FROM public.shopify_sync_alerts WHERE kind = 'reconcile_failed'), FALSE, 'emailed defaults to false');
DELETE FROM public.shopify_sync_alerts WHERE kind IN ('sync_paused', 'outbox_failed', 'outbox_needs_review',
  'webhook_recreated', 'scope_check_failed', 'variant_missing', 'reconcile_failed')
  AND detail = '{}'::jsonb;

-- Index behind the recent-delivery check in apply_shopify_inventory_level.
SELECT has_index('public', 'shopify_outbox', 'shopify_outbox_recent_sent_idx', 'recent-delivery index exists');

-- The cron scheduling function: owner only, and a no-op (not an error) where nothing is configured.
SELECT has_function('public', 'shopify_sync_schedule_jobs', ARRAY[]::text[], 'schedule function exists');
SELECT is(has_function_privilege('anon', 'public.shopify_sync_schedule_jobs()', 'EXECUTE'), FALSE, 'anon cannot run the scheduler');
SELECT is(has_function_privilege('authenticated', 'public.shopify_sync_schedule_jobs()', 'EXECUTE'), FALSE, 'authenticated cannot run the scheduler');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_schedule_jobs()', 'EXECUTE'), FALSE, 'service_role cannot run the scheduler');
SELECT set_config('app.settings.shopify_sync_cron_secret', '', TRUE);
SELECT matches(public.shopify_sync_schedule_jobs(), '^skipped: ', 'scheduler skips (does not raise) when settings are unset');
DO $$
DECLARE
  n integer := 0;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    EXECUTE $q$SELECT count(*)::integer FROM cron.job WHERE jobname LIKE 'shopify-%'$q$ INTO n;
  END IF;
  PERFORM set_config('test.shopify_cron_jobs', n::text, true);
END $$;
SELECT is(current_setting('test.shopify_cron_jobs')::integer, 0, 'cron: no shopify-* jobs where the settings are unset');

-- ---------------------------------------------------------------------------
-- Task 10b: legacy Shopify state on another vendor's items is inert.
-- ---------------------------------------------------------------------------
\set legacy_item 'c2000000-0000-0000-0000-000000000010'
\set aly_item3 'c2000000-0000-0000-0000-000000000011'

-- The synced-item definition has one home.
SELECT has_function('public', 'shopify_sync_consignor_id', ARRAY[]::text[], 'shopify_sync_consignor_id exists');
SELECT is(public.shopify_sync_consignor_id(), :'aly'::uuid, 'shopify_sync_consignor_id returns the Alywillow id');
SELECT is((SELECT provolatile::text FROM pg_proc WHERE oid = 'public.shopify_sync_consignor_id()'::regprocedure), 'i',
  'shopify_sync_consignor_id is IMMUTABLE');
SELECT lives_ok(
  $$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
    VALUES ('shoptest-fn', 'loc-fn', public.shopify_sync_consignor_id(), FALSE)$$,
  'the function value satisfies the shopify_config CHECK'
);
SELECT is(has_function_privilege('public', 'public.shopify_sync_consignor_id()', 'EXECUTE'), FALSE, 'PUBLIC has no implicit EXECUTE on shopify_sync_consignor_id');
SELECT is(has_function_privilege('authenticated', 'public.shopify_sync_consignor_id()', 'EXECUTE'), TRUE, 'authenticated can execute shopify_sync_consignor_id');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_consignor_id()', 'EXECUTE'), TRUE, 'service_role can execute shopify_sync_consignor_id');

-- The unique index covers the sync consignor only.
SELECT matches(
  (SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'items_shopify_inventory_item_id_key'),
  '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8',
  'the inventory item unique index is restricted to the sync consignor'
);

-- Legacy shape: another vendor's item flagged by the retired sync (guards bypassed to seed).
-- An active config is needed for the link checks below; the earlier block left none.
DELETE FROM public.shopify_config;
INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active)
VALUES ('shoptest', 'loc-1', :'aly', TRUE);
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
                          shopify_product_id, shopify_variant_id, shopify_inventory_item_id)
VALUES (:'legacy_item', :'other', 'SHOPTEST-L1', 'Legacy flagged', 10, 5, TRUE, 'lprod', 'lvar', 'inv-legacy');
ALTER TABLE public.items ENABLE TRIGGER USER;

-- An Alywillow item may link the very inventory item id the legacy row holds.
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity)
VALUES (:'aly_item3', :'aly', 'SHOPTEST-A3', 'Shopify test A3', 10, 1);
SELECT lives_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-legacy' WHERE id = %L$$, :'aly_item3'),
  'an Alywillow item can link the same inventory item id as a legacy row of another vendor'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-legacy' WHERE id = %L$$, :'aly_item2'),
  '23505', NULL,
  'two Alywillow items still cannot share an inventory item id'
);
UPDATE public.items SET shopify_inventory_item_id = NULL WHERE id = :'aly_item3';

-- Ordinary client edits of the legacy row (sync columns unchanged) work.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);
SELECT lives_ok(
  format($$UPDATE public.items SET name = 'Legacy renamed', price = 11 WHERE id = %L$$, :'legacy_item'),
  'link guard / sync fields guard: a name and price edit of a legacy-flagged item succeeds'
);
SELECT lives_ok(
  format($$UPDATE public.items SET quantity = 4 WHERE id = %L$$, :'legacy_item'),
  'link guard / sync fields guard: a quantity edit of a legacy-flagged item succeeds'
);
SELECT lives_ok(
  format($$UPDATE public.items SET name = 'Legacy again', quantity = 4, sync_enabled = TRUE,
             shopify_inventory_item_id = 'inv-legacy' WHERE id = %L$$, :'legacy_item'),
  'a client form that resends unchanged sync columns of a legacy-flagged item succeeds'
);

-- Status counts exclude the legacy row.
SELECT is(((public.shopify_sync_status())->>'linked')::int,
  (SELECT COUNT(*)::int FROM public.items WHERE consignor_id = :'aly' AND shopify_inventory_item_id IS NOT NULL),
  'shopify_sync_status linked excludes the legacy row');
SELECT is(((public.shopify_sync_status())->>'enabled')::int,
  (SELECT COUNT(*)::int FROM public.items WHERE consignor_id = :'aly' AND sync_enabled IS TRUE),
  'shopify_sync_status enabled excludes the legacy row');
RESET ROLE;

SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'legacy_item'::uuid), 0,
  'client edits of a legacy-flagged item queued nothing');
SELECT is(public.shopify_linked_item_count(),
  (SELECT COUNT(*)::int FROM public.items WHERE consignor_id = :'aly' AND sync_enabled IS TRUE AND shopify_inventory_item_id IS NOT NULL),
  'shopify_linked_item_count excludes the legacy row');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_reconcile_candidates(
    '[{"inventory_item_id":"inv-legacy","available":99}]'::jsonb) WHERE item_id = :'legacy_item'::uuid), 0,
  'shopify_reconcile_candidates excludes the legacy row');
SELECT is(public.apply_shopify_inventory_level('inv-legacy', 99, now(), 'webhook')->>'outcome', 'unknown_item',
  'apply_shopify_inventory_level reports unknown_item for a legacy row''s inventory id');
SELECT is((SELECT quantity FROM public.items WHERE id = :'legacy_item'::uuid), 4,
  'apply_shopify_inventory_level left the legacy row''s quantity alone');

-- Snapshot covers the sync consignor only.
SELECT is((SELECT COUNT(*)::int FROM public.shopify_sync_snapshots
           WHERE batch_id = public.snapshot_shopify_sync('[]'::jsonb) AND item_id = :'legacy_item'::uuid), 0,
  'snapshot_shopify_sync does not include the legacy row');

-- Restore does not treat a legacy row as a conflicting holder of an id.
UPDATE public.items SET shopify_inventory_item_id = 'inv-restore-x', shopify_variant_id = 'var-restore-x',
  shopify_product_id = 'prod-restore-x'
WHERE id = :'aly_item3';
CREATE TEMP TABLE shoptest_batch AS SELECT public.snapshot_shopify_sync('[]'::jsonb) AS batch_id;
UPDATE public.items SET shopify_inventory_item_id = NULL, shopify_variant_id = NULL, shopify_product_id = NULL
WHERE id = :'aly_item3';
ALTER TABLE public.items DISABLE TRIGGER USER;
UPDATE public.items SET shopify_inventory_item_id = 'inv-restore-x', shopify_variant_id = 'var-restore-x'
WHERE id = :'legacy_item';
ALTER TABLE public.items ENABLE TRIGGER USER;
SELECT lives_ok(
  $$SELECT public.restore_shopify_sync_snapshot((SELECT batch_id FROM shoptest_batch), FALSE)$$,
  'restore is not blocked by a legacy row holding the same ids'
);
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'legacy_item'::uuid), 'inv-restore-x',
  'restore left the legacy row''s ids as they were');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'legacy_item'::uuid), TRUE, 'legacy flags are untouched');

-- ---------------------------------------------------------------------------
-- Task 10b fix round 1.
-- ---------------------------------------------------------------------------
\set other_b 'c1000000-0000-0000-0000-000000000003'
\set leg2 'c2000000-0000-0000-0000-000000000020'
\set leg3 'c2000000-0000-0000-0000-000000000021'
\set plain_other 'c2000000-0000-0000-0000-000000000022'
\set leg4 'c2000000-0000-0000-0000-000000000023'

INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active)
VALUES (:'other_b', 'SHOPTEST-OTHERB', 'Shopify Test Other Vendor B', 0.60, TRUE);
INSERT INTO auth.users (id) VALUES ('c3000000-0000-0000-0000-000000000004');
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  ('c3000000-0000-0000-0000-000000000004', 'othervendor-shopify-guard@example.test', 'vendor', :'other', NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;

-- Privileges: every client role needs EXECUTE (the item triggers are not SECURITY DEFINER).
SELECT is(has_function_privilege('anon', 'public.shopify_sync_consignor_id()', 'EXECUTE'), TRUE, 'anon can execute shopify_sync_consignor_id');
SELECT is(has_function_privilege('authenticated', 'public.shopify_sync_consignor_id()', 'EXECUTE'), TRUE, 'authenticated can execute shopify_sync_consignor_id (fix round)');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_consignor_id()', 'EXECUTE'), TRUE, 'service_role can execute shopify_sync_consignor_id (fix round)');
SELECT is((SELECT proconfig::text FROM pg_proc WHERE oid = 'public.shopify_sync_consignor_id()'::regprocedure),
  '{"search_path=\"\""}', 'shopify_sync_consignor_id pins an empty search_path');

-- anon update of a plain item: the item triggers must plan and run without a permission error.
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity)
VALUES (:'plain_other', :'other', 'SHOPTEST-P1', 'Plain other', 10, 1);
DISCARD PLANS;
SET LOCAL ROLE anon;
SELECT lives_ok(
  format($$UPDATE public.items SET name = 'Plain other anon' WHERE id = %L$$, :'plain_other'),
  'anon update of an unsynced item is not rejected by the guards (no permission error)'
);
RESET ROLE;

-- Seed legacy-flagged rows of other vendors.
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled,
                          shopify_product_id, shopify_variant_id, shopify_inventory_item_id) VALUES
  (:'leg2', :'other', 'SHOPTEST-L2', 'Legacy 2', 10, 5, TRUE, 'p2', 'v2', 'inv-l2'),
  (:'leg3', :'other', 'SHOPTEST-L3', 'Legacy 3', 10, 5, TRUE, 'p3', 'v3', 'inv-l3'),
  (:'leg4', :'other', 'SHOPTEST-L4', 'Legacy 4', 10, 5, TRUE, 'p4', 'v4', 'inv-l4');
ALTER TABLE public.items ENABLE TRIGGER USER;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);

SELECT lives_ok(
  format($$UPDATE public.items SET consignor_id = %L WHERE id = %L$$, :'other_b', :'leg2'),
  'a legacy-flagged item can move from one non-sync vendor to another'
);
SELECT lives_ok(
  format($$UPDATE public.items SET sync_enabled = FALSE WHERE id = %L$$, :'leg2'),
  'clearing sync_enabled alone on a legacy-flagged item succeeds (client role)'
);
SELECT lives_ok(
  format($$UPDATE public.items SET sync_enabled = FALSE, shopify_product_id = NULL, shopify_variant_id = NULL,
             shopify_inventory_item_id = NULL WHERE id = %L$$, :'leg3'),
  'clearing all four sync columns of a legacy-flagged item succeeds (client role)'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_inventory_item_id = 'inv-new' WHERE id = %L$$, :'leg2'),
  'P0001', NULL, 'setting a new shopify id on a legacy item is refused'
);
SELECT throws_ok(
  format($$UPDATE public.items SET shopify_product_id = 'p-changed' WHERE id = %L$$, :'leg4'),
  'P0001', NULL, 'changing a shopify id of a legacy item to another value is refused'
);
SELECT throws_ok(
  format($$UPDATE public.items SET sync_enabled = TRUE WHERE id = %L$$, :'plain_other'),
  'P0001', 'Shopify sync is limited to the configured vendor', 'enabling sync on a plain other-vendor item is refused'
);
SELECT throws_ok(
  format($$UPDATE public.items SET consignor_id = %L WHERE id = %L$$, :'aly', :'leg4'),
  'P0001', 'Shopify sync is limited to the configured vendor', 'moving a legacy-flagged item INTO the sync consignor is refused'
);
SELECT throws_ok(
  format($$UPDATE public.items SET consignor_id = %L WHERE id = %L$$, :'other', :'aly_item3'),
  'P0001', NULL, 'moving an enabled/linked sync-consignor item out is still refused'
);
SELECT throws_ok(
  format($$UPDATE public.items SET sync_enabled = TRUE WHERE id = %L$$, :'aly_item2'),
  'P0001', 'Shopify sync fields can only be changed by the sync', 'a client role still cannot change sync columns of a sync-consignor item'
);
RESET ROLE;

-- A cleared item may move into the sync consignor.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);
SELECT lives_ok(
  format($$UPDATE public.items SET sync_enabled = FALSE, shopify_product_id = NULL, shopify_variant_id = NULL,
             shopify_inventory_item_id = NULL WHERE id = %L$$, :'leg4'),
  'legacy flags can be cleared before a move');
SELECT lives_ok(
  format($$UPDATE public.items SET consignor_id = %L WHERE id = %L$$, :'aly', :'leg4'),
  'after clearing, the item can move into the sync consignor'
);
RESET ROLE;
SELECT is((SELECT consignor_id FROM public.items WHERE id = :'leg2'::uuid), :'other_b'::uuid, 'the moved legacy item changed vendor');
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'leg2'::uuid), FALSE, 'leg2 sync_enabled is cleared');
SELECT is((SELECT shopify_inventory_item_id FROM public.items WHERE id = :'leg2'::uuid), 'inv-l2', 'leg2 ids survived (only sync_enabled was cleared)');

-- Moves between non-sync vendors keep the flags (checked on a fresh row).
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id)
VALUES ('c2000000-0000-0000-0000-000000000024', :'other', 'SHOPTEST-L5', 'Legacy 5', 10, 5, TRUE, 'inv-l5');
ALTER TABLE public.items ENABLE TRIGGER USER;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);
SELECT lives_ok(
  format($$UPDATE public.items SET consignor_id = %L WHERE id = 'c2000000-0000-0000-0000-000000000024'$$, :'other_b'),
  'moving a flagged item between non-sync vendors succeeds');
RESET ROLE;
SELECT is((SELECT sync_enabled AND shopify_inventory_item_id = 'inv-l5' FROM public.items WHERE id = 'c2000000-0000-0000-0000-000000000024'), TRUE,
  'the move kept the flags');

-- service_role may clear too.
SET LOCAL ROLE service_role;
SELECT lives_ok(
  $$UPDATE public.items SET sync_enabled = FALSE WHERE id = 'c2000000-0000-0000-0000-000000000024'$$,
  'service_role clearing sync_enabled alone succeeds');
RESET ROLE;

-- A vendor can still change the quantity of their own legacy-flagged item; re-read after edits.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000004', TRUE);
SELECT lives_ok(
  format($$UPDATE public.items SET quantity = 2 WHERE id = %L$$, :'legacy_item'),
  'the owning vendor can change the quantity of their legacy-flagged item');
SELECT lives_ok(
  format($$UPDATE public.items SET name = 'Legacy vendor renamed', price = 13 WHERE id = %L$$, :'legacy_item'),
  'the owning vendor can edit name and price of their legacy-flagged item');
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'legacy_item'::uuid), 2, 'vendor quantity change took effect');
SELECT is((SELECT name || '/' || price::text FROM public.items WHERE id = :'legacy_item'::uuid), 'Legacy vendor renamed/13.00',
  'vendor name and price edit took effect');
SELECT is((SELECT COUNT(*)::int FROM public.shopify_outbox WHERE item_id = :'legacy_item'::uuid), 0,
  'vendor edits of the legacy item queued nothing');

-- No function in the feature carries a UUID literal other than the sync consignor's.
SELECT is((
  SELECT COUNT(*)::int
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
  CROSS JOIN LATERAL regexp_matches(p.prosrc,
    '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', 'g') AS m
  WHERE (p.proname LIKE '%shopify%' OR p.proname = 'adjust_synced_item_quantity')
    AND lower(m[1]) IS DISTINCT FROM '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
    AND lower(m[1]) IS NOT NULL
), 0, 'no shopify function body contains a UUID literal other than the sync consignor''s');
SELECT is((
  SELECT COUNT(*)::int
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
  WHERE (p.proname LIKE '%shopify%' OR p.proname = 'adjust_synced_item_quantity')
    AND p.proname <> 'shopify_sync_consignor_id'
    AND p.prosrc ~* '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
), 0, 'only shopify_sync_consignor_id holds the literal; other function bodies call it');

-- Duplicate pre-check: counts only the sync consignor's rows, count-only message, owner only.
SELECT is(has_function_privilege('service_role', 'public.shopify_assert_no_duplicate_links()', 'EXECUTE'), FALSE, 'service_role cannot run the duplicate pre-check');
SELECT is(has_function_privilege('authenticated', 'public.shopify_assert_no_duplicate_links()', 'EXECUTE'), FALSE, 'authenticated cannot run the duplicate pre-check');
DROP INDEX public.items_shopify_inventory_item_id_key;
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (consignor_id, sku, name, price, quantity, shopify_inventory_item_id) VALUES
  (:'other', 'SHOPTEST-D1', 'Dup other 1', 1, 1, 'inv-dup-o'),
  (:'other', 'SHOPTEST-D2', 'Dup other 2', 1, 1, 'inv-dup-o');
ALTER TABLE public.items ENABLE TRIGGER USER;
SELECT lives_ok($$SELECT public.shopify_assert_no_duplicate_links()$$, 'duplicates among another vendor''s rows do not raise');
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (consignor_id, sku, name, price, quantity, shopify_inventory_item_id) VALUES
  (:'aly', 'SHOPTEST-D3', 'Dup aly 1', 1, 1, 'inv-dup-a'),
  (:'aly', 'SHOPTEST-D4', 'Dup aly 2', 1, 1, 'inv-dup-a');
ALTER TABLE public.items ENABLE TRIGGER USER;
SELECT throws_ok($$SELECT public.shopify_assert_no_duplicate_links()$$, 'P0001',
  'Cannot add the unique Shopify inventory item index: 1 inventory item ids are shared by several items of the sync vendor. Resolve the duplicates first.',
  'duplicates among the sync vendor''s rows raise with a count-only message');


-- ---------------------------------------------------------------------------
-- Task 15b: no role at all can give a Shopify sync column a value on another vendor's item.
-- Columns: shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at
-- (sync_enabled and the three ids are covered above). Layers, in firing order:
--   items_shopify_link_guard (sync_enabled / ids), items_shopify_sync_fields_guard (client
--   roles: the first two columns), items_shopify_sync_other_vendor_guard (every role).
-- Employee sessions: this local copy has no employee UPDATE policy on items (an employee UPDATE touches no
-- row), but supabase/migrations/20260827120000_employee_inventory_access.sql creates one. Every employee
-- assertion therefore accepts exactly two outcomes: no row updated, or the guard's own error; and a second
-- variant below creates that policy inside the transaction and asserts the guards refuse the write.
CREATE FUNCTION public.shoptest_try(p_sql text) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE n bigint;
BEGIN
  EXECUTE p_sql;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN 'ok:' || n;
EXCEPTION WHEN OTHERS THEN
  RETURN 'err:' || SQLSTATE || ':' || SQLERRM;
END $f$;
GRANT EXECUTE ON FUNCTION public.shoptest_try(text) TO PUBLIC;
-- Fixtures with legacy non-null values are made with the USER triggers disabled for one
-- statement (ALTER TABLE ... DISABLE TRIGGER USER inside the transaction, re-enabled at once).
-- ---------------------------------------------------------------------------
\set ov_item 'c2000000-0000-0000-0000-0000000000e0'
\set ov_legacy 'c2000000-0000-0000-0000-0000000000e1'
\set ov_aly 'c2000000-0000-0000-0000-0000000000e2'

RESET ROLE;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  (:'ov_item', :'other', 'SHOPTEST-OV1', 'Other vendor clean', 10, 3),
  (:'ov_aly', :'aly', 'SHOPTEST-OV3', 'Alywillow plain', 10, 3);
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, shopify_available, shopify_level_updated_at,
                          last_sync_source, last_synced_at)
VALUES (:'ov_legacy', :'other', 'SHOPTEST-OV2', 'Other vendor legacy values', 10, 3, 7, '2025-01-01T00:00:00Z', 'shopify', '2025-01-01T00:00:00Z');
ALTER TABLE public.items ENABLE TRIGGER USER;

SELECT has_trigger('public', 'items', 'items_shopify_sync_other_vendor_guard', 'the all-roles trigger exists on items');
SELECT is(has_function_privilege('anon', 'public.items_shopify_sync_other_vendor_guard()', 'EXECUTE'), FALSE, 'anon cannot execute the all-roles guard function');
SELECT is(has_function_privilege('authenticated', 'public.items_shopify_sync_other_vendor_guard()', 'EXECUTE'), FALSE, 'authenticated cannot execute the all-roles guard function');

RESET ROLE;
SET LOCAL ROLE service_role;

SELECT throws_ok(format($$UPDATE public.items SET shopify_available = 5 WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: UPDATE to a new value by service_role is refused');

SELECT throws_ok(format($$UPDATE public.items SET shopify_level_updated_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_level_updated_at: UPDATE to a new value by service_role is refused');

SELECT throws_ok(format($$UPDATE public.items SET last_sync_source = 'shopify' WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: UPDATE to a new value by service_role is refused');

SELECT throws_ok(format($$UPDATE public.items SET last_synced_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_synced_at: UPDATE to a new value by service_role is refused');

RESET ROLE;

SELECT throws_ok(format($$UPDATE public.items SET shopify_available = 5 WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: UPDATE to a new value by the table owner (postgres) is refused');

SELECT throws_ok(format($$UPDATE public.items SET shopify_level_updated_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_level_updated_at: UPDATE to a new value by the table owner (postgres) is refused');

SELECT throws_ok(format($$UPDATE public.items SET last_sync_source = 'shopify' WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: UPDATE to a new value by the table owner (postgres) is refused');

SELECT throws_ok(format($$UPDATE public.items SET last_synced_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_synced_at: UPDATE to a new value by the table owner (postgres) is refused');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);

SELECT throws_ok(format($$UPDATE public.items SET shopify_available = 5 WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: UPDATE to a new value by an admin session is refused');

SELECT throws_ok(format($$UPDATE public.items SET shopify_level_updated_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_level_updated_at: UPDATE to a new value by an admin session is refused');

SELECT throws_ok(format($$UPDATE public.items SET last_sync_source = 'shopify' WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: UPDATE to a new value by an admin session is refused');

SELECT throws_ok(format($$UPDATE public.items SET last_synced_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_synced_at: UPDATE to a new value by an admin session is refused');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000004', TRUE);

SELECT throws_ok(format($$UPDATE public.items SET shopify_available = 5 WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: UPDATE to a new value by the item''s own vendor session is refused');

SELECT throws_ok(format($$UPDATE public.items SET shopify_level_updated_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_level_updated_at: UPDATE to a new value by the item''s own vendor session is refused');

SELECT throws_ok(format($$UPDATE public.items SET last_sync_source = 'shopify' WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: UPDATE to a new value by the item''s own vendor session is refused');

SELECT throws_ok(format($$UPDATE public.items SET last_synced_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_synced_at: UPDATE to a new value by the item''s own vendor session is refused');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000003', TRUE);

SELECT ok(public.shoptest_try(format($$UPDATE public.items SET shopify_available = 5 WHERE id = %L$$, :'ov_item')) IN ('ok:0', 'err:P0001:Shopify sync fields can only be changed by the sync'),
  'other-vendor shopify_available: an employee session UPDATE updates no row (RLS) or is refused by the guard');

SELECT ok(public.shoptest_try(format($$UPDATE public.items SET shopify_level_updated_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item')) IN ('ok:0', 'err:P0001:Shopify sync fields can only be changed by the sync'),
  'other-vendor shopify_level_updated_at: an employee session UPDATE updates no row (RLS) or is refused by the guard');

SELECT ok(public.shoptest_try(format($$UPDATE public.items SET last_sync_source = 'shopify' WHERE id = %L$$, :'ov_item')) IN ('ok:0', 'err:P0001:Shopify sync fields can only be changed by the sync'),
  'other-vendor last_sync_source: an employee session UPDATE updates no row (RLS) or is refused by the guard');

SELECT ok(public.shoptest_try(format($$UPDATE public.items SET last_synced_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item')) IN ('ok:0', 'err:P0001:Shopify sync fields can only be changed by the sync'),
  'other-vendor last_synced_at: an employee session UPDATE updates no row (RLS) or is refused by the guard');

RESET ROLE;
SELECT is((SELECT (shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text
           FROM public.items WHERE id = :'ov_item'), '(,,,)',
  'other-vendor sync columns are all still NULL after every refused UPDATE (employee included)');

RESET ROLE;
SET LOCAL ROLE service_role;

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_available) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, 5)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: INSERT with the column set by service_role is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_level_updated_at) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, '2026-01-01T00:00:00Z'::timestamptz)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_level_updated_at: INSERT with the column set by service_role is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, last_sync_source) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, 'shopify')$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: INSERT with the column set by service_role is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, last_synced_at) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, '2026-01-01T00:00:00Z'::timestamptz)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_synced_at: INSERT with the column set by service_role is refused');

RESET ROLE;

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_available) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, 5)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: INSERT with the column set by the table owner (postgres) is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_level_updated_at) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, '2026-01-01T00:00:00Z'::timestamptz)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_level_updated_at: INSERT with the column set by the table owner (postgres) is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, last_sync_source) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, 'shopify')$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: INSERT with the column set by the table owner (postgres) is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, last_synced_at) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, '2026-01-01T00:00:00Z'::timestamptz)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_synced_at: INSERT with the column set by the table owner (postgres) is refused');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_available) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, 5)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: INSERT with the column set by an admin session is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_level_updated_at) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, '2026-01-01T00:00:00Z'::timestamptz)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_level_updated_at: INSERT with the column set by an admin session is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, last_sync_source) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, 'shopify')$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: INSERT with the column set by an admin session is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, last_synced_at) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, '2026-01-01T00:00:00Z'::timestamptz)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_synced_at: INSERT with the column set by an admin session is refused');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000004', TRUE);

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_available) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, 5)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: INSERT with the column set by the item''s own vendor session is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_level_updated_at) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, '2026-01-01T00:00:00Z'::timestamptz)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_level_updated_at: INSERT with the column set by the item''s own vendor session is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, last_sync_source) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, 'shopify')$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: INSERT with the column set by the item''s own vendor session is refused');

SELECT throws_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, last_synced_at) VALUES (%L, 'SHOPTEST-OVI', 'ins', 1, '2026-01-01T00:00:00Z'::timestamptz)$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_synced_at: INSERT with the column set by the item''s own vendor session is refused');

RESET ROLE;
SELECT is((SELECT COUNT(*)::int FROM public.items WHERE sku = 'SHOPTEST-OVI'), 0, 'no refused other-vendor INSERT left a row');

RESET ROLE;
SET LOCAL ROLE service_role;

SELECT lives_ok(format($$UPDATE public.items SET price = price + 1 WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: an unrelated price UPDATE by service_role succeeds');
SELECT lives_ok(format($$UPDATE public.items SET shopify_available = 7, shopify_level_updated_at = '2025-01-01T00:00:00Z',
  last_sync_source = 'shopify', last_synced_at = '2025-01-01T00:00:00Z', name = 'resent unchanged' WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: resending the same values by service_role succeeds');

RESET ROLE;

SELECT lives_ok(format($$UPDATE public.items SET price = price + 1 WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: an unrelated price UPDATE by the table owner (postgres) succeeds');
SELECT lives_ok(format($$UPDATE public.items SET shopify_available = 7, shopify_level_updated_at = '2025-01-01T00:00:00Z',
  last_sync_source = 'shopify', last_synced_at = '2025-01-01T00:00:00Z', name = 'resent unchanged' WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: resending the same values by the table owner (postgres) succeeds');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);

SELECT lives_ok(format($$UPDATE public.items SET price = price + 1 WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: an unrelated price UPDATE by an admin session succeeds');
SELECT lives_ok(format($$UPDATE public.items SET shopify_available = 7, shopify_level_updated_at = '2025-01-01T00:00:00Z',
  last_sync_source = 'shopify', last_synced_at = '2025-01-01T00:00:00Z', name = 'resent unchanged' WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: resending the same values by an admin session succeeds');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000004', TRUE);

SELECT lives_ok(format($$UPDATE public.items SET price = price + 1 WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: an unrelated price UPDATE by the item''s own vendor session succeeds');
SELECT lives_ok(format($$UPDATE public.items SET shopify_available = 7, shopify_level_updated_at = '2025-01-01T00:00:00Z',
  last_sync_source = 'shopify', last_synced_at = '2025-01-01T00:00:00Z', name = 'resent unchanged' WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: resending the same values by the item''s own vendor session succeeds');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000003', TRUE);

SELECT public.shoptest_try(format($$UPDATE public.items SET price = price + 1 WHERE id = %L$$, :'ov_legacy')) AS emp_price \gset
RESET ROLE;
SELECT ok(:'emp_price' IN ('ok:0', 'ok:1'),
  'other-vendor legacy values: an employee price UPDATE is never refused by the guards (no row without an employee policy, one row with it)');
SELECT is((SELECT price::int FROM public.items WHERE id = :'ov_legacy'), 14 + (:'emp_price' = 'ok:1')::int,
  'other-vendor legacy values: the four price edits (service_role, owner, admin, vendor) applied, and the employee one only where an employee policy exists');
SELECT is((SELECT (shopify_available, last_sync_source)::text FROM public.items WHERE id = :'ov_legacy'), '(7,shopify)',
  'legacy values are untouched by unrelated edits');

RESET ROLE;
SET LOCAL ROLE service_role;

SELECT lives_ok(format($$UPDATE public.items SET shopify_available = NULL, shopify_level_updated_at = NULL,
  last_sync_source = NULL, last_synced_at = NULL WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: clearing all four to NULL by service_role succeeds');
RESET ROLE;
SELECT is((SELECT (shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text FROM public.items WHERE id = :'ov_legacy'), '(,,,)',
  'other-vendor legacy values: the four columns are NULL after service_role cleared them');
ALTER TABLE public.items DISABLE TRIGGER USER;
UPDATE public.items SET shopify_available = 7, shopify_level_updated_at = '2025-01-01T00:00:00Z', last_sync_source = 'shopify',
  last_synced_at = '2025-01-01T00:00:00Z' WHERE id = :'ov_legacy';
ALTER TABLE public.items ENABLE TRIGGER USER;

RESET ROLE;

SELECT lives_ok(format($$UPDATE public.items SET shopify_available = NULL, shopify_level_updated_at = NULL,
  last_sync_source = NULL, last_synced_at = NULL WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: clearing all four to NULL by the table owner (postgres) succeeds');
RESET ROLE;
SELECT is((SELECT (shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text FROM public.items WHERE id = :'ov_legacy'), '(,,,)',
  'other-vendor legacy values: the four columns are NULL after the table owner (postgres) cleared them');
ALTER TABLE public.items DISABLE TRIGGER USER;
UPDATE public.items SET shopify_available = 7, shopify_level_updated_at = '2025-01-01T00:00:00Z', last_sync_source = 'shopify',
  last_synced_at = '2025-01-01T00:00:00Z' WHERE id = :'ov_legacy';
ALTER TABLE public.items ENABLE TRIGGER USER;

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);

SELECT lives_ok(format($$UPDATE public.items SET shopify_available = NULL, shopify_level_updated_at = NULL,
  last_sync_source = NULL, last_synced_at = NULL WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: clearing all four to NULL by an admin session succeeds');
RESET ROLE;
SELECT is((SELECT (shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text FROM public.items WHERE id = :'ov_legacy'), '(,,,)',
  'other-vendor legacy values: the four columns are NULL after an admin session cleared them');
ALTER TABLE public.items DISABLE TRIGGER USER;
UPDATE public.items SET shopify_available = 7, shopify_level_updated_at = '2025-01-01T00:00:00Z', last_sync_source = 'shopify',
  last_synced_at = '2025-01-01T00:00:00Z' WHERE id = :'ov_legacy';
ALTER TABLE public.items ENABLE TRIGGER USER;

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000004', TRUE);

SELECT lives_ok(format($$UPDATE public.items SET shopify_available = NULL, shopify_level_updated_at = NULL,
  last_sync_source = NULL, last_synced_at = NULL WHERE id = %L$$, :'ov_legacy'),
  'other-vendor legacy values: clearing all four to NULL by the item''s own vendor session succeeds');
RESET ROLE;
SELECT is((SELECT (shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text FROM public.items WHERE id = :'ov_legacy'), '(,,,)',
  'other-vendor legacy values: the four columns are NULL after the item''s own vendor session cleared them');
ALTER TABLE public.items DISABLE TRIGGER USER;
UPDATE public.items SET shopify_available = 7, shopify_level_updated_at = '2025-01-01T00:00:00Z', last_sync_source = 'shopify',
  last_synced_at = '2025-01-01T00:00:00Z' WHERE id = :'ov_legacy';
ALTER TABLE public.items ENABLE TRIGGER USER;

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000003', TRUE);

SELECT public.shoptest_try(format($$UPDATE public.items SET shopify_available = NULL, last_sync_source = NULL WHERE id = %L$$, :'ov_legacy')) AS emp_clear \gset
RESET ROLE;
SELECT ok(:'emp_clear' IN ('ok:0', 'ok:1'), 'other-vendor legacy values: an employee clearing is never refused (no row, or one row with an employee policy)');
SELECT is((SELECT (shopify_available, last_sync_source)::text FROM public.items WHERE id = :'ov_legacy'),
  CASE WHEN :'emp_clear' = 'ok:1' THEN '(,)' ELSE '(7,shopify)' END,
  'the employee clearing changed nothing, or cleared exactly those two columns where an employee policy exists');
ALTER TABLE public.items DISABLE TRIGGER USER;
UPDATE public.items SET shopify_available = 7, last_sync_source = 'shopify' WHERE id = :'ov_legacy';
ALTER TABLE public.items ENABLE TRIGGER USER;
SET LOCAL ROLE service_role;

SELECT throws_ok(format($$UPDATE public.items SET shopify_available = 8 WHERE id = %L$$, :'ov_legacy'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor shopify_available: replacing a legacy value with a different value is refused for service_role');

SELECT throws_ok(format($$UPDATE public.items SET last_sync_source = 'other' WHERE id = %L$$, :'ov_legacy'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'other-vendor last_sync_source: replacing a legacy value with a different value is refused for service_role');

RESET ROLE;

-- Variant with the employee UPDATE policy of 20260827120000_employee_inventory_access.sql created as a fixture
-- (definition copied from that migration; rolled back with the transaction).
DROP POLICY IF EXISTS "Employees can update inventory" ON public.items;
CREATE POLICY "Employees can update inventory"
ON public.items
FOR UPDATE
TO authenticated
USING ((SELECT public.current_employee_id()) IS NOT NULL)
WITH CHECK ((SELECT public.current_employee_id()) IS NOT NULL);
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000003', TRUE);
SELECT is(public.shoptest_try(format($$UPDATE public.items SET price = 21 WHERE id = %L$$, :'ov_item')), 'ok:1',
  'with the employee policy: an ordinary price edit of another vendor''s item succeeds');
SELECT is(public.shoptest_try(format($$UPDATE public.items SET shopify_available = 5 WHERE id = %L$$, :'ov_item')), 'err:P0001:Shopify sync fields can only be changed by the sync',
  'with the employee policy: an employee write of shopify_available on another vendor''s item is refused by the guards');
SELECT is(public.shoptest_try(format($$UPDATE public.items SET shopify_level_updated_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item')), 'err:P0001:Shopify sync fields can only be changed by the sync',
  'with the employee policy: an employee write of shopify_level_updated_at on another vendor''s item is refused by the guards');
SELECT is(public.shoptest_try(format($$UPDATE public.items SET last_sync_source = 'shopify' WHERE id = %L$$, :'ov_item')), 'err:P0001:Shopify sync fields can only be changed by the sync',
  'with the employee policy: an employee write of last_sync_source on another vendor''s item is refused by the guards');
SELECT is(public.shoptest_try(format($$UPDATE public.items SET last_synced_at = '2026-01-01T00:00:00Z'::timestamptz WHERE id = %L$$, :'ov_item')), 'err:P0001:Shopify sync fields can only be changed by the sync',
  'with the employee policy: an employee write of last_synced_at on another vendor''s item is refused by the guards');
SELECT is(public.shoptest_try(format($$UPDATE public.items SET sync_enabled = TRUE WHERE id = %L$$, :'ov_item')), 'err:P0001:Shopify sync is limited to the configured vendor',
  'with the employee policy: an employee write of sync_enabled on another vendor''s item is refused by the guards');
SELECT is(public.shoptest_try(format($$UPDATE public.items SET shopify_product_id = 'p-emp' WHERE id = %L$$, :'ov_item')), 'err:P0001:Shopify sync is limited to the configured vendor',
  'with the employee policy: an employee write of shopify_product_id on another vendor''s item is refused by the guards');
SELECT is(public.shoptest_try(format($$UPDATE public.items SET shopify_variant_id = 'v-emp' WHERE id = %L$$, :'ov_item')), 'err:P0001:Shopify sync is limited to the configured vendor',
  'with the employee policy: an employee write of shopify_variant_id on another vendor''s item is refused by the guards');
SELECT is(public.shoptest_try(format($$UPDATE public.items SET shopify_inventory_item_id = 'i-emp' WHERE id = %L$$, :'ov_item')), 'err:P0001:Shopify sync is limited to the configured vendor',
  'with the employee policy: an employee write of shopify_inventory_item_id on another vendor''s item is refused by the guards');
RESET ROLE;
SELECT is((SELECT (shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at, sync_enabled, shopify_inventory_item_id)::text
           FROM public.items WHERE id = :'ov_item'), '(,,,,f,)',
  'with the employee policy: the refused employee writes changed nothing');
DROP POLICY "Employees can update inventory" ON public.items;

-- Moving an item OUT of the sync vendor clears the four columns (never carries them to another vendor).
\set mv_linked 'c2000000-0000-0000-0000-0000000000e4'

RESET ROLE;
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)
VALUES ('c2000000-0000-0000-0000-0000000000e5', :'aly', 'SHOPTEST-MV-owner', 'Move-out residue owner', 10, 3, 5, '2025-01-01T00:00:00Z', 'shopify', '2025-01-01T00:00:00Z');
ALTER TABLE public.items ENABLE TRIGGER USER;
RESET ROLE;
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = 'c2000000-0000-0000-0000-0000000000e5'$$, :'other'),
  'move-out: owner moves an unlinked Alywillow item holding all four values to another vendor');
RESET ROLE;
SELECT is((SELECT (consignor_id = :'other'::uuid, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text
           FROM public.items WHERE id = 'c2000000-0000-0000-0000-0000000000e5'), '(t,,,,)',
  'move-out: after owner''s move the item belongs to the other vendor and all four columns are NULL');

RESET ROLE;
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)
VALUES ('c2000000-0000-0000-0000-0000000000e6', :'aly', 'SHOPTEST-MV-service_role', 'Move-out residue service_role', 10, 3, 5, '2025-01-01T00:00:00Z', 'shopify', '2025-01-01T00:00:00Z');
ALTER TABLE public.items ENABLE TRIGGER USER;
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = 'c2000000-0000-0000-0000-0000000000e6'$$, :'other'),
  'move-out: service_role moves an unlinked Alywillow item holding all four values to another vendor');
RESET ROLE;
SELECT is((SELECT (consignor_id = :'other'::uuid, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text
           FROM public.items WHERE id = 'c2000000-0000-0000-0000-0000000000e6'), '(t,,,,)',
  'move-out: after service_role''s move the item belongs to the other vendor and all four columns are NULL');

RESET ROLE;
ALTER TABLE public.items DISABLE TRIGGER USER;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)
VALUES ('c2000000-0000-0000-0000-0000000000e7', :'aly', 'SHOPTEST-MV-admin', 'Move-out residue admin', 10, 3, 5, '2025-01-01T00:00:00Z', 'shopify', '2025-01-01T00:00:00Z');
ALTER TABLE public.items ENABLE TRIGGER USER;
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = 'c2000000-0000-0000-0000-0000000000e7'$$, :'other'),
  'move-out: admin moves an unlinked Alywillow item holding all four values to another vendor');
RESET ROLE;
SELECT is((SELECT (consignor_id = :'other'::uuid, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text
           FROM public.items WHERE id = 'c2000000-0000-0000-0000-0000000000e7'), '(t,,,,)',
  'move-out: after admin''s move the item belongs to the other vendor and all four columns are NULL');

-- A value set in the same statement as the move: owner and service_role end with NULL; an admin session is
-- refused earlier by items_shopify_sync_fields_guard (it fires before the clearing branch), nothing changes.
RESET ROLE;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  ('c2000000-0000-0000-0000-0000000000e8', :'aly', 'SHOPTEST-MV-set1', 'Move-out set 1', 10, 3),
  ('c2000000-0000-0000-0000-0000000000e9', :'aly', 'SHOPTEST-MV-set2', 'Move-out set 2', 10, 3),
  ('c2000000-0000-0000-0000-0000000000ea', :'aly', 'SHOPTEST-MV-set3', 'Move-out set 3', 10, 3);
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L, shopify_available = 9, last_sync_source = 'shopify', last_synced_at = now(),
  shopify_level_updated_at = now() WHERE id = 'c2000000-0000-0000-0000-0000000000e8'$$, :'other'),
  'move-out: the owner can move an item and set values in one statement');
SET LOCAL ROLE service_role;
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L, shopify_available = 9, last_sync_source = 'shopify', last_synced_at = now(),
  shopify_level_updated_at = now() WHERE id = 'c2000000-0000-0000-0000-0000000000e9'$$, :'other'),
  'move-out: service_role can move an item and set values in one statement');
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.items WHERE id IN ('c2000000-0000-0000-0000-0000000000e8', 'c2000000-0000-0000-0000-0000000000e9')
           AND consignor_id = :'other'::uuid AND shopify_available IS NULL AND shopify_level_updated_at IS NULL
           AND last_sync_source IS NULL AND last_synced_at IS NULL), 2,
  'move-out: a value set in the same statement as the move does not survive (all four NULL)');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);
SELECT throws_ok(format($$UPDATE public.items SET consignor_id = %L, shopify_available = 9 WHERE id = 'c2000000-0000-0000-0000-0000000000ea'$$, :'other'),
  'P0001', 'Shopify sync fields can only be changed by the sync',
  'move-out: an admin session setting a value in the same statement is refused (the item stays where it was)');
RESET ROLE;
SELECT is((SELECT (consignor_id = :'aly'::uuid, shopify_available)::text FROM public.items WHERE id = 'c2000000-0000-0000-0000-0000000000ea'), '(t,)',
  'move-out: the refused admin statement changed nothing');

-- Two-statement bounce: other -> Alywillow with values -> other. The final row has all four NULL.
RESET ROLE;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES ('c2000000-0000-0000-0000-0000000000f1', :'other', 'SHOPTEST-BN-owner', 'Bounce owner', 10, 3);
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L, shopify_available = 5, last_synced_at = now(), last_sync_source = 'shopify',
  shopify_level_updated_at = now() WHERE id = 'c2000000-0000-0000-0000-0000000000f1'$$, :'aly'),
  'bounce: owner moves an item into Alywillow and sets the values (the sync vendor may hold them)');
RESET ROLE;
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = 'c2000000-0000-0000-0000-0000000000f1'$$, :'other'),
  'bounce: owner moves it back out to another vendor');
RESET ROLE;
SELECT is((SELECT (consignor_id = :'other'::uuid, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text FROM public.items WHERE id = 'c2000000-0000-0000-0000-0000000000f1'), '(t,,,,)',
  'bounce: after owner''s round trip the other vendor''s item holds no sync value');
RESET ROLE;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES ('c2000000-0000-0000-0000-0000000000f2', :'other', 'SHOPTEST-BN-service_role', 'Bounce service_role', 10, 3);
SET LOCAL ROLE service_role;
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L, shopify_available = 5, last_synced_at = now(), last_sync_source = 'shopify',
  shopify_level_updated_at = now() WHERE id = 'c2000000-0000-0000-0000-0000000000f2'$$, :'aly'),
  'bounce: service_role moves an item into Alywillow and sets the values (the sync vendor may hold them)');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = 'c2000000-0000-0000-0000-0000000000f2'$$, :'other'),
  'bounce: service_role moves it back out to another vendor');
RESET ROLE;
SELECT is((SELECT (consignor_id = :'other'::uuid, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text FROM public.items WHERE id = 'c2000000-0000-0000-0000-0000000000f2'), '(t,,,,)',
  'bounce: after service_role''s round trip the other vendor''s item holds no sync value');
RESET ROLE;
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES ('c2000000-0000-0000-0000-0000000000f3', :'other', 'SHOPTEST-BN-admin', 'Bounce admin', 10, 3);
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = 'c2000000-0000-0000-0000-0000000000f3'$$, :'aly'),
  'bounce: an admin session moves an item into Alywillow');
RESET ROLE;
ALTER TABLE public.items DISABLE TRIGGER USER;
UPDATE public.items SET shopify_available = 5, last_synced_at = now(), last_sync_source = 'shopify', shopify_level_updated_at = now() WHERE id = 'c2000000-0000-0000-0000-0000000000f3';
ALTER TABLE public.items ENABLE TRIGGER USER;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000001', TRUE);
SELECT lives_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = 'c2000000-0000-0000-0000-0000000000f3'$$, :'other'),
  'bounce: admin moves it back out to another vendor');
RESET ROLE;
SELECT is((SELECT (consignor_id = :'other'::uuid, shopify_available, shopify_level_updated_at, last_sync_source, last_synced_at)::text FROM public.items WHERE id = 'c2000000-0000-0000-0000-0000000000f3'), '(t,,,,)',
  'bounce: after admin''s round trip the other vendor''s item holds no sync value');

-- A linked or sync-on item still cannot leave (link guard, unchanged).
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id)
VALUES (:'mv_linked', :'aly', 'SHOPTEST-MV-linked', 'Move-out linked', 10, 3, TRUE, 'inv-mv-linked');
SELECT throws_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = %L$$, :'other', :'mv_linked'),
  'P0001', 'Shopify sync is limited to the configured vendor', 'move-out: a linked, sync-on item still cannot be moved to another vendor');
SET LOCAL ROLE service_role;
SELECT throws_ok(format($$UPDATE public.items SET consignor_id = %L WHERE id = %L$$, :'other', :'mv_linked'),
  'P0001', 'Shopify sync is limited to the configured vendor', 'move-out: a linked, sync-on item still cannot be moved by service_role either');
RESET ROLE;
SELECT is((SELECT consignor_id FROM public.items WHERE id = :'mv_linked'), :'aly'::uuid, 'the linked item stayed with Alywillow');

-- Positive side: for the sync vendor's items the same columns are still written.
SET LOCAL ROLE service_role;
SELECT lives_ok(format($$UPDATE public.items SET shopify_available = 5, shopify_level_updated_at = '2026-01-01T00:00:00Z',
  last_sync_source = 'shopify', last_synced_at = now() WHERE id = %L$$, :'ov_aly'),
  'sync vendor item: service_role can write all four columns');
RESET ROLE;
SELECT lives_ok(format($$UPDATE public.items SET shopify_available = NULL, shopify_level_updated_at = NULL,
  last_sync_source = NULL, last_synced_at = NULL WHERE id = %L$$, :'ov_aly'),
  'sync vendor item: the table owner can write (clear) all four columns');
SELECT lives_ok(format($$INSERT INTO public.items (consignor_id, sku, name, price, shopify_available, last_sync_source)
  VALUES (%L, 'SHOPTEST-OVA', 'aly ins', 1, 4, 'shopify')$$, :'aly'),
  'sync vendor item: an INSERT with the columns set is accepted');
-- apply_shopify_inventory_level, enable_shopify_item_sync and restore_shopify_sync_snapshot write these columns for
-- the sync vendor; those paths are asserted in shopify_sync_core.sql, shopify_sync_rollout.sql and shopify_sync_whole_feature.sql.

SELECT * FROM finish();
ROLLBACK;
