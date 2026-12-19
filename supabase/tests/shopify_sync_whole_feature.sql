-- Shopify sync, whole-feature proof (Task 15).
--
-- Two claims, proved against the local production-shaped copy (the ~569 REAL Alywillow items and the
-- ~2200 real items of other vendors), entirely inside BEGIN ... ROLLBACK:
--   1. Nothing the sync does touches any other vendor's data.
--   2. restore_shopify_sync_snapshot of the setup recovery point puts Alywillow's items back.
--
-- How it is built
--   * Fixtures (before the baseline, so they are part of it): one extra vendor with two items, the
--     users/sessions the app runs under (admin, PIN-session employee, the other vendor, an Alywillow
--     vendor), and the shopify_config row. Hygiene deletes on the shopify_* tables are rolled back.
--   * Baseline: fingerprints of every item that is not Alywillow's (IS DISTINCT FROM, so rows with no
--     vendor are covered), of Alywillow's non-sync columns, of all consignors, and a full row copy of every
--     other table the sync could plausibly reach (sales, sale_items, refunds, payouts, ledger, invoices,
--     store credit, gift cards, customers, sync_log ...).
--   * Life cycle through the real RPCs only, as the roles the app uses (service_role for the server
--     functions, authenticated sessions for the app). Direct table writes are limited to these fixtures,
--     each marked "FIXTURE": the shopify_config row, outbox attempts/first_attempt_at/claimed_at timestamps
--     (time cannot pass inside one transaction), and the hand-made outbox / snapshot rows aimed at another
--     vendor's item in the negative proofs.
--   * After EVERY phase wf_proof.check_phase() re-asserts the baseline (nine assertions).
--   * Anything that legitimately changes another vendor's row (the mixed sale, the old direct quantity
--     write) runs inside a SAVEPOINT that is rolled back before the next check.
--   * Everything created here lives in schema wf_proof (rolled back). Nothing is left behind.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

\set aly '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
\set other_consignor 'c9000000-0000-0000-0000-000000000001'
\set oa 'c9000000-0000-0000-0000-000000000011'
\set oz 'c9000000-0000-0000-0000-000000000012'
\set admin_user 'c9000000-0000-0000-0000-000000000021'
\set staff_user 'c9000000-0000-0000-0000-000000000022'
\set staff_emp 'c9000000-0000-0000-0000-000000000023'
\set other_vendor_user 'c9000000-0000-0000-0000-000000000024'
\set aly_vendor_user 'c9000000-0000-0000-0000-000000000025'

-- ---------------------------------------------------------------------------
-- Helper schema (rolled back with everything else).
-- ---------------------------------------------------------------------------
CREATE SCHEMA wf_proof;
GRANT USAGE ON SCHEMA wf_proof TO anon, authenticated, service_role;

CREATE TABLE wf_proof.baseline (k text PRIMARY KEY, v text);
CREATE TABLE wf_proof.base_rows (tbl text NOT NULL, row_text text NOT NULL);
CREATE TABLE wf_proof.levels (
  rn integer PRIMARY KEY, item_id uuid UNIQUE, orig_qty integer, inv text, shopify_level integer);
CREATE TABLE wf_proof.enable_log (item_id uuid, result jsonb);
CREATE TABLE wf_proof.claimed (id uuid, item_id uuid, delta integer, inv text, status text);
CREATE TABLE wf_proof.adj_log (seq serial, who text, item_id uuid, delta integer, reason text, returned integer);
CREATE TABLE wf_proof.cols (n integer, col text, assignment text, expected_client text);
CREATE TABLE wf_proof.fns (n integer, fname text, call text);
CREATE TABLE wf_proof.attempts (
  seq serial, grp text, who text, what text, result text, expected text);
GRANT ALL ON ALL TABLES IN SCHEMA wf_proof TO PUBLIC;
GRANT ALL ON ALL SEQUENCES IN SCHEMA wf_proof TO PUBLIC;

CREATE FUNCTION wf_proof.aly() RETURNS uuid LANGUAGE sql IMMUTABLE
AS $$ SELECT '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'::uuid $$;

-- Tables the sync could plausibly reach for other vendors (all of them are read-only to the sync).
CREATE FUNCTION wf_proof.tracked_tables() RETURNS text[] LANGUAGE sql IMMUTABLE
AS $$ SELECT ARRAY['consignors','sales','sale_items','refunds','payouts','payout_adjustments',
  'payout_legacy_balances','payout_reversals','payout_sale_allocations','vendor_ledger_entries',
  'invoices','invoice_items','invoice_payments','invoice_payout_deductions',
  'customer_vendor_store_credits','store_credit_transactions','booth_rent_payments',
  'consignor_rate_schedules','marketing_fees','marketing_fee_allocations','gift_cards',
  'gift_card_transactions','customers','categories','sync_log'] $$;

CREATE FUNCTION wf_proof.fp_other_items() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(COALESCE(string_agg(t::text, '' ORDER BY t.id), ''))
  FROM public.items t WHERE t.consignor_id IS DISTINCT FROM wf_proof.aly() $$;

CREATE FUNCTION wf_proof.cnt_other_items() RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT count(*) FROM public.items t WHERE t.consignor_id IS DISTINCT FROM wf_proof.aly() $$;

-- Alywillow's product data: every column EXCEPT quantity, the shopify_* columns, sync_enabled, the
-- last_sync* columns and updated_at.
CREATE FUNCTION wf_proof.fp_aly_nonsync() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(COALESCE(string_agg((to_jsonb(t) - ARRAY['quantity','shopify_product_id','shopify_variant_id',
    'shopify_inventory_item_id','shopify_available','shopify_level_updated_at','sync_enabled',
    'last_sync_source','last_synced_at','updated_at'])::text, '' ORDER BY t.id), ''))
  FROM public.items t WHERE t.consignor_id = wf_proof.aly() $$;

CREATE FUNCTION wf_proof.fp_aly_ids() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(COALESCE(string_agg(t.id::text, ',' ORDER BY t.id), ''))
  FROM public.items t WHERE t.consignor_id = wf_proof.aly() $$;

CREATE FUNCTION wf_proof.fp_consignors() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(COALESCE(string_agg(t::text, '' ORDER BY t.id), '')) FROM public.consignors t $$;

CREATE FUNCTION wf_proof.take_baseline() RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text;
BEGIN
  INSERT INTO wf_proof.baseline VALUES
    ('other_items_fp', wf_proof.fp_other_items()),
    ('other_items_cnt', wf_proof.cnt_other_items()::text),
    ('aly_nonsync_fp', wf_proof.fp_aly_nonsync()),
    ('aly_ids_fp', wf_proof.fp_aly_ids()),
    ('aly_cnt', (SELECT count(*) FROM public.items WHERE consignor_id = wf_proof.aly())::text),
    ('consignors_fp', wf_proof.fp_consignors());
  FOREACH t IN ARRAY wf_proof.tracked_tables() LOOP
    EXECUTE format('INSERT INTO wf_proof.base_rows SELECT %L, x::text FROM public.%I x', t, t);
    INSERT INTO wf_proof.baseline
      VALUES ('cnt_' || t, (SELECT count(*) FROM wf_proof.base_rows WHERE tbl = t)::text);
  END LOOP;
END $$;

-- Tables with at least one baseline row that is no longer present unchanged: 'tbl=n tbl=n', '' when none.
CREATE FUNCTION wf_proof.changed_tables() RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE t text; n bigint; r text := '';
BEGIN
  FOREACH t IN ARRAY wf_proof.tracked_tables() LOOP
    EXECUTE format($q$SELECT count(*) FROM (
        SELECT row_text FROM wf_proof.base_rows WHERE tbl = %L
        EXCEPT ALL SELECT x::text FROM public.%I x) d$q$, t, t) INTO n;
    IF n > 0 THEN r := r || t || '=' || n || ' '; END IF;
  END LOOP;
  RETURN trim(r);
END $$;

-- Rows added since the baseline, in tables that carry a consignor_id, for any consignor but Alywillow.
CREATE FUNCTION wf_proof.added_other_vendor_rows() RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE t text; n bigint; r text := '';
BEGIN
  FOR t IN SELECT c.table_name::text FROM information_schema.columns c
           WHERE c.table_schema = 'public' AND c.column_name = 'consignor_id'
             AND c.table_name::text = ANY (wf_proof.tracked_tables()) LOOP
    EXECUTE format($q$SELECT count(*) FROM public.%I x
        WHERE x.consignor_id IS DISTINCT FROM wf_proof.aly()
          AND x::text NOT IN (SELECT row_text FROM wf_proof.base_rows WHERE tbl = %L)$q$, t, t) INTO n;
    IF n > 0 THEN r := r || t || '=' || n || ' '; END IF;
  END LOOP;
  RETURN trim(r);
END $$;

-- Sync bookkeeping rows that point at an item that is not Alywillow's.
CREATE FUNCTION wf_proof.non_aly_refs() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT 'outbox=' || (SELECT count(*) FROM public.shopify_outbox o JOIN public.items i ON i.id = o.item_id
                       WHERE i.consignor_id IS DISTINCT FROM wf_proof.aly())
      || ' snapshots=' || (SELECT count(*) FROM public.shopify_sync_snapshots s JOIN public.items i ON i.id = s.item_id
                           WHERE i.consignor_id IS DISTINCT FROM wf_proof.aly())
      || ' sync_log=' || (SELECT count(*) FROM public.sync_log l JOIN public.items i ON i.id = l.item_id
                          WHERE i.consignor_id IS DISTINCT FROM wf_proof.aly()
                            AND l::text NOT IN (SELECT row_text FROM wf_proof.base_rows WHERE tbl = 'sync_log')) $$;

-- Nine assertions, run after every phase.
CREATE FUNCTION wf_proof.check_phase(p_label text, p_new_sales integer DEFAULT 0, p_new_sale_items integer DEFAULT 0)
RETURNS SETOF text LANGUAGE plpgsql AS $$
BEGIN
  RETURN NEXT is(wf_proof.fp_other_items(), (SELECT v FROM wf_proof.baseline WHERE k = 'other_items_fp'),
    p_label || ': the fingerprint of every item that is not Alywillow''s is unchanged');
  RETURN NEXT is(wf_proof.cnt_other_items()::text, (SELECT v FROM wf_proof.baseline WHERE k = 'other_items_cnt'),
    p_label || ': no other-vendor item was added or removed');
  RETURN NEXT is(wf_proof.fp_aly_nonsync(), (SELECT v FROM wf_proof.baseline WHERE k = 'aly_nonsync_fp'),
    p_label || ': Alywillow product data (name, price, sku, description ... everything but the sync columns) is unchanged');
  RETURN NEXT is(
    (SELECT count(*) FROM public.items WHERE consignor_id = wf_proof.aly())::text || '/' || wf_proof.fp_aly_ids(),
    (SELECT v FROM wf_proof.baseline WHERE k = 'aly_cnt') || '/' || (SELECT v FROM wf_proof.baseline WHERE k = 'aly_ids_fp'),
    p_label || ': no Alywillow item was deleted or added');
  RETURN NEXT is(wf_proof.fp_consignors(), (SELECT v FROM wf_proof.baseline WHERE k = 'consignors_fp'),
    p_label || ': the fingerprint of all consignors is unchanged');
  RETURN NEXT is(wf_proof.changed_tables(), '',
    p_label || ': no pre-existing row of sales, sale_items, refunds, payouts, ledger, invoices, store credit, gift cards, customers or sync_log changed');
  RETURN NEXT is(wf_proof.added_other_vendor_rows(), '',
    p_label || ': no row was added for any vendor other than Alywillow in any vendor-scoped table');
  RETURN NEXT is(wf_proof.non_aly_refs(), 'outbox=0 snapshots=0 sync_log=0',
    p_label || ': no outbox, snapshot or new sync_log row refers to an item of another vendor');
  RETURN NEXT is(
    (SELECT count(*) FROM public.sales)::text || '/' || (SELECT count(*) FROM public.sale_items)::text || '/'
      || (SELECT count(*) FROM public.refunds)::text,
    ((SELECT v FROM wf_proof.baseline WHERE k = 'cnt_sales')::int + p_new_sales)::text || '/'
      || ((SELECT v FROM wf_proof.baseline WHERE k = 'cnt_sale_items')::int + p_new_sale_items)::text || '/'
      || (SELECT v FROM wf_proof.baseline WHERE k = 'cnt_refunds'),
    p_label || ': sales, sale_items and refunds grew only by the sales this test made (' || p_new_sales || ' sales, '
      || p_new_sale_items || ' sale items, 0 refunds)');
END $$;

-- Runs one statement as the current role; returns 'ok:<rows>' or 'err:<sqlstate>:<message>'.
CREATE FUNCTION wf_proof.try(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
  EXECUTE p_sql;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN 'ok:' || n;
EXCEPTION WHEN OTHERS THEN
  RETURN 'err:' || SQLSTATE || ':' || SQLERRM;
END $$;

CREATE FUNCTION wf_proof.attempt(p_grp text, p_who text, p_what text, p_sql text, p_expected text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO wf_proof.attempts (grp, who, what, result, expected)
  VALUES (p_grp, p_who, p_what, wf_proof.try(p_sql), p_expected);
END $$;

CREATE FUNCTION wf_proof.become(p_role text, p_sub text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RESET ROLE;
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  PERFORM set_config('request.jwt.claim.role', p_role, TRUE);
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_sub, ''), TRUE);
END $$;

CREATE FUNCTION wf_proof.lvl(p_item uuid) RETURNS integer LANGUAGE sql STABLE
AS $$ SELECT shopify_level FROM wf_proof.levels WHERE item_id = p_item $$;

CREATE FUNCTION wf_proof.adj(p_who text, p_item uuid, p_delta integer, p_reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO wf_proof.adj_log (who, item_id, delta, reason, returned) VALUES (p_who, p_item, p_delta, p_reason,
    (public.adjust_synced_item_quantity(p_item, p_delta, p_reason, gen_random_uuid())->>'quantity')::int);
END $$;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA wf_proof TO PUBLIC;

-- ---------------------------------------------------------------------------
-- Fixtures (everything below is part of the baseline).
-- ---------------------------------------------------------------------------
DELETE FROM public.shopify_outbox;          -- shared-database hygiene (rolled back)
DELETE FROM public.shopify_webhook_events;
DELETE FROM public.shopify_sync_alerts;
DELETE FROM public.shopify_config;

INSERT INTO public.consignors (id, consignor_number, name, commission_split, is_active)
VALUES (:'other_consignor', 'SHOPTEST-WF1', 'Whole Feature Other Vendor', 0.60, TRUE);

INSERT INTO public.items (id, consignor_id, sku, name, price, quantity) VALUES
  (:'oa', :'other_consignor', 'SHOPTEST-WFOA', 'Whole feature other vendor item', 12, 6),
  (:'oz', :'other_consignor', 'SHOPTEST-WFOZ', 'Whole feature other vendor item at zero', 12, 0);

INSERT INTO auth.users (id) VALUES (:'admin_user'), (:'staff_user'), (:'other_vendor_user'), (:'aly_vendor_user');
ALTER TABLE public.employees DISABLE TRIGGER USER;
INSERT INTO public.employees (id, name, pin_hash, pin_salt, hourly_rate, is_active, address_line_1)
VALUES (:'staff_emp', 'Whole Feature Staff', 'hash', 'salt', 20, TRUE, '1 Test Way');
ALTER TABLE public.employees ENABLE TRIGGER USER;
ALTER TABLE public.users DISABLE TRIGGER USER;
INSERT INTO public.users (id, email, role, consignor_id, employee_id) VALUES
  (:'admin_user', 'admin-shopify-wf@example.test', 'admin', NULL, NULL),
  (:'other_vendor_user', 'other-vendor-shopify-wf@example.test', 'vendor', :'other_consignor', NULL),
  (:'aly_vendor_user', 'aly-vendor-shopify-wf@example.test', 'vendor', :'aly', NULL);
ALTER TABLE public.users ENABLE TRIGGER USER;
INSERT INTO public.employee_sessions (auth_user_id, employee_id, expires_at)
VALUES (:'staff_user', :'staff_emp', NOW() + INTERVAL '1 hour');

-- Two REAL other-vendor items from the copy of production: one with stock, one at zero.
SELECT (SELECT id FROM public.items WHERE consignor_id IS DISTINCT FROM :'aly' AND id NOT IN (:'oa', :'oz')
        AND quantity >= 3 ORDER BY id LIMIT 1) AS real_pos,
       (SELECT id FROM public.items WHERE consignor_id IS DISTINCT FROM :'aly' AND id NOT IN (:'oa', :'oz')
        AND quantity = 0 ORDER BY id LIMIT 1) AS real_zero \gset
SELECT (SELECT quantity FROM public.items WHERE id = :'real_pos') AS real_pos_qty,
       (SELECT consignor_id FROM public.items WHERE id = :'real_pos') AS real_pos_consignor,
       (SELECT consignor_id FROM public.items WHERE id = :'real_zero') AS real_zero_consignor,
       (SELECT count(*) FROM public.items WHERE consignor_id = :'aly') AS aly_count,
       (SELECT count(*) FROM public.items WHERE consignor_id IS DISTINCT FROM :'aly') AS other_count \gset

SELECT ok(length(:'real_pos') = 36 AND length(:'real_zero') = 36,
  'the copy has real other-vendor items with stock and at zero to use as targets');
SELECT cmp_ok(:aly_count::int, '>', 0, 'the copy holds Alywillow items');
SELECT cmp_ok(:other_count::int, '>', 2000, 'the copy holds thousands of other-vendor items');
SELECT diag('Alywillow items: ' || :aly_count || ', other-vendor items (incl. 2 fixtures): ' || :other_count);

-- Each Alywillow item and the Shopify level the fabricated store reports for it at enable time
-- (every seventh differs from RavenPOS by +2, so enabling visibly changes some quantities).
INSERT INTO wf_proof.levels (rn, item_id, orig_qty, inv, shopify_level)
SELECT n, id, quantity, 'wf-inv-' || id::text, quantity + CASE WHEN n % 7 = 0 THEN 2 ELSE 0 END
FROM (SELECT id, quantity, row_number() OVER (ORDER BY id)::int AS n
      FROM public.items WHERE consignor_id = :'aly') x;

SELECT wf_proof.take_baseline();

SELECT * FROM wf_proof.check_phase('baseline (before anything)');

-- ===========================================================================
-- PHASE 1: save an active, running config for the sync vendor.
-- FIXTURE: the config row is written directly (the admin function upserts the same columns).
-- ===========================================================================
INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
VALUES ('wf-dev-store', 'wf-loc-1', 'Fabricated location', :'aly', TRUE, FALSE);

SELECT is((SELECT count(*)::int FROM public.shopify_config WHERE is_active AND NOT sync_paused AND consignor_id = :'aly'),
  1, 'phase 1: one active, running config for the sync vendor');
SELECT * FROM wf_proof.check_phase('phase 1 (config saved)');

-- ===========================================================================
-- PHASE 2: setup recovery point with fabricated Shopify levels for ALL Alywillow items.
-- ===========================================================================
SELECT wf_proof.become('service_role', NULL);
SELECT public.snapshot_shopify_sync(
  (SELECT jsonb_agg(jsonb_build_object('item_id', item_id, 'available', orig_qty)) FROM wf_proof.levels)) AS setup_batch \gset
RESET ROLE;

SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'setup_batch'),
  :aly_count::int, 'phase 2: the setup recovery point holds one row per Alywillow item');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots s JOIN public.items i ON i.id = s.item_id
           WHERE s.batch_id = :'setup_batch' AND i.consignor_id IS DISTINCT FROM :'aly'), 0,
  'phase 2: the setup recovery point holds no item of any other vendor');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'setup_batch' AND note IS NULL),
  :aly_count::int, 'phase 2: the setup recovery point carries no label (that is what makes it a setup point)');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots s JOIN wf_proof.levels l USING (item_id)
           WHERE s.batch_id = :'setup_batch' AND s.shopify_available = l.orig_qty), :aly_count::int,
  'phase 2: every row recorded the fabricated Shopify level');
SELECT * FROM wf_proof.check_phase('phase 2 (setup recovery point)');

-- ===========================================================================
-- PHASE 3: link all Alywillow items (fabricated product / variant / inventory-item ids, unique per item).
-- ===========================================================================
SELECT wf_proof.become('service_role', NULL);
SELECT public.link_shopify_items(:'setup_batch'::uuid,
  (SELECT jsonb_agg(jsonb_build_object('item_id', item_id, 'shopify_product_id', 'wf-prod-' || rn,
     'shopify_variant_id', 'wf-var-' || rn, 'shopify_inventory_item_id', inv)) FROM wf_proof.levels)) AS linked \gset
RESET ROLE;

SELECT is(:linked::int, :aly_count::int, 'phase 3: link reports one row per Alywillow item');
SELECT is((SELECT count(DISTINCT shopify_inventory_item_id)::int FROM public.items
           WHERE consignor_id = :'aly' AND shopify_inventory_item_id IS NOT NULL), :aly_count::int,
  'phase 3: every Alywillow item holds its own unique inventory item id');
SELECT is((SELECT count(*)::int FROM public.items WHERE consignor_id = :'aly' AND sync_enabled IS TRUE), 0,
  'phase 3: linking leaves sync off for every item');
SELECT is((SELECT count(*)::int FROM public.items i JOIN wf_proof.levels l ON l.item_id = i.id
           WHERE i.quantity IS DISTINCT FROM l.orig_qty), 0, 'phase 3: linking leaves every quantity alone');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox), 0, 'phase 3: linking queued nothing');
SELECT * FROM wf_proof.check_phase('phase 3 (all linked)');

-- ===========================================================================
-- PHASE 4: enable the pilot of 5 (one enable_items call: a "pre-enable" recovery point, then one
-- enable_shopify_item_sync per item with the level just read).
-- ===========================================================================
SELECT wf_proof.become('service_role', NULL);
SELECT public.snapshot_shopify_sync(
  (SELECT jsonb_agg(jsonb_build_object('item_id', item_id, 'available', shopify_level)) FROM wf_proof.levels WHERE rn <= 5),
  'pre-enable') AS pre_pilot \gset
INSERT INTO wf_proof.enable_log
SELECT item_id, public.enable_shopify_item_sync(item_id, shopify_level, now() - interval '1 hour')
FROM wf_proof.levels WHERE rn <= 5 ORDER BY rn;
RESET ROLE;

SELECT is((SELECT count(*)::int FROM wf_proof.enable_log WHERE result->>'outcome' = 'applied'), 5,
  'phase 4: the pilot of 5 was enabled');
SELECT is((SELECT count(*)::int FROM public.items WHERE consignor_id = :'aly' AND sync_enabled IS TRUE), 5,
  'phase 4: exactly 5 Alywillow items are synced');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox), 0, 'phase 4: enabling queued nothing');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'pre_pilot' AND note = 'pre-enable'),
  :aly_count::int, 'phase 4: the pre-enable recovery point holds every Alywillow item and is labelled');
SELECT * FROM wf_proof.check_phase('phase 4 (pilot of 5 enabled)');

-- ===========================================================================
-- PHASE 5: enable the rest, as enable_items does: a new pre-enable point, items in chunks of 100.
-- ===========================================================================
SELECT wf_proof.become('service_role', NULL);
SELECT public.snapshot_shopify_sync(
  (SELECT jsonb_agg(jsonb_build_object('item_id', item_id, 'available', shopify_level)) FROM wf_proof.levels WHERE rn > 5),
  'pre-enable') AS pre_rest \gset
DO $$
DECLARE v_from integer := 6; v_max integer;
BEGIN
  SELECT max(rn) INTO v_max FROM wf_proof.levels;
  WHILE v_from <= v_max LOOP
    INSERT INTO wf_proof.enable_log
    SELECT item_id, public.enable_shopify_item_sync(item_id, shopify_level, now() - interval '1 hour')
    FROM wf_proof.levels WHERE rn BETWEEN v_from AND v_from + 99 ORDER BY rn;
    v_from := v_from + 100;
  END LOOP;
END $$;
RESET ROLE;

SELECT is((SELECT count(*)::int FROM wf_proof.enable_log WHERE result->>'outcome' = 'applied'), :aly_count::int,
  'phase 5: every enable call reported "applied"');
SELECT is((SELECT count(*)::int FROM public.items WHERE consignor_id = :'aly' AND sync_enabled IS TRUE), :aly_count::int,
  'phase 5: every Alywillow item is synced');
SELECT is((SELECT count(*)::int FROM public.items i JOIN wf_proof.levels l ON l.item_id = i.id
           WHERE i.quantity IS DISTINCT FROM l.shopify_level OR i.shopify_available IS DISTINCT FROM l.shopify_level), 0,
  'phase 5: enabling set every quantity and shopify_available to the Shopify level');
SELECT cmp_ok((SELECT count(*)::int FROM public.items i JOIN wf_proof.levels l ON l.item_id = i.id
               WHERE l.shopify_level <> l.orig_qty), '>', 0,
  'phase 5: some quantities really changed when enabling (the restore has something to undo)');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox), 0, 'phase 5: enabling queued nothing');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'pre_rest' AND note = 'pre-enable'),
  :aly_count::int, 'phase 5: the second pre-enable recovery point holds every Alywillow item');
SELECT * FROM wf_proof.check_phase('phase 5 (all enabled)');

-- The items the following phases drive.
SELECT (SELECT item_id FROM wf_proof.levels WHERE rn = 1) AS i1, (SELECT item_id FROM wf_proof.levels WHERE rn = 2) AS i2,
       (SELECT item_id FROM wf_proof.levels WHERE rn = 3) AS i3, (SELECT item_id FROM wf_proof.levels WHERE rn = 4) AS i4,
       (SELECT item_id FROM wf_proof.levels WHERE rn = 5) AS i5, (SELECT item_id FROM wf_proof.levels WHERE rn = 6) AS i6,
       (SELECT item_id FROM wf_proof.levels WHERE rn = 7) AS i7, (SELECT item_id FROM wf_proof.levels WHERE rn = 8) AS i8,
       (SELECT item_id FROM wf_proof.levels WHERE rn = 9) AS i9, (SELECT item_id FROM wf_proof.levels WHERE rn = 11) AS i11,
       (SELECT item_id FROM wf_proof.levels WHERE rn = 12) AS i12, (SELECT item_id FROM wf_proof.levels WHERE rn = 14) AS i14,
       (SELECT item_id FROM wf_proof.levels WHERE rn = 15) AS i15,
       (SELECT item_id FROM wf_proof.levels WHERE rn > 15 ORDER BY shopify_level, item_id LIMIT 1) AS i10 \gset
SELECT 'wf-inv-' || :'i1' AS inv1, 'wf-inv-' || :'i12' AS inv12, 'wf-inv-' || :'i2' AS inv2,
       greatest(wf_proof.lvl(:'i10'::uuid), 0) + 1 AS q10 \gset

-- ===========================================================================
-- PHASE 6: adjustments with every allowed reason, as an admin session and as a PIN-session employee
-- (and once as the Alywillow vendor), through adjust_synced_item_quantity.
-- ===========================================================================
SELECT wf_proof.become('authenticated', :'admin_user');
SELECT wf_proof.adj('admin', :'i1', -1, 'manual_edit');
SELECT wf_proof.adj('admin', :'i2', 3, 'bulk_edit');
SELECT wf_proof.adj('admin', :'i3', -2, 'scan_inventory');
SELECT wf_proof.adj('admin', :'i4', 1, 'refund_restock');
SELECT wf_proof.adj('admin', :'i1', -1, 'manual_edit');
SELECT wf_proof.try(format($$UPDATE public.items SET quantity = 500 WHERE id = %L$$, :'i9')) AS direct_abs_admin \gset
SELECT wf_proof.become('authenticated', :'staff_user');
SELECT wf_proof.adj('employee', :'i5', -1, 'manual_edit');
SELECT wf_proof.adj('employee', :'i6', 2, 'bulk_edit');
SELECT wf_proof.adj('employee', :'i7', -1, 'scan_inventory');
SELECT wf_proof.adj('employee', :'i8', 1, 'refund_restock');
SELECT wf_proof.try(format($$UPDATE public.items SET quantity = 500 WHERE id = %L$$, :'i9')) AS direct_abs_emp \gset
SELECT wf_proof.become('authenticated', :'aly_vendor_user');
SELECT wf_proof.adj('alywillow vendor', :'i15', -1, 'manual_edit');
RESET ROLE;

SELECT is((SELECT count(*)::int FROM wf_proof.adj_log a
           WHERE a.returned = wf_proof.lvl(a.item_id)
             + (SELECT sum(b.delta)::int FROM wf_proof.adj_log b WHERE b.item_id = a.item_id AND b.seq <= a.seq)),
  (SELECT count(*)::int FROM wf_proof.adj_log),
  'phase 6: every adjustment returned the Shopify level plus the deltas applied so far');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status = 'pending'), 10,
  'phase 6: ten adjustments queued ten pending changes');
SELECT is((SELECT string_agg(reason, ',' ORDER BY reason) FROM (SELECT DISTINCT reason FROM public.shopify_outbox) r),
  'bulk_edit,manual_edit,refund_restock,scan_inventory', 'phase 6: the queue recorded each allowed reason');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox o JOIN public.items i ON i.id = o.item_id
           WHERE o.shopify_inventory_item_id = i.shopify_inventory_item_id), 10,
  'phase 6: every queued change names the item''s own inventory item id');
SELECT is((SELECT sum(delta)::int FROM public.shopify_outbox), 0 - 1 + 3 - 2 + 1 - 1 - 1 + 2 - 1 + 1 - 1,
  'phase 6: the queued deltas are exactly the adjustments');
SELECT is(:'direct_abs_admin'::text, 'err:P0001:This item is synced with Shopify. Use an adjustment instead of setting the quantity.',
  'phase 6: an admin cannot write an absolute quantity on a synced item');
SELECT ok(:'direct_abs_emp'::text IN ('ok:0', 'err:P0001:This item is synced with Shopify. Use an adjustment instead of setting the quantity.'),
  'phase 6: an employee session cannot write an absolute quantity on a synced item either (no row is updated when the database has no employee UPDATE policy on items, or the quantity guard refuses it when it has one)');
SELECT is((SELECT quantity FROM public.items WHERE id = :'i9'), wf_proof.lvl(:'i9'::uuid),
  'phase 6: item 9 kept its quantity after both refused writes');
SELECT * FROM wf_proof.check_phase('phase 6 (adjustments)');

-- ===========================================================================
-- PHASE 7: POS sales of synced items only (one sold below zero), as admin and as a PIN-session employee.
-- ===========================================================================
SELECT wf_proof.become('authenticated', :'admin_user');
SELECT (public.create_pos_sale_with_items(
  jsonb_build_object('subtotal', 10 + 10 * :q10, 'tax_amount', 0, 'total', 10 + 10 * :q10,
                     'payment_method', 'cash', 'cash_tendered', 10 + 10 * :q10),
  jsonb_build_array(
    jsonb_build_object('item_id', :'i9', 'consignor_id', :'aly', 'sku', 'WF9', 'name', 'wf sale item 9',
                       'price', 10, 'quantity', 1, 'commission_split', 0.6),
    jsonb_build_object('item_id', :'i10', 'consignor_id', :'aly', 'sku', 'WF10', 'name', 'wf sale item 10',
                       'price', 10, 'quantity', :q10, 'commission_split', 0.6)))).id AS sale1 \gset
SELECT wf_proof.become('authenticated', :'staff_user');
SELECT (public.create_pos_sale_with_items(
  '{"subtotal":20,"tax_amount":0,"total":20,"payment_method":"cash","cash_tendered":20}'::jsonb,
  jsonb_build_array(
    jsonb_build_object('item_id', :'i11', 'consignor_id', :'aly', 'sku', 'WF11', 'name', 'wf sale item 11',
                       'price', 10, 'quantity', 2, 'commission_split', 0.6)))).id AS sale2 \gset
RESET ROLE;

SELECT is((SELECT quantity FROM public.items WHERE id = :'i9'), wf_proof.lvl(:'i9'::uuid) - 1, 'phase 7: the admin sale took 1 off item 9');
SELECT is((SELECT quantity FROM public.items WHERE id = :'i10'), wf_proof.lvl(:'i10'::uuid) - :q10,
  'phase 7: the admin sale took item 10 below zero (' || :q10 || ' sold)');
SELECT cmp_ok((SELECT quantity FROM public.items WHERE id = :'i10'), '<', 0, 'phase 7: item 10 really is below zero');
SELECT is((SELECT quantity FROM public.items WHERE id = :'i11'), wf_proof.lvl(:'i11'::uuid) - 2, 'phase 7: the employee sale took 2 off item 11');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE reason = 'sale' AND delta < 0
           AND item_id IN (:'i9', :'i10', :'i11')), 3, 'phase 7: the three sold items each queued one change with reason sale');
SELECT is((SELECT count(*)::int FROM public.sale_items WHERE sale_id IN (:'sale1', :'sale2') AND consignor_id = :'aly'), 3,
  'phase 7: the sale lines were written for Alywillow');
SELECT * FROM wf_proof.check_phase('phase 7 (sales)', 2, 3);

-- ===========================================================================
-- PHASE 8: worker delivery with fabricated Shopify results (claim / complete / fail).
-- ===========================================================================
SELECT wf_proof.become('service_role', NULL);
INSERT INTO wf_proof.claimed
SELECT id, item_id, delta, shopify_inventory_item_id, status FROM public.claim_shopify_outbox(50);
RESET ROLE;

SELECT is((SELECT count(*)::int FROM wf_proof.claimed), 12,
  'phase 8: claim hands out one change per inventory item (12 of the 13 pending; item 1 has two)');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status = 'sending'), 12, 'phase 8: the claimed changes are sending');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status = 'pending'), 1,
  'phase 8: the second change of item 1 waits for the first (one in flight per inventory item)');

-- FIXTURE: attempts = 5 on item 4's change so one "definitive" failure ends as failed (time cannot pass here).
UPDATE public.shopify_outbox SET attempts = 5 WHERE item_id = :'i4' AND status = 'sending';

SELECT wf_proof.become('service_role', NULL);
-- Delivered: Shopify now holds the level plus the delta.
SELECT string_agg(public.complete_shopify_outbox(c.id, wf_proof.lvl(c.item_id) + c.delta, now() - interval '40 minutes')->>'outcome', ',' ORDER BY c.id) AS completes
FROM wf_proof.claimed c WHERE c.item_id IN (:'i1', :'i2', :'i7', :'i8', :'i9', :'i10', :'i11', :'i15') \gset
SELECT public.complete_shopify_outbox(c.id, 0, now()) ->> 'outcome' AS again FROM wf_proof.claimed c WHERE c.item_id = :'i2' \gset
SELECT public.fail_shopify_outbox(c.id, 'HTTP 503 from fabricated Shopify', 'retryable') AS f_retry FROM wf_proof.claimed c WHERE c.item_id = :'i3' \gset
SELECT public.fail_shopify_outbox(c.id, 'fabricated rejection', 'definitive') AS f_def FROM wf_proof.claimed c WHERE c.item_id = :'i4' \gset
SELECT public.fail_shopify_outbox(c.id, 'fabricated timeout, outcome unknown', 'unknown') AS f_unknown FROM wf_proof.claimed c WHERE c.item_id = :'i5' \gset
SELECT public.fail_shopify_outbox(c.id, 'fabricated idempotency conflict', 'review') AS f_review FROM wf_proof.claimed c WHERE c.item_id = :'i6' \gset
RESET ROLE;

SELECT is(:'completes'::text, 'applied,applied,applied,applied,applied,applied,applied,applied',
  'phase 8: eight deliveries were folded in as "applied"');
SELECT is(:'again'::text, 'already_sent', 'phase 8: completing a delivered change a second time is a no-op');
SELECT is(:'f_retry'::text, 'pending', 'phase 8: a retryable failure goes back to pending');
SELECT is(:'f_def'::text, 'failed', 'phase 8: a definitive failure after five attempts ends as failed');
SELECT is(:'f_unknown'::text, 'pending', 'phase 8: an unknown-outcome failure goes back to pending');
SELECT is((SELECT had_unknown_outcome FROM public.shopify_outbox WHERE item_id = :'i5' AND status = 'pending'), TRUE,
  'phase 8: that row is flagged as having an unknown outcome');
SELECT is(:'f_review'::text, 'needs_review', 'phase 8: a review failure waits for a person');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status = 'sent'), 8, 'phase 8: eight changes are sent');
SELECT is((SELECT quantity FROM public.items WHERE id = :'i1'), wf_proof.lvl(:'i1'::uuid) - 2,
  'phase 8: item 1 keeps its second, undelivered change in its quantity');
SELECT is((SELECT count(*)::int FROM public.items i
           WHERE i.consignor_id = :'aly' AND i.sync_enabled
             AND i.quantity IS DISTINCT FROM i.shopify_available + public.shopify_undelivered_delta(i.id)), 0,
  'phase 8: for every synced item, quantity = Shopify available + undelivered changes');
SELECT * FROM wf_proof.check_phase('phase 8 (worker deliveries and failures)', 2, 3);

-- ===========================================================================
-- PHASE 9: Shopify-side changes through apply_shopify_inventory_level (the webhook path).
-- ===========================================================================
SELECT wf_proof.become('service_role', NULL);
SELECT public.apply_shopify_inventory_level(:'inv12', wf_proof.lvl(:'i12'::uuid) + 5, now() - interval '20 minutes', 'webhook')->>'outcome' AS w_applied \gset
SELECT public.apply_shopify_inventory_level(:'inv12', 1, now() - interval '3 hours', 'webhook')->>'outcome' AS w_stale \gset
SELECT public.apply_shopify_inventory_level('wf-inv-NOSUCH-ITEM', 7, now(), 'webhook')->>'outcome' AS w_unknown \gset
SELECT public.apply_shopify_inventory_level(:'inv1', 100, now() - interval '15 minutes', 'webhook')->>'outcome' AS w_undelivered \gset
-- A change in flight makes the webhook wait.
SELECT id AS c_i1 FROM public.claim_shopify_outbox(5) WHERE item_id = :'i1' \gset
SELECT public.apply_shopify_inventory_level(:'inv1', 55, now() - interval '12 minutes', 'webhook')->>'outcome' AS w_deferred \gset
SELECT public.complete_shopify_outbox(:'c_i1'::uuid, 99, now() - interval '10 minutes')->>'outcome' AS c_i1_out \gset
RESET ROLE;

SELECT is(:'w_applied'::text, 'applied', 'phase 9: a Shopify-side change is applied');
SELECT is((SELECT quantity FROM public.items WHERE id = :'i12'), wf_proof.lvl(:'i12'::uuid) + 5, 'phase 9: item 12 now holds the new Shopify level');
SELECT is(:'w_stale'::text, 'stale', 'phase 9: an older Shopify report is ignored');
SELECT is(:'w_unknown'::text, 'unknown_item', 'phase 9: an inventory item id that belongs to no item is reported as unknown');
SELECT is(:'w_undelivered'::text, 'applied', 'phase 9: a Shopify report for an item with an undelivered change is applied');
SELECT is(:'w_deferred'::text, 'deferred', 'phase 9: a Shopify report for an item with a change in flight waits');
SELECT is(:'c_i1_out'::text, 'applied', 'phase 9: the delivery that was in flight completes');
SELECT is((SELECT quantity FROM public.items WHERE id = :'i1'), 99,
  'phase 9: item 1 settles at Shopify''s 99 (100 reported, minus its one undelivered change) once its last change is delivered');
SELECT * FROM wf_proof.check_phase('phase 9 (webhook path)', 2, 3);

-- ===========================================================================
-- PHASE 10: pause and resume.
-- ===========================================================================
SELECT wf_proof.become('service_role', NULL);
SELECT public.set_shopify_sync_paused(TRUE, 'whole-feature proof pause');
RESET ROLE;
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), TRUE, 'phase 10: sync is paused');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_alerts WHERE kind = 'sync_paused'), 1, 'phase 10: pausing raised one alert');
SELECT wf_proof.become('authenticated', :'admin_user');
SELECT wf_proof.adj('admin', :'i14', -1, 'manual_edit');
SELECT wf_proof.become('service_role', NULL);
SELECT count(*) AS claimed_while_paused FROM public.claim_shopify_outbox(50) \gset
SELECT public.set_shopify_sync_paused(FALSE, NULL);
SELECT id AS c_i14 FROM public.claim_shopify_outbox(50) WHERE item_id = :'i14' \gset
SELECT count(*) AS only_i14 FROM public.shopify_outbox WHERE status = 'sending' \gset
SELECT public.complete_shopify_outbox(:'c_i14'::uuid, wf_proof.lvl(:'i14'::uuid) - 1, now() - interval '5 minutes')->>'outcome' AS c_i14_out \gset
RESET ROLE;
SELECT is(:claimed_while_paused::int, 0, 'phase 10: nothing is handed out while paused, though a change was queued meanwhile');
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), FALSE, 'phase 10: resumed');
SELECT is(:only_i14::int, 1, 'phase 10: after resuming the queued change is the only one sent (backed-off retries wait)');
SELECT is(:'c_i14_out'::text, 'applied', 'phase 10: it was delivered');
SELECT * FROM wf_proof.check_phase('phase 10 (pause and resume)', 2, 3);

-- ===========================================================================
-- PHASE 11: resolve (delivered / resend), retry, void, reversal, housekeeping.
-- ===========================================================================
-- FIXTURE: item 5's unknown-outcome change was first tried 13 hours ago (past the 12 hour window).
UPDATE public.shopify_outbox SET first_attempt_at = now() - interval '13 hours', next_attempt_at = now()
WHERE item_id = :'i5' AND status = 'pending';
SELECT id AS r_review FROM public.shopify_outbox WHERE item_id = :'i6' AND status = 'needs_review' \gset
SELECT id AS r_failed FROM public.shopify_outbox WHERE item_id = :'i4' AND status = 'failed' \gset
SELECT id AS r_void FROM public.shopify_outbox WHERE item_id = :'i3' AND status = 'pending' \gset
SELECT id AS r_sent_i2 FROM public.shopify_outbox WHERE item_id = :'i2' AND status = 'sent' \gset

SELECT wf_proof.become('service_role', NULL);
SELECT public.shopify_outbox_housekeeping()::text AS hk1 \gset
SELECT id AS r_unknown FROM public.shopify_outbox WHERE item_id = :'i5' AND status = 'needs_review' \gset
SELECT public.resolve_shopify_outbox(:'r_review'::uuid, 'delivered');
SELECT public.resolve_shopify_outbox(:'r_unknown'::uuid, 'resend');
SELECT public.retry_shopify_outbox(:'r_failed'::uuid);
SELECT public.void_shopify_outbox(:'r_void'::uuid);
SELECT public.queue_shopify_reversal(ARRAY[:'r_sent_i2'::uuid]) AS rev1 \gset
SELECT public.queue_shopify_reversal(ARRAY[:'r_sent_i2'::uuid]) AS rev2 \gset
SELECT public.shopify_outbox_housekeeping()::text AS hk2 \gset
RESET ROLE;

SELECT is((:'hk1'::jsonb)->>'expired', '1', 'phase 11: housekeeping expired the stale unknown-outcome change into review');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'r_review'), 'sent', 'phase 11: "mark delivered" closed the review change');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'r_unknown'), 'voided', 'phase 11: "resend" voided the old change');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'i5' AND status = 'pending' AND reason = 'resend'
           AND delta = -1), 1, 'phase 11: "resend" queued a new change with the same delta');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'r_failed'), 'pending', 'phase 11: retry put the failed change back to pending');
SELECT is((SELECT status FROM public.shopify_outbox WHERE id = :'r_void'), 'voided', 'phase 11: an undelivered change was voided');
SELECT is(:rev1::int, 1, 'phase 11: reversal queued one compensating change');
SELECT is(:rev2::int, 0, 'phase 11: a second reversal of the same change queues nothing');
SELECT is((SELECT delta FROM public.shopify_outbox WHERE reverses_outbox_id = :'r_sent_i2' AND reason = 'reversal'), -3,
  'phase 11: the reversal carries the opposite delta');
SELECT is((SELECT quantity FROM public.items WHERE id = :'i2'), wf_proof.lvl(:'i2'::uuid) + 3,
  'phase 11: queueing a reversal does not touch the item quantity');
SELECT is((:'hk2'::jsonb)->>'expired', '0', 'phase 11: a second housekeeping run has nothing left to expire');
SELECT * FROM wf_proof.check_phase('phase 11 (resolve, retry, void, reversal, housekeeping)', 2, 3);

-- ===========================================================================
-- PHASE 12: a pre-enable style recovery point in the middle of the life of the sync.
-- ===========================================================================
SELECT wf_proof.become('service_role', NULL);
SELECT public.snapshot_shopify_sync(
  (SELECT jsonb_agg(jsonb_build_object('item_id', id, 'available', shopify_available))
   FROM public.items WHERE consignor_id = :'aly'), 'pre-enable') AS pre_mid \gset
SELECT string_agg(kind || ':' || n, ',' ORDER BY kind) AS kinds
FROM (SELECT kind, count(*) AS n FROM public.shopify_snapshot_batches(50) GROUP BY kind) k \gset
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots WHERE batch_id = :'pre_mid'), :aly_count::int,
  'phase 12: the mid-life recovery point holds every Alywillow item');
SELECT is(:'kinds'::text, 'pre_enable:3,setup:1', 'phase 12: the recovery point list shows the setup point and three pre-enable points');
SELECT * FROM wf_proof.check_phase('phase 12 (mid-life recovery point)', 2, 3);

-- ===========================================================================
-- PHASE 13: NEGATIVE PROOFS against the live, fully synced system. Each group runs in a SAVEPOINT that
-- is rolled back, and ends with the full baseline check.
-- ===========================================================================

-- 13a. Every sync RPC called with another vendor's item id.
SAVEPOINT n13a;
SELECT wf_proof.become('authenticated', :'admin_user');
SELECT wf_proof.attempt('13a', 'admin session', 'adjust_synced_item_quantity on another vendor''s item is refused',
  format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', gen_random_uuid())$$, :'oa'), 'err:P0001:Item is not synced with Shopify');
SELECT wf_proof.attempt('13a', 'admin session', 'adjust_synced_item_quantity on a real other-vendor item is refused',
  format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', gen_random_uuid())$$, :'real_pos'), 'err:P0001:Item is not synced with Shopify');
SELECT wf_proof.become('authenticated', :'staff_user');
SELECT wf_proof.attempt('13a', 'employee session', 'adjust_synced_item_quantity on another vendor''s item is refused',
  format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'scan_inventory', gen_random_uuid())$$, :'oa'), 'err:P0001:Item is not synced with Shopify');
SELECT wf_proof.become('authenticated', :'other_vendor_user');
SELECT wf_proof.attempt('13a', 'the other vendor''s own login', 'adjust_synced_item_quantity on its own (unsynced) item is refused',
  format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', gen_random_uuid())$$, :'oa'), 'err:P0001:Item is not synced with Shopify');
SELECT wf_proof.attempt('13a', 'the other vendor''s own login', 'adjust_synced_item_quantity on an Alywillow item is refused',
  format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', gen_random_uuid())$$, :'i1'), 'err:P0001:Not allowed');
SELECT wf_proof.become('service_role', NULL);
SELECT wf_proof.attempt('13a', 'service_role', 'enable_shopify_item_sync on another vendor''s item is refused',
  format($$SELECT public.enable_shopify_item_sync(%L, 5, now())$$, :'oa'), 'err:P0001:Item is not of the configured vendor: ' || :'oa');
SELECT wf_proof.attempt('13a', 'service_role', 'enable_shopify_item_sync on a real other-vendor item is refused',
  format($$SELECT public.enable_shopify_item_sync(%L, 5, now())$$, :'real_pos'), 'err:P0001:Item is not of the configured vendor: ' || :'real_pos');
SELECT wf_proof.attempt('13a', 'service_role', 'link_shopify_items for another vendor''s item is refused',
  format($$SELECT public.link_shopify_items(%L::uuid, %L::jsonb)$$, :'setup_batch',
    jsonb_build_array(jsonb_build_object('item_id', :'oa', 'shopify_product_id', 'wf-p-OA', 'shopify_variant_id', 'wf-v-OA',
      'shopify_inventory_item_id', 'wf-inv-ATTACH-OA'))::text),
  'err:P0001:Item is not of the configured vendor: ' || :'oa');
SELECT wf_proof.attempt('13a', 'service_role', 'link_shopify_items for a real other-vendor item is refused',
  format($$SELECT public.link_shopify_items(%L::uuid, %L::jsonb)$$, :'setup_batch',
    jsonb_build_array(jsonb_build_object('item_id', :'real_pos', 'shopify_product_id', 'wf-p-R', 'shopify_variant_id', 'wf-v-R',
      'shopify_inventory_item_id', 'wf-inv-ATTACH-REAL'))::text),
  'err:P0001:Item is not of the configured vendor: ' || :'real_pos');
-- Attaching an inventory item id to another vendor's item directly (the server role writes the table).
SELECT wf_proof.attempt('13a', 'service_role', 'writing an inventory item id onto another vendor''s item is refused',
  format($$UPDATE public.items SET shopify_inventory_item_id = 'wf-inv-ATTACH-OA' WHERE id = %L$$, :'oa'),
  'err:P0001:Shopify sync is limited to the configured vendor');
SELECT public.apply_shopify_inventory_level('wf-inv-ATTACH-OA', 99, now(), 'webhook')->>'outcome' AS attach_level_outcome,
       public.apply_shopify_inventory_level('wf-inv-ATTACH-REAL', 99, now(), 'webhook')->>'outcome' AS attach_level_real,
       public.apply_shopify_inventory_level('wf-inv-ATTACH-OA', 99, now(), 'enable')->>'outcome' AS attach_level_enable \gset
SELECT wf_proof.attempt('13a', 'service_role', 'apply_shopify_inventory_level with an invalid source is refused',
  $$SELECT public.apply_shopify_inventory_level('wf-inv-1', 1, now(), 'manual')$$, 'err:P0001:Invalid Shopify sync source: manual');
RESET ROLE;
SELECT is(:'attach_level_outcome'::text, 'unknown_item', '13a: a Shopify level for the id we tried to attach to another vendor''s item matches no item');
SELECT is(:'attach_level_real'::text, 'unknown_item', '13a: ... likewise for the id aimed at a real other-vendor item');
SELECT is(:'attach_level_enable'::text, 'unknown_item', '13a: ... even when presented as an "enable" source');
SELECT wf_proof.fp_other_items() = (SELECT v FROM wf_proof.baseline WHERE k = 'other_items_fp') AS same_a \gset
SELECT is((SELECT count(*)::int FROM public.shopify_outbox o JOIN public.items i ON i.id = o.item_id
           WHERE i.consignor_id IS DISTINCT FROM :'aly'), 0, '13a: no change was queued for another vendor''s item');
SELECT is(:'same_a'::boolean, TRUE, '13a: every other-vendor item is still byte-identical straight after the attempts');
SELECT is(result, expected, who || ': ' || what) FROM wf_proof.attempts WHERE grp = '13a' ORDER BY seq;
ROLLBACK TO SAVEPOINT n13a;
SELECT * FROM wf_proof.check_phase('phase 13a (sync RPCs aimed at other vendors'' items)', 2, 3);

-- 13b. Hand-made queue / recovery-point rows aimed at another vendor's item are never sent or applied.
SAVEPOINT n13b;
-- FIXTURE: an outbox row and a recovery-point row written straight into the tables, aimed at other vendors' items.
INSERT INTO public.shopify_outbox (id, item_id, shopify_inventory_item_id, delta, status, reason)
VALUES ('c9000000-0000-0000-0000-0000000000b1', :'oa', 'wf-inv-ATTACH-OA', -1, 'pending', NULL),
       ('c9000000-0000-0000-0000-0000000000b2', :'oa', 'wf-inv-ATTACH-OA', -1, 'pending', 'reversal');
SELECT public.shopify_outbox_row_eligible(:'oa'::uuid, 'wf-inv-ATTACH-OA', NULL) AS elig_plain,
       public.shopify_outbox_row_eligible(:'oa'::uuid, 'wf-inv-ATTACH-OA', 'reversal') AS elig_rev \gset
SELECT wf_proof.become('service_role', NULL);
SELECT count(*) AS claimed_other FROM public.claim_shopify_outbox(500) WHERE item_id = :'oa' \gset
SELECT count(*) AS stranded_other, string_agg(DISTINCT cause, ',') AS stranded_cause FROM public.shopify_stranded_outbox(500) WHERE item_id = :'oa' \gset
RESET ROLE;
SELECT is(:'elig_plain'::boolean, FALSE, '13b: a queued change for another vendor''s item is not eligible to be sent');
SELECT is(:'elig_rev'::boolean, FALSE, '13b: not even as a reversal');
SELECT is(:claimed_other::int, 0, '13b: the worker''s claim never hands out a change for another vendor''s item');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'oa' AND status = 'pending'), 2,
  '13b: those changes just sit there, still pending (and show up as stranded)');
SELECT is(:stranded_other::int || '/' || :'stranded_cause', '2/other_vendor', '13b: the admin page lists them as stranded, cause "other_vendor"');
-- FIXTURE: a corrupted recovery point that claims another vendor's item was synced with quantity 999.
INSERT INTO public.shopify_sync_snapshots (batch_id, item_id, item_row, shopify_available, outbox_state, note)
SELECT 'c9000000-0000-0000-0000-0000000000c1', :'oa', to_jsonb(i) || jsonb_build_object('quantity', 999, 'sync_enabled', true,
  'shopify_product_id', 'p-X', 'shopify_variant_id', 'v-X', 'shopify_inventory_item_id', 'wf-inv-ATTACH-OA'), 999, '[]'::jsonb, 'corrupt'
FROM public.items i WHERE i.id = :'oa';
SELECT wf_proof.become('service_role', NULL);
SELECT public.restore_shopify_sync_snapshot('c9000000-0000-0000-0000-0000000000c1'::uuid, TRUE)::text AS corrupt_restore \gset
RESET ROLE;
SELECT is((:'corrupt_restore'::jsonb)->>'restored', '0', '13b: restoring a corrupted recovery point restores nothing for another vendor''s item');
SELECT is((SELECT quantity || '/' || COALESCE(sync_enabled::text, 'null') || '/' || COALESCE(shopify_inventory_item_id, 'null')
           FROM public.items WHERE id = :'oa'), '6/false/null', '13b: the other vendor''s item kept its quantity, flags and ids');
SELECT wf_proof.fp_other_items() = (SELECT v FROM wf_proof.baseline WHERE k = 'other_items_fp') AS same_b \gset
SELECT is(:'same_b'::boolean, TRUE, '13b: every other-vendor item is byte-identical after the restore of a corrupted point');
ROLLBACK TO SAVEPOINT n13b;
SELECT * FROM wf_proof.check_phase('phase 13b (hand-made rows aimed at other vendors)', 2, 3);

-- 13c. Setting sync_enabled or shopify_* columns directly on another vendor's item, as every role.
SAVEPOINT n13c;
INSERT INTO wf_proof.cols VALUES
  (1, 'sync_enabled', 'sync_enabled = true', 'err:P0001:Shopify sync is limited to the configured vendor'),
  (2, 'shopify_product_id', 'shopify_product_id = ''wf-p-X''', 'err:P0001:Shopify sync is limited to the configured vendor'),
  (3, 'shopify_variant_id', 'shopify_variant_id = ''wf-v-X''', 'err:P0001:Shopify sync is limited to the configured vendor'),
  (4, 'shopify_inventory_item_id', 'shopify_inventory_item_id = ''wf-inv-X''', 'err:P0001:Shopify sync is limited to the configured vendor'),
  (5, 'shopify_available', 'shopify_available = 5', 'err:P0001:Shopify sync fields can only be changed by the sync'),
  (6, 'shopify_level_updated_at', 'shopify_level_updated_at = now()', 'err:P0001:Shopify sync fields can only be changed by the sync');

SELECT wf_proof.become('authenticated', :'admin_user');
SELECT wf_proof.attempt('13c', 'admin session', 'setting ' || col || ' on another vendor''s item is refused',
  format('UPDATE public.items SET %s WHERE id = %L', assignment, :'oa'), expected_client) FROM wf_proof.cols ORDER BY n;
SELECT wf_proof.attempt('13c', 'admin session', 'setting ' || col || ' on a real other-vendor item is refused',
  format('UPDATE public.items SET %s WHERE id = %L', assignment, :'real_pos'), expected_client) FROM wf_proof.cols ORDER BY n;
SELECT wf_proof.become('authenticated', :'staff_user');
SELECT wf_proof.attempt('13c-emp', 'employee session', 'setting ' || col || ' on another vendor''s item has no effect (no row is updated without an employee UPDATE policy on items; with one, exactly the guard''s error)',
  format('UPDATE public.items SET %s WHERE id = %L', assignment, :'oa'), expected_client) FROM wf_proof.cols ORDER BY n;
SELECT wf_proof.become('authenticated', :'other_vendor_user');
SELECT wf_proof.attempt('13c', 'the other vendor''s own login', 'setting ' || col || ' on its own item is refused',
  format('UPDATE public.items SET %s WHERE id = %L', assignment, :'oa'), expected_client) FROM wf_proof.cols ORDER BY n;
SELECT wf_proof.become('service_role', NULL);
SELECT wf_proof.attempt('13c', 'service_role', 'setting ' || col || ' on another vendor''s item is refused',
  format('UPDATE public.items SET %s WHERE id = %L', assignment, :'oa'), expected_client) FROM wf_proof.cols ORDER BY n;
SELECT wf_proof.attempt('13c', 'service_role', 'setting ' || col || ' on a real other-vendor item is refused',
  format('UPDATE public.items SET %s WHERE id = %L', assignment, :'real_pos'), expected_client) FROM wf_proof.cols ORDER BY n;
SELECT wf_proof.attempt('13c', 'service_role', 'INSERTing an other-vendor item with sync_enabled is refused',
  format($$INSERT INTO public.items (consignor_id, sku, name, price, quantity, sync_enabled) VALUES (%L, 'SHOPTEST-WFINS', 'x', 1, 1, true)$$,
         :'other_consignor'), 'err:P0001:Shopify sync is limited to the configured vendor');
SELECT wf_proof.attempt('13c', 'service_role', 'moving a synced Alywillow item to another vendor is refused',
  format('UPDATE public.items SET consignor_id = %L WHERE id = %L', :'other_consignor', :'i1'),
  'err:P0001:Shopify sync is limited to the configured vendor');
SELECT wf_proof.become('anon', NULL);
SELECT wf_proof.attempt('13c', 'anon session', 'setting sync_enabled on another vendor''s item has no effect (no row is visible to anon for update)',
  format('UPDATE public.items SET sync_enabled = true WHERE id = %L', :'oa'), 'ok:0');
RESET ROLE;
SELECT wf_proof.fp_other_items() = (SELECT v FROM wf_proof.baseline WHERE k = 'other_items_fp') AS same_c \gset
SELECT is(result, expected, who || ': ' || what) FROM wf_proof.attempts WHERE grp = '13c' ORDER BY seq;
SELECT ok(result IN ('ok:0', expected), who || ': ' || what) FROM wf_proof.attempts WHERE grp = '13c-emp' ORDER BY seq;
SELECT is(:'same_c'::boolean, TRUE, '13c: every other-vendor item is byte-identical after all those attempts');
ROLLBACK TO SAVEPOINT n13c;
SELECT * FROM wf_proof.check_phase('phase 13c (direct sync-column writes on other vendors'' items)', 2, 3);

-- 13d. Saving a config for a different consignor.
SAVEPOINT n13d;
SELECT wf_proof.become('authenticated', :'admin_user');
SELECT wf_proof.attempt('13d', 'admin session', 'saving a config for a different consignor is refused',
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active) VALUES ('wf-other-store', 'l', %L, true)$$, :'other_consignor'),
  'err:23514:new row for relation "shopify_config" violates check constraint "shopify_config_consignor_is_alywillow"');
SELECT wf_proof.attempt('13d', 'admin session', 'pointing the saved config at a different consignor is refused',
  format($$UPDATE public.shopify_config SET consignor_id = %L WHERE is_active$$, :'other_consignor'),
  'err:23514:new row for relation "shopify_config" violates check constraint "shopify_config_consignor_is_alywillow"');
SELECT wf_proof.become('service_role', NULL);
SELECT wf_proof.attempt('13d', 'service_role', 'saving a config for a different consignor is refused',
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active) VALUES ('wf-other-store', 'l', %L, true)$$, :'other_consignor'),
  'err:23514:new row for relation "shopify_config" violates check constraint "shopify_config_consignor_is_alywillow"');
SELECT wf_proof.attempt('13d', 'service_role', 'pointing the saved config at a different consignor is refused',
  format($$UPDATE public.shopify_config SET consignor_id = %L WHERE is_active$$, :'other_consignor'),
  'err:23514:new row for relation "shopify_config" violates check constraint "shopify_config_consignor_is_alywillow"');
SELECT wf_proof.become('authenticated', :'other_vendor_user');
SELECT wf_proof.attempt('13d', 'the other vendor''s own login', 'saving a config for itself is refused',
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active) VALUES ('wf-other-store', 'l', %L, true)$$, :'other_consignor'),
  'err:42501:new row violates row-level security policy for table "shopify_config"');
SELECT wf_proof.become('authenticated', :'staff_user');
SELECT wf_proof.attempt('13d', 'employee session', 'saving a config for another vendor is refused',
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active) VALUES ('wf-other-store', 'l', %L, true)$$, :'other_consignor'),
  'err:42501:new row violates row-level security policy for table "shopify_config"');
SELECT wf_proof.become('anon', NULL);
SELECT wf_proof.attempt('13d', 'anon session', 'saving a config is refused',
  format($$INSERT INTO public.shopify_config (store_name, location_id, consignor_id, is_active) VALUES ('wf-other-store', 'l', %L, true)$$, :'aly'),
  'err:42501:new row violates row-level security policy for table "shopify_config"');
RESET ROLE;
SELECT is(result, expected, who || ': ' || what) FROM wf_proof.attempts WHERE grp = '13d' ORDER BY seq;
SELECT is((SELECT count(*)::int FROM public.shopify_config WHERE consignor_id IS DISTINCT FROM :'aly'), 0,
  '13d: no config exists for any consignor but Alywillow');
ROLLBACK TO SAVEPOINT n13d;
SELECT * FROM wf_proof.check_phase('phase 13d (config for another consignor)', 2, 3);

-- 13e. Another vendor's own login and an anon session calling each admin/service function.
SAVEPOINT n13e;
INSERT INTO wf_proof.fns VALUES
  (1,  'snapshot_shopify_sync', $$SELECT public.snapshot_shopify_sync('[]'::jsonb, NULL)$$),
  (2,  'link_shopify_items', format($$SELECT public.link_shopify_items(%L::uuid, '[]'::jsonb)$$, :'setup_batch')),
  (3,  'enable_shopify_item_sync', format($$SELECT public.enable_shopify_item_sync(%L, 1, now())$$, :'i1')),
  (4,  'restore_shopify_sync_snapshot', format($$SELECT public.restore_shopify_sync_snapshot(%L::uuid, true)$$, :'setup_batch')),
  (5,  'queue_shopify_reversal', $$SELECT public.queue_shopify_reversal(ARRAY[]::uuid[])$$),
  (6,  'set_shopify_sync_paused', $$SELECT public.set_shopify_sync_paused(true, 'x')$$),
  (7,  'retry_shopify_outbox', $$SELECT public.retry_shopify_outbox(gen_random_uuid())$$),
  (8,  'void_shopify_outbox', $$SELECT public.void_shopify_outbox(gen_random_uuid())$$),
  (9,  'resolve_shopify_outbox', $$SELECT public.resolve_shopify_outbox(gen_random_uuid(), 'delivered')$$),
  (10, 'apply_shopify_inventory_level', $$SELECT public.apply_shopify_inventory_level('x', 1, now(), 'webhook')$$),
  (11, 'claim_shopify_outbox', $$SELECT * FROM public.claim_shopify_outbox(1)$$),
  (12, 'complete_shopify_outbox', $$SELECT public.complete_shopify_outbox(gen_random_uuid(), 1, now())$$),
  (13, 'fail_shopify_outbox', $$SELECT public.fail_shopify_outbox(gen_random_uuid(), 'e', 'retryable')$$),
  (14, 'release_shopify_outbox', $$SELECT public.release_shopify_outbox(gen_random_uuid(), now())$$),
  (15, 'shopify_outbox_housekeeping', $$SELECT public.shopify_outbox_housekeeping()$$),
  (16, 'shopify_reconcile_candidates', $$SELECT * FROM public.shopify_reconcile_candidates('[]'::jsonb)$$),
  (17, 'shopify_linked_item_count', $$SELECT public.shopify_linked_item_count()$$),
  (18, 'shopify_recent_alert_exists', $$SELECT public.shopify_recent_alert_exists('sync_paused')$$),
  (19, 'shopify_outbox_row_eligible', $$SELECT public.shopify_outbox_row_eligible(gen_random_uuid(), 'x', NULL)$$),
  (20, 'shopify_undelivered_delta', $$SELECT public.shopify_undelivered_delta(gen_random_uuid())$$),
  (21, 'kick_shopify_sync_worker', $$SELECT public.kick_shopify_sync_worker()$$),
  (22, 'shopify_mark_reconcile_run', $$SELECT public.shopify_mark_reconcile_run()$$);

SELECT count(*) AS outbox_before FROM public.shopify_outbox \gset
SELECT count(*) AS alerts_before FROM public.shopify_sync_alerts \gset
SELECT wf_proof.become('authenticated', :'other_vendor_user');
SELECT wf_proof.attempt('13e', 'the other vendor''s own login', fname || ' is refused', call,
  'err:42501:permission denied for function ' || fname) FROM wf_proof.fns ORDER BY n;
SELECT wf_proof.try('SELECT public.shopify_sync_status()') AS vendor_status_try,
       (SELECT count(*) FROM public.shopify_outbox) AS vendor_outbox_rows,
       (SELECT count(*) FROM public.shopify_sync_snapshots) AS vendor_snapshot_rows,
       (SELECT count(*) FROM public.shopify_sync_alerts) AS vendor_alert_rows,
       (SELECT count(*) FROM public.shopify_webhook_events) AS vendor_event_rows \gset
SELECT public.shopify_sync_status() IS NULL AS vendor_status_null \gset
SELECT wf_proof.attempt('13e', 'the other vendor''s own login', 'shopify_snapshot_batches is refused',
  'SELECT * FROM public.shopify_snapshot_batches(5)', 'err:P0001:Only an admin can list recovery points');
SELECT wf_proof.attempt('13e', 'the other vendor''s own login', 'shopify_stranded_outbox is refused',
  'SELECT * FROM public.shopify_stranded_outbox(5)', 'err:P0001:Only an admin can list stranded changes');
SELECT wf_proof.attempt('13e', 'the other vendor''s own login', 'writing straight into shopify_outbox is refused',
  format($$INSERT INTO public.shopify_outbox (item_id, shopify_inventory_item_id, delta) VALUES (%L, 'x', 1)$$, :'oa'),
  'err:42501:permission denied for table shopify_outbox');
SELECT wf_proof.become('anon', NULL);
SELECT wf_proof.attempt('13e', 'anon session', fname || ' is refused', call,
  'err:42501:permission denied for function ' || fname) FROM wf_proof.fns ORDER BY n;
SELECT wf_proof.attempt('13e', 'anon session', 'shopify_sync_status is refused', 'SELECT public.shopify_sync_status()',
  'err:42501:permission denied for function shopify_sync_status');
SELECT wf_proof.attempt('13e', 'anon session', 'adjust_synced_item_quantity is refused',
  format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', gen_random_uuid())$$, :'i1'), 'err:42501:permission denied for function adjust_synced_item_quantity');
SELECT wf_proof.attempt('13e', 'anon session', 'shopify_snapshot_batches is refused', 'SELECT * FROM public.shopify_snapshot_batches(5)',
  'err:42501:permission denied for function shopify_snapshot_batches');
SELECT wf_proof.attempt('13e', 'anon session', 'shopify_stranded_outbox is refused', 'SELECT * FROM public.shopify_stranded_outbox(5)',
  'err:42501:permission denied for function shopify_stranded_outbox');
SELECT wf_proof.attempt('13e', 'anon session', 'reading shopify_outbox is refused', 'SELECT * FROM public.shopify_outbox',
  'err:42501:permission denied for table shopify_outbox');
SELECT wf_proof.attempt('13e', 'anon session', 'reading shopify_sync_snapshots is refused', 'SELECT * FROM public.shopify_sync_snapshots',
  'err:42501:permission denied for table shopify_sync_snapshots');
RESET ROLE;
SELECT is(result, expected, who || ': ' || what) FROM wf_proof.attempts WHERE grp = '13e' ORDER BY seq;
SELECT is(:'vendor_status_null'::boolean, TRUE, '13e: the other vendor''s login gets nothing from shopify_sync_status');
SELECT is(:'vendor_outbox_rows' || '/' || :'vendor_snapshot_rows' || '/' || :'vendor_alert_rows' || '/' || :'vendor_event_rows', '0/0/0/0',
  '13e: the other vendor''s login can read no outbox, recovery point, alert or webhook row');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox), :outbox_before::int, '13e: the refused calls changed the outbox not at all');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_alerts), :alerts_before::int, '13e: the refused calls raised no alert');
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), FALSE, '13e: nobody could pause the sync');
ROLLBACK TO SAVEPOINT n13e;
SELECT * FROM wf_proof.check_phase('phase 13e (other vendor and anon calling admin/service RPCs)', 2, 3);

-- 13f. The old behaviour of ordinary items is untouched; a mixed sale touches the other vendor's item only by what it sold.
SAVEPOINT n13f;
SELECT wf_proof.become('authenticated', :'admin_user');
SELECT wf_proof.attempt('13f', 'admin session', 'a fixture other-vendor item at zero still cannot be sold',
  format($$SELECT public.create_pos_sale_with_items('{"subtotal":12,"tax_amount":0,"total":12,"payment_method":"cash","cash_tendered":12}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'x', 'name', 'x', 'price', 12, 'quantity', 1, 'commission_split', 0.6)))$$,
    :'oz', :'other_consignor'), 'err:23514:Insufficient inventory for one or more POS sale items.');
SELECT wf_proof.attempt('13f', 'admin session', 'a real other-vendor item at zero still cannot be sold',
  format($$SELECT public.create_pos_sale_with_items('{"subtotal":12,"tax_amount":0,"total":12,"payment_method":"cash","cash_tendered":12}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'x', 'name', 'x', 'price', 12, 'quantity', 1, 'commission_split', 0.6)))$$,
    :'real_zero', :'real_zero_consignor'), 'err:23514:Insufficient inventory for one or more POS sale items.');
SELECT wf_proof.attempt('13f', 'admin session', 'selling more than a real other-vendor item holds is still refused',
  format($$SELECT public.create_pos_sale_with_items('{"subtotal":12,"tax_amount":0,"total":12,"payment_method":"cash","cash_tendered":12}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'x', 'name', 'x', 'price', 12, 'quantity', %s, 'commission_split', 0.6)))$$,
    :'real_pos', :'real_pos_consignor', :real_pos_qty + 1), 'err:23514:Insufficient inventory for one or more POS sale items.');
-- The old direct write still works on ordinary items, for every session that could write before.
SELECT wf_proof.attempt('13f', 'admin session', 'a direct quantity write on an ordinary item still works',
  format('UPDATE public.items SET quantity = 77 WHERE id = %L', :'oa'), 'ok:1');
SELECT quantity AS q_oa_admin FROM public.items WHERE id = :'oa' \gset
SELECT wf_proof.become('authenticated', :'other_vendor_user');
SELECT wf_proof.attempt('13f', 'the other vendor''s own login', 'a direct quantity write on its own ordinary item still works',
  format('UPDATE public.items SET quantity = 78 WHERE id = %L', :'oa'), 'ok:1');
SELECT quantity AS q_oa_vendor FROM public.items WHERE id = :'oa' \gset
SELECT wf_proof.become('authenticated', :'staff_user');
SELECT wf_proof.attempt('13f', 'employee session', 'an ordinary item can still be sold at the register',
  format($$SELECT public.create_pos_sale_with_items('{"subtotal":12,"tax_amount":0,"total":12,"payment_method":"cash","cash_tendered":12}'::jsonb,
    jsonb_build_array(jsonb_build_object('item_id', %L, 'consignor_id', %L, 'sku', 'x', 'name', 'x', 'price', 12, 'quantity', 1, 'commission_split', 0.6)))$$,
    :'oa', :'other_consignor'), 'ok:1');
SELECT quantity AS q_oa_emp FROM public.items WHERE id = :'oa' \gset
RESET ROLE;
SELECT count(*) AS outbox_after_old FROM public.shopify_outbox WHERE item_id = :'oa' \gset
SELECT is(result, expected, who || ': ' || what) FROM wf_proof.attempts WHERE grp = '13f' ORDER BY seq;
SELECT is(:q_oa_admin::int || '/' || :q_oa_vendor::int || '/' || :q_oa_emp::int, '77/78/77',
  '13f: the admin write (77) and the vendor write (78) took effect, and a register sale then took 1 off the ordinary item (77)');
SELECT is(:outbox_after_old::int, 0, '13f: those writes and that sale queued nothing for Shopify');
ROLLBACK TO SAVEPOINT n13f;
SELECT * FROM wf_proof.check_phase('phase 13f (old behaviour of ordinary items, rolled back)', 2, 3);

SAVEPOINT n13g;
-- One mixed sale: one synced Alywillow item and one REAL other-vendor item (2 units).
SELECT quantity AS aly_before FROM public.items WHERE id = :'i12' \gset
SELECT count(*) AS outbox_before_mixed FROM public.shopify_outbox \gset
SELECT wf_proof.become('authenticated', :'admin_user');
SELECT (public.create_pos_sale_with_items(
  '{"subtotal":30,"tax_amount":0,"total":30,"payment_method":"cash","cash_tendered":30}'::jsonb,
  jsonb_build_array(
    jsonb_build_object('item_id', :'i12', 'consignor_id', :'aly', 'sku', 'WF12', 'name', 'mixed synced', 'price', 10, 'quantity', 1, 'commission_split', 0.6),
    jsonb_build_object('item_id', :'real_pos', 'consignor_id', :'real_pos_consignor', 'sku', 'WFR', 'name', 'mixed ordinary', 'price', 10, 'quantity', 2, 'commission_split', 0.6)))).id AS mixed_sale \gset
RESET ROLE;
SELECT quantity AS real_after FROM public.items WHERE id = :'real_pos' \gset
SELECT (SELECT quantity FROM public.items WHERE id = :'i12') AS aly_after,
       (SELECT count(*) FROM public.shopify_outbox WHERE item_id = :'real_pos') AS real_rows,
       (SELECT count(*) FROM public.shopify_outbox WHERE item_id = :'i12' AND delta = -1 AND reason = 'sale' AND status = 'pending') AS aly_rows,
       (SELECT count(*) FROM public.shopify_outbox) - :outbox_before_mixed AS rows_added,
       (SELECT count(*) FROM public.shopify_outbox o JOIN public.items i ON i.id = o.item_id WHERE i.consignor_id IS DISTINCT FROM :'aly') AS other_rows \gset
ROLLBACK TO SAVEPOINT n13g;
SELECT is(:real_after::int, :real_pos_qty::int - 2, '13g: the mixed sale changed the other vendor''s item by exactly the 2 units sold');
SELECT is(:real_rows::int, 0, '13g: ... and queued no change for it');
SELECT is(:aly_after::int, :aly_before::int - 1, '13g: ... and took 1 off the synced Alywillow item');
SELECT is(:aly_rows::int, 1, '13g: ... which queued exactly one change');
SELECT is(:rows_added::int, 1, '13g: the whole mixed sale added exactly one outbox row');
SELECT is(:other_rows::int, 0, '13g: no outbox row refers to any other vendor''s item');
SELECT is((SELECT quantity FROM public.items WHERE id = :'real_pos'), :real_pos_qty::int, '13g: rolled back, the real other-vendor item is back to its baseline quantity');
SELECT * FROM wf_proof.check_phase('phase 13f/g (old behaviour and the mixed sale, rolled back)', 2, 3);

-- ===========================================================================
-- PHASE 13h: a pack, end to end. A synced item becomes a pack of 12 through shopify_sync_packs (real run),
-- sells 2 through create_pos_sale_with_items, and is refunded through adjust_synced_item_quantity with
-- reason refund_restock (the path the refund screen uses). Rolled back.
-- ===========================================================================
SAVEPOINT n13h;
SELECT (SELECT item_id FROM wf_proof.levels WHERE rn = 30) AS single_id,
       (SELECT item_id FROM wf_proof.levels WHERE rn = 31) AS pack_id \gset
SELECT shopify_inventory_item_id AS single_inv FROM public.items WHERE id = :'single_id' \gset
SELECT shopify_inventory_item_id AS pack_inv FROM public.items WHERE id = :'pack_id' \gset
SELECT quantity AS single_before FROM public.items WHERE id = :'single_id' \gset
SELECT count(*) AS single_rows_before FROM public.shopify_outbox WHERE item_id = :'single_id' \gset
SELECT is((SELECT sync_enabled FROM public.items WHERE id = :'pack_id'), TRUE, '13h: the item that will become a pack is synced');

SELECT wf_proof.become('service_role', NULL);
SELECT public.shopify_sync_packs(
  jsonb_build_array(jsonb_build_object('inventory_item_id', :'pack_inv', 'component_inventory_item_id', :'single_inv',
                                       'pack_size', 12, 'multi_component', FALSE)), FALSE)->0->>'change' AS pack_change \gset
RESET ROLE;
SELECT is(:'pack_change'::text, 'became_pack', '13h: shopify_sync_packs made the item a pack');
SELECT is((SELECT pack_of_item_id FROM public.items WHERE id = :'pack_id'), :'single_id'::uuid, '13h: the pack points at its single');
SELECT is((SELECT pack_size FROM public.items WHERE id = :'pack_id'), 12, '13h: the pack size is 12');
SELECT is((SELECT quantity FROM public.items WHERE id = :'pack_id'), floor(:single_before::numeric / 12)::int,
  '13h: the pack shows floor(single / 12)');

SELECT wf_proof.become('authenticated', :'admin_user');
SELECT (public.create_pos_sale_with_items(
  '{"subtotal":200,"tax_amount":0,"total":200,"payment_method":"cash","cash_tendered":200}'::jsonb,
  jsonb_build_array(
    jsonb_build_object('item_id', :'pack_id', 'consignor_id', :'aly', 'sku', 'WF-PACK', 'name', 'wf pack of 12',
                       'price', 100, 'quantity', 2, 'commission_split', 0.6)))).id AS pack_sale \gset
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'single_id'), :single_before::int - 24,
  '13h: selling 2 packs took 24 (qty x size) off the single');
SELECT is((SELECT quantity FROM public.items WHERE id = :'pack_id'), floor((:single_before::numeric - 24) / 12)::int,
  '13h: the pack shows the floor of the new single');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'single_id' AND delta = -24 AND reason = 'sale' AND status = 'pending'), 1,
  '13h: exactly one change was queued for the single, of -24');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'pack_id' AND status <> 'voided'), 0,
  '13h: nothing live was queued for the pack');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'single_id') - :single_rows_before::int, 1,
  '13h: the sale added exactly one row for the single');

SELECT wf_proof.become('authenticated', :'admin_user');
SELECT public.adjust_synced_item_quantity(:'pack_id'::uuid, 2, 'refund_restock', gen_random_uuid()) AS refund_result \gset
RESET ROLE;
SELECT is((SELECT quantity FROM public.items WHERE id = :'single_id'), :single_before::int,
  '13h: refunding the 2 packs put the 24 back on the single');
SELECT is((SELECT quantity FROM public.items WHERE id = :'pack_id'), floor(:single_before::numeric / 12)::int,
  '13h: the pack is back to the floor of the original single');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'single_id' AND delta = 24 AND reason = 'refund_restock' AND status = 'pending'), 1,
  '13h: exactly one change of +24 was queued for the single');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE item_id = :'pack_id' AND status <> 'voided'), 0,
  '13h: still nothing live for the pack after the refund');
SELECT is((SELECT COALESCE(sum(delta), 0)::int FROM public.shopify_outbox
           WHERE item_id = :'single_id' AND status = 'pending' AND reason IN ('sale', 'refund_restock')
             AND delta IN (-24, 24)), 0, '13h: the queued changes for the single net to zero');
ROLLBACK TO SAVEPOINT n13h;
SELECT * FROM wf_proof.check_phase('phase 13h (a pack sold and refunded, rolled back)', 2, 3);

-- ===========================================================================
-- PHASE 14: restore the SETUP recovery point with "discard" ticked.
-- ===========================================================================
-- Before: a change is in flight, so the restore must refuse (admin procedure: pause, wait, restore).
SELECT count(*) AS undelivered_before FROM public.shopify_outbox WHERE status IN ('pending', 'failed', 'needs_review') \gset
SELECT count(*) AS sent_before FROM public.shopify_outbox WHERE status = 'sent' \gset
SELECT wf_proof.become('service_role', NULL);
SELECT id AS c_restore FROM public.claim_shopify_outbox(1) \gset
SELECT wf_proof.try(format($$SELECT public.restore_shopify_sync_snapshot(%L::uuid, true)$$, :'setup_batch')) AS restore_while_sending \gset
RESET ROLE;
SELECT is(:'restore_while_sending'::text, 'err:P0001:Shopify sync changes are being sent; try again in a moment',
  'phase 14: a restore is refused while a change is being sent');
SELECT is((SELECT count(*)::int FROM public.items WHERE consignor_id = :'aly' AND sync_enabled), :aly_count::int,
  'phase 14: the refused restore left every item synced');
SELECT cmp_ok(:undelivered_before::int, '>=', 3, 'phase 14: undelivered changes exist before the restore (the retry, the resend and the reversal)');
-- FIXTURE: the claim is 3 minutes old (time cannot pass inside this transaction).
UPDATE public.shopify_outbox SET claimed_at = now() - interval '3 minutes' WHERE id = :'c_restore';

SELECT wf_proof.become('service_role', NULL);
SELECT public.restore_shopify_sync_snapshot(:'setup_batch'::uuid, TRUE)::text AS restore_result \gset
RESET ROLE;

SELECT diag('restore result: ' || :'restore_result');
SELECT is((:'restore_result'::jsonb)->>'restored', :aly_count::text, 'phase 14: restore reports every Alywillow item restored (all had been synced)');
SELECT is((:'restore_result'::jsonb)->>'voided', :undelivered_before::text,
  'phase 14: "discard" voided every undelivered change (the in-flight one was requeued first)');
SELECT is((:'restore_result'::jsonb)->>'unvoided', '0', 'phase 14: nothing was un-voided (the setup point listed no changes)');

-- Step 4 proof: the setup recovery point's stored rows and the live Alywillow items agree on quantity,
-- sync_enabled and every shopify_* column - in both directions.
CREATE TEMP TABLE wf_setup_rows AS
SELECT s.item_id AS id,
       (s.item_row->>'quantity')::integer AS quantity,
       COALESCE((s.item_row->>'sync_enabled')::boolean, false) AS sync_enabled,
       s.item_row->>'shopify_product_id' AS shopify_product_id,
       s.item_row->>'shopify_variant_id' AS shopify_variant_id,
       s.item_row->>'shopify_inventory_item_id' AS shopify_inventory_item_id,
       (s.item_row->>'shopify_available')::integer AS shopify_available,
       (s.item_row->>'shopify_level_updated_at')::timestamptz AS shopify_level_updated_at
FROM public.shopify_sync_snapshots s WHERE s.batch_id = :'setup_batch';
CREATE TEMP TABLE wf_live_rows AS
SELECT id, quantity, COALESCE(sync_enabled, false) AS sync_enabled, shopify_product_id, shopify_variant_id,
       shopify_inventory_item_id, shopify_available, shopify_level_updated_at
FROM public.items WHERE consignor_id = :'aly';

SELECT is((SELECT count(*)::int FROM wf_setup_rows), :aly_count::int, 'step 4: the comparison covers every Alywillow item (setup side)');
SELECT is((SELECT count(*)::int FROM wf_live_rows), :aly_count::int, 'step 4: the comparison covers every Alywillow item (live side)');
SELECT is((SELECT count(*)::int FROM (SELECT * FROM wf_setup_rows EXCEPT SELECT * FROM wf_live_rows) d), 0,
  'step 4: EXCEPT (setup point minus live items) on quantity, sync_enabled and all shopify_* columns returns zero rows');
SELECT is((SELECT count(*)::int FROM (SELECT * FROM wf_live_rows EXCEPT SELECT * FROM wf_setup_rows) d), 0,
  'step 4: EXCEPT (live items minus setup point) on quantity, sync_enabled and all shopify_* columns returns zero rows');
SELECT is((SELECT count(*)::int FROM public.items WHERE consignor_id = :'aly' AND (sync_enabled IS TRUE
           OR shopify_product_id IS NOT NULL OR shopify_variant_id IS NOT NULL OR shopify_inventory_item_id IS NOT NULL
           OR shopify_available IS NOT NULL OR shopify_level_updated_at IS NOT NULL)), 0,
  'step 4: no Alywillow item is synced, linked or carries a Shopify level any more');
SELECT is((SELECT count(*)::int FROM public.items i JOIN wf_proof.levels l ON l.item_id = i.id WHERE i.quantity IS DISTINCT FROM l.orig_qty), 0,
  'step 4: every Alywillow quantity is back to the value it had before the sync was set up');

-- Informational only (not asserted): restore does not reset last_sync_source / last_synced_at.
SELECT diag('after restore, Alywillow items still carrying last_sync_source: ' ||
  (SELECT count(*) FROM public.items WHERE consignor_id = :'aly' AND last_sync_source IS NOT NULL)
  || ' (sync_log restore rows: ' || (SELECT count(*) FROM public.sync_log WHERE direction = 'restore') || ')');

-- What the code does with queued changes of sync-off items (assertion of the documented behaviour).
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status IN ('pending', 'failed', 'needs_review', 'sending')), 0,
  'step 4: no change that could still be sent is left: restore with discard voids every undelivered change of the restored items');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status = 'voided' AND voided_by_restore_batch IS NOT NULL),
  :undelivered_before::int, 'step 4: each discarded change is stamped with the restore''s own recovery point');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status = 'voided' AND reason = 'reversal'), 1,
  'step 4: including the reversal, the one kind of change the claim rule would still send for a sync-off item');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox o WHERE o.status = 'pending'
           AND public.shopify_outbox_row_eligible(o.item_id, o.shopify_inventory_item_id, o.reason)), 0,
  'step 4: no pending change is eligible to be sent');
SELECT is((SELECT count(*)::int FROM public.shopify_outbox WHERE status = 'sent'), :sent_before::int,
  'step 4: the history of delivered changes was left alone');
SELECT is((SELECT sync_paused FROM public.shopify_config WHERE is_active), TRUE, 'step 4: sync is paused after the restore');
SELECT is((SELECT paused_reason FROM public.shopify_config WHERE is_active), 'Snapshot restore of ' || :'setup_batch',
  'step 4: the pause names the restored recovery point');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_alerts WHERE kind = 'sync_paused' AND detail->>'batch_id' = :'setup_batch'), 1,
  'step 4: the restore raised a sync_paused alert');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots WHERE note = 'pre-restore of ' || :'setup_batch'), :aly_count::int,
  'step 4: the restore first took a pre-restore recovery point of every Alywillow item');
SELECT is((SELECT count(*)::int FROM public.shopify_sync_snapshots s JOIN public.items i ON i.id = s.item_id
           WHERE s.note = 'pre-restore of ' || :'setup_batch' AND i.consignor_id IS DISTINCT FROM :'aly'), 0,
  'step 4: ... which holds no other vendor''s item');
SELECT * FROM wf_proof.check_phase('phase 14 (after restoring the setup point with discard)', 2, 3);

-- After the restore: the system behaves as it did before the sync was set up, and stays inert on resume.
SAVEPOINT n14b;
SELECT wf_proof.become('service_role', NULL);
SELECT public.set_shopify_sync_paused(FALSE, NULL);
SELECT count(*) AS claimed_after_restore FROM public.claim_shopify_outbox(500) \gset
SELECT wf_proof.become('authenticated', :'admin_user');
SELECT wf_proof.attempt('14b', 'admin session', 'adjust_synced_item_quantity on a restored Alywillow item is refused (not synced)',
  format($$SELECT public.adjust_synced_item_quantity(%L, 1, 'manual_edit', gen_random_uuid())$$, :'i1'), 'err:P0001:Item is not synced with Shopify');
SELECT wf_proof.attempt('14b', 'admin session', 'a direct quantity write on a restored Alywillow item works again, as before the sync',
  format('UPDATE public.items SET quantity = quantity + 1 WHERE id = %L', :'i1'), 'ok:1');
SELECT shopify_sync_status() AS status_json \gset
RESET ROLE;
SELECT count(*) AS outbox_after_resume FROM public.shopify_outbox WHERE status <> 'voided' AND status <> 'sent' \gset
SELECT is(:claimed_after_restore::int, 0, 'phase 14: even resumed, the worker has nothing to send after the restore');
SELECT is(result, expected, who || ': ' || what) FROM wf_proof.attempts WHERE grp = '14b' ORDER BY seq;
SELECT is(:outbox_after_resume::int, 0, 'phase 14: a direct write on a restored item queues nothing');
SELECT is(((:'status_json'::jsonb)->>'enabled') || '/' || ((:'status_json'::jsonb)->>'linked') || '/' || ((:'status_json'::jsonb)->>'stranded'),
  '0/0/0', 'phase 14: the admin status reports 0 synced, 0 linked, 0 stranded');
ROLLBACK TO SAVEPOINT n14b;
SELECT * FROM wf_proof.check_phase('phase 14b (after the restore, resumed and written to, rolled back)', 2, 3);

SELECT * FROM finish();
ROLLBACK;
