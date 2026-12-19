#!/usr/bin/env bash
# Manual concurrency check for Alywillow packs, against the LOCAL clone only (never the hosted project).
# Session A sells one pack and holds its transaction open; session B applies a Shopify level to the
# pack's single at the same moment. Both orders, 20 rounds each. Fails on any deadlock or error.
# Creates its own fixture rows (SKU prefix PKCHK) and removes them on exit.
set -uo pipefail

DB_URL="${LOCAL_DB_URL:-postgresql://postgres:postgres@127.0.0.1:55322/postgres}"
case "$DB_URL" in
  *127.0.0.1*|*localhost*) ;;
  *) echo "Refusing to run against a non-local database: $DB_URL" >&2; exit 2 ;;
esac

ROUNDS="${ROUNDS:-20}"
ALY='3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
S='c9000000-0000-0000-0000-000000000001'
P='c9000000-0000-0000-0000-000000000002'
OUT="$(mktemp -d)"
MADE_CONFIG=0
trap 'cleanup; if [ "$MADE_CONFIG" = 1 ]; then q -c "DELETE FROM public.shopify_config WHERE store_name = '"'"'pkchk'"'"'" >/dev/null 2>&1; fi; rm -rf "$OUT"' EXIT

q() { psql "$DB_URL" --quiet --set ON_ERROR_STOP=1 -At "$@"; }

cleanup() {
  q <<SQL >/dev/null 2>&1
WITH gone AS (DELETE FROM public.sale_items WHERE item_id IN ('$S', '$P') RETURNING sale_id)
DELETE FROM public.sales WHERE id IN (SELECT sale_id FROM gone);
DELETE FROM public.shopify_outbox WHERE item_id IN ('$S', '$P');
DELETE FROM public.sync_log WHERE item_id IN ('$S', '$P');
DELETE FROM public.items WHERE id = '$P';
DELETE FROM public.items WHERE id = '$S';
SQL
}

cleanup
# The sync guards need a config row; add one only if the local clone has none, and remove it afterwards.
MADE_CONFIG="$(q -c "WITH ins AS (INSERT INTO public.shopify_config (store_name, location_id, location_name, consignor_id, is_active, sync_paused)
  SELECT 'pkchk', 'loc-pkchk', 'Concurrency check', '$ALY', TRUE, FALSE
  WHERE NOT EXISTS (SELECT 1 FROM public.shopify_config) RETURNING 1) SELECT count(*) FROM ins;")"
q <<SQL >/dev/null
INSERT INTO public.items (id, consignor_id, sku, name, price, quantity, sync_enabled, shopify_inventory_item_id, shopify_available)
VALUES ('$S', '$ALY', 'PKCHK-S', 'Concurrency single', 10, 100000, TRUE, 'inv-PKCHK-S', 100000),
       ('$P', '$ALY', 'PKCHK-P', 'Concurrency pack', 100, 8333, TRUE, 'inv-PKCHK-P', NULL);
SELECT set_config('ravenpos.pack_refresh', 'on', FALSE);
UPDATE public.items SET pack_of_item_id = '$S', pack_size = 12 WHERE id = '$P';
SQL

SVC="SELECT set_config('request.jwt.claim.role', 'service_role', TRUE);"
SALE_SQL="SELECT public.create_pos_sale_with_items('{\"subtotal\":10,\"tax_amount\":0,\"total\":10,\"payment_method\":\"cash\",\"cash_tendered\":10}'::jsonb, jsonb_build_array(jsonb_build_object('item_id', '$P', 'consignor_id', '$ALY', 'sku', 'PKCHK-P', 'name', 'Concurrency pack', 'price', 10, 'quantity', 1, 'commission_split', 0.6)));"

run_sale() {  # $1 = delay before start, $2 = log
  sleep "$1"
  psql "$DB_URL" --quiet -At -c "BEGIN; $SVC $SALE_SQL SELECT pg_sleep(2); COMMIT;" >"$2" 2>&1
}
run_apply() {  # $1 = delay before start, $2 = level, $3 = log
  sleep "$1"
  psql "$DB_URL" --quiet -At -c "BEGIN; $SVC SELECT public.apply_shopify_inventory_level('inv-PKCHK-S', $2, now(), 'webhook'); SELECT pg_sleep(2); COMMIT;" >"$3" 2>&1
}

runs=0
fail=0
for order in sale_first apply_first; do
  for i in $(seq 1 "$ROUNDS"); do
    a="$OUT/a-$order-$i.log"; b="$OUT/b-$order-$i.log"
    if [ "$order" = sale_first ]; then
      run_sale 0 "$a" & pa=$!
      run_apply 0.5 "$((90000 - i))" "$b" & pb=$!
    else
      run_apply 0 "$((90000 - i))" "$b" & pb=$!
      run_sale 0.5 "$a" & pa=$!
    fi
    wait "$pa"; wait "$pb"
    runs=$((runs + 1))
    if grep -qiE 'deadlock detected|ERROR' "$a" "$b"; then
      echo "FAIL ($order round $i):"; cat "$a" "$b"
      fail=1
    fi
  done
done

# Both changes must have landed: the pack count follows its single.
q -c "SELECT 'single=' || s.quantity || ' pack=' || p.quantity || ' expected_pack=' || floor(s.quantity::numeric / 12)::int
      FROM public.items s, public.items p WHERE s.id = '$S' AND p.id = '$P';"
mismatch="$(q -c "SELECT count(*) FROM public.items s JOIN public.items p ON p.pack_of_item_id = s.id
                  WHERE s.id = '$S' AND p.quantity <> floor(s.quantity::numeric / 12)::int;")"
if [ "$mismatch" != "0" ]; then echo "FAIL: pack count is not floor(single / 12)"; fail=1; fi
sales="$(q -c "SELECT count(*) FROM public.sale_items WHERE item_id = '$P';")"
if [ "$sales" != "$runs" ]; then echo "FAIL: expected $runs sale lines, found $sales"; fail=1; fi

if [ "$fail" -ne 0 ]; then exit 1; fi
echo "OK: $runs runs, no deadlock"
