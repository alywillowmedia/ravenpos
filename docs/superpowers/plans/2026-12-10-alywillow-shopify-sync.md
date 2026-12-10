# Alywillow ↔ Shopify Inventory Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mirror Alywillow's Shopify stock count in RavenPOS and keep both sides in step through a server-side queue, webhooks and reconciliation, without any ability to alter Shopify's catalog or touch another vendor.

**Architecture:** Postgres triggers on `items` record every quantity change to a synced item as a delta in `shopify_outbox`; a cron-driven edge function delivers deltas to Shopify idempotently. Shopify's `inventory_levels/update` webhook and a 15-minute reconcile job apply Shopify's absolute count through one SQL function that adds back undelivered deltas. All Shopify traffic goes through one allow-listed client module.

**Tech Stack:** Supabase Postgres (plpgsql, pgTAP, pg_cron, pg_net), Supabase Edge Functions (Deno), Shopify GraphQL Admin API `2026-10`, React + TypeScript (Vite), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-alywillow-shopify-sync-design.md` — read it first; this plan argues from it.

## Global Constraints

- Alywillow consignor id: `3b8c16cc-b807-4c03-a9ed-de7bdb74ead8`. Every write to `items` made by this feature filters on it.
- Never `DELETE FROM items`. Never unlink or delete in response to a Shopify-side disappearance; flag only.
- Shopify scopes, exactly: `read_products`, `read_inventory`, `write_inventory`, `read_locations`. Any other granted scope means refuse to run.
- Shopify operations allowed: read queries, `inventoryAdjustQuantities`, `webhookSubscriptionCreate`, `webhookSubscriptionDelete`. Nothing else, and only from `supabase/functions/_shared/shopifySync/client.ts`.
- Shopify API version constant: `2026-10`. GraphQL only.
- Outbound is deltas only. `inventorySetQuantities` must not appear anywhere.
- Numbers from the spec: circuit breaker 25 items; quiet window 2 minutes; `sending` rows requeued after 2 minutes; automatic retries stop 12 hours after `first_attempt_at`; Shopify idempotency window 24 hours; pilot size 5; reconcile every 15 minutes; worker every minute.
- Behaviour for items with `sync_enabled = false` must not change anywhere. Where shared code branches, the non-synced branch is the existing code, unmodified.
- Modules under `supabase/functions/_shared/shopifySync/` are plain TypeScript: no `Deno.*`, no URL imports, relative imports end in `.ts`. Dependencies (`fetch`, `now`, database access) are injected so Vitest can run them under Node.
- Migrations go in `supabase/migrations/` with the timestamp prefix convention (`20261210HHMMSS_name.sql`), idempotent where practical.
- SQL tests are pgTAP files in `supabase/tests/`, wrapped in `BEGIN; … ROLLBACK;`, following `supabase/tests/gift_card_batches.sql`. Role impersonation follows `supabase/tests/employee_access_rls.sql`.
- Work on a new branch `alywillow-shopify-sync` cut from `main` (the current checkout is on an unrelated branch).
- Commit messages: no `Co-Authored-By` or other attribution trailer (it breaks Vercel builds).
- Spec stage 7 (creating RavenPOS items for unmatched Shopify variants) is not built by this plan; it waits for Jonah's decision after the first link preview.
- **This plan stops at a locally verified build.** Do not run `supabase db push`, `supabase functions deploy`, or anything against the linked project or any real Shopify store. Production rollout is the runbook in Task 14, run by Jonah.

## Review Focus

Conditions the spec implies but does not spell out, most likely first. Each has a test in the task named.

1. Shopify barcodes that differ from RavenPOS SKUs only by case or surrounding spaces must match; a barcode on two variants must never link (Task 6).
2. A webhook whose `available` is `null` (inventory not tracked) or that is for another location must be acknowledged with 200 and change nothing (Task 8).
3. Shopify throttling (`429` or a `THROTTLED` error) is a retry-later, not a refusal: no `failed` row, no alert (Tasks 5, 7).
4. An access token that expires mid-run (`401`) is refreshed once and the call repeated (Task 5).
5. A RavenPOS item deleted while it has undelivered outbox rows: the rows are still delivered using the inventory item id copied onto them (Tasks 2, 7).

---

## File Structure

```
supabase/migrations/
  20261210120000_shopify_sync_foundation.sql      tables, columns, link guard, RLS
  20261210121000_shopify_sync_quantity_paths.sql  write guard, outbox trigger, adjust RPC
  20261210122000_shopify_sync_core_rpcs.sql       apply / claim / complete / fail / candidates / status
  20261210123000_shopify_sync_rollout_rpcs.sql    snapshot / link / enable / restore / reversal / pause
  20261210124000_synced_items_sell_below_zero.sql sale RPC condition
  20261210125000_shopify_sync_cron.sql            pg_cron jobs
supabase/tests/
  shopify_sync_guards.sql  shopify_sync_quantity_paths.sql  shopify_sync_core.sql
  shopify_sync_rollout.sql  shopify_sync_sell_below_zero.sql
supabase/functions/_shared/shopifySync/
  types.ts      shared types and constants
  client.ts     the only code that talks to Shopify
  matching.ts   link preview
  alerts.ts     record + email an alert
  worker.ts     outbox delivery
  webhook.ts    inbound webhook handling
  reconcile.ts  compare and correct
  admin.ts      admin actions (rollout, pause/resume, retries, reversal)
supabase/functions/
  shopify-sync-worker/index.ts   shopify-reconcile/index.ts   shopify-sync-admin/index.ts   (new, thin wiring)
  shopify-webhook/index.ts       (replaced, thin wiring)
  push-to-shopify/index.ts       (stub)   import-shopify-products, force-sync-from-shopify, get-shopify-locations (410)
  _shared/shopify.ts             (deleted)
tests/shopify/
  client.test.ts matching.test.ts worker.test.ts webhook.test.ts reconcile.test.ts admin.test.ts
  allowList.test.ts retiredPaths.test.ts syncedQuantity.test.ts
src/lib/syncedQuantity.ts        pure helpers for the synced-item branch
src/hooks/useShopifySync.ts      admin page data + actions
src/pages/ShopifySetup.tsx, src/pages/Integrations.tsx, src/components/integrations/ShopifySync.tsx  (rebuilt)
docs/SHOPIFY_SYNC.md             (rewritten: how it works + rollout runbook + restore)
```

---

### Task 1: Schema foundation and link guard

**Files:**
- Create: `supabase/migrations/20261210120000_shopify_sync_foundation.sql`
- Create: `supabase/tests/shopify_sync_guards.sql`
- Modify: `scripts/local-supabase-clone.sh` (add `test_shopify` command, mirroring `test_payouts` at lines 289-310, that applies the six new migrations if absent and runs every `supabase/tests/shopify_sync_*.sql`)
- Modify: `package.json` (script `"local:test:shopify": "bash scripts/local-supabase-clone.sh test-shopify"`)

**Interfaces — Produces:**
- `shopify_config`: add `consignor_id uuid NOT NULL REFERENCES consignors(id)` with `CHECK (consignor_id = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8')`, `sync_paused boolean NOT NULL DEFAULT true`, `paused_reason text`, `paused_at timestamptz`, `webhook_subscription_id text`; drop `webhook_secret`, `consignor_name`. The table is empty in production; the migration deletes any rows before adding the NOT NULL column. Replace all policies with admin-only (`public.is_admin()`) for ALL.
- `items`: add `shopify_available integer`, `shopify_level_updated_at timestamptz`; `CREATE UNIQUE INDEX items_shopify_inventory_item_id_key ON items(shopify_inventory_item_id) WHERE shopify_inventory_item_id IS NOT NULL`.
- `shopify_outbox(id uuid pk default uuid_generate_v4(), item_id uuid references items(id) on delete set null, shopify_inventory_item_id text not null, delta integer not null check (delta <> 0), status text not null default 'pending' check (status in ('pending','sending','sent','failed','needs_review','voided')), attempts integer not null default 0, had_unknown_outcome boolean not null default false, first_attempt_at timestamptz, next_attempt_at timestamptz not null default now(), claimed_at timestamptz, last_error text, reverses_outbox_id uuid references shopify_outbox(id), created_at timestamptz not null default now(), sent_at timestamptz)`; index on `(status, next_attempt_at)` and on `(item_id)`.
- `shopify_webhook_events(webhook_id text primary key, topic text, shop_domain text, inventory_item_id text, location_id text, available integer, shopify_updated_at timestamptz, outcome text not null, received_at timestamptz not null default now())`. `outcome` values: `applied`, `stale`, `deferred`, `wrong_location`, `unknown_item`, `not_enabled`, `paused`, `untracked`.
- `shopify_sync_snapshots(id uuid pk, batch_id uuid not null, item_id uuid not null, item_row jsonb not null, shopify_available integer, created_at timestamptz default now())`; index on `batch_id`.
- `shopify_sync_alerts(id uuid pk, kind text not null, detail jsonb not null default '{}', created_at timestamptz default now(), acknowledged_at timestamptz)`. `kind` values: `sync_paused`, `outbox_failed`, `outbox_needs_review`, `webhook_recreated`, `scope_check_failed`, `variant_missing`.
- RLS on the four new tables: enabled; admin SELECT only; writes happen through `SECURITY DEFINER` functions or the service role.
- Trigger `items_shopify_link_guard` (`BEFORE INSERT OR UPDATE ON items`): raise `'Shopify sync is limited to the configured vendor'` when the new row has `sync_enabled` true or any of the three `shopify_*` id columns non-null and (`shopify_config` has no active row or `NEW.consignor_id` differs from its `consignor_id`). Also raises when `consignor_id` changes on a row that has any `shopify_*` id.

- [ ] **Step 1: Write `supabase/tests/shopify_sync_guards.sql`** with two test consignors (the Alywillow UUID and one other) and an active `shopify_config` row. Assertions:
  - `throws_ok` inserting a `shopify_config` row with the other consignor's id (check constraint).
  - `lives_ok` setting `shopify_inventory_item_id = 'inv-1'` on an Alywillow item; `throws_ok` doing the same on the other vendor's item; `throws_ok` setting `sync_enabled = true` on the other vendor's item.
  - `throws_ok` changing `consignor_id` of the linked Alywillow item.
  - `throws_ok` giving a second Alywillow item `shopify_inventory_item_id = 'inv-1'` (unique index).
  - As role `authenticated` with a vendor JWT: `is_empty` on `SELECT * FROM shopify_config`, and on each new table. As an employee JWT: `throws_ok`/zero rows on `UPDATE shopify_config`.
  - With no active `shopify_config` row: `throws_ok` linking any item.
- [ ] **Step 2: Add the `test-shopify` command and npm script; run** `npm run local:start && npm run local:restore && npm run local:test:shopify`. Expected: fails because the migration file does not exist.
- [ ] **Step 3: Write the migration** to the interface above.
- [ ] **Step 4: Run** `npm run local:test:shopify`. Expected: every line `ok`, no `not ok`.
- [ ] **Step 5: Run** `npm run local:test:payouts`. Expected: still passes.
- [ ] **Step 6: Commit** — `git commit -m "Add Shopify sync schema and vendor link guard"`

---

### Task 2: Quantity write guard, outbox trigger, adjust RPC

**Files:**
- Create: `supabase/migrations/20261210121000_shopify_sync_quantity_paths.sql`
- Create: `supabase/tests/shopify_sync_quantity_paths.sql`

**Interfaces — Produces:**
- Trigger `items_shopify_quantity_guard` (`BEFORE UPDATE ON items`): when `OLD.sync_enabled` and `NEW.quantity IS DISTINCT FROM OLD.quantity` and `current_user IN ('authenticated','anon')`, raise `'This item is synced with Shopify. Use an adjustment instead of setting the quantity.'` with `ERRCODE = 'P0001'`. (Inside a `SECURITY DEFINER` function `current_user` is the owner, so the sale RPC and the adjust RPC pass.)
- Trigger `items_shopify_outbox` (`AFTER UPDATE OF quantity ON items`): when quantity changed, `NEW.sync_enabled`, `NEW.shopify_inventory_item_id IS NOT NULL`, and `coalesce(current_setting('ravenpos.sync_origin', true), '') <> 'shopify'`, insert `shopify_outbox(item_id, shopify_inventory_item_id, delta)` with `delta = NEW.quantity - OLD.quantity`, then `PERFORM public.kick_shopify_sync_worker()`.
- `public.kick_shopify_sync_worker() RETURNS void`: best-effort `net.http_post` to `<app.settings.supabase_url>/functions/v1/shopify-sync-worker` with `Authorization: Bearer <app.settings.shopify_sync_cron_secret>`. Returns silently if `pg_net` or either setting is missing; wraps the call in `EXCEPTION WHEN OTHERS THEN NULL`. It must never make the surrounding transaction fail.
- `public.adjust_synced_item_quantity(p_item_id uuid, p_delta integer, p_reason text) RETURNS integer` — `SECURITY DEFINER`, `SET search_path = public`. Allowed when `is_admin()`, or `current_employee_id() IS NOT NULL`, or (`get_user_role() = 'vendor'` and `get_user_consignor_id()` equals the item's consignor). Raises `'Not allowed'` otherwise, `'Item is not synced with Shopify'` if not sync-enabled, `'Adjustment cannot be zero'` for 0. Does `UPDATE items SET quantity = quantity + p_delta` and returns the new quantity. Granted to `authenticated` only.

- [ ] **Step 1: Write `supabase/tests/shopify_sync_quantity_paths.sql`.** Fixture: one synced Alywillow item at quantity 10 (`inv-A`), one unsynced Alywillow item, one other-vendor item. Assertions:
  - Other-vendor item: as `authenticated` admin JWT, `UPDATE … SET quantity = 3` succeeds and `shopify_outbox` stays empty.
  - Unsynced Alywillow item: same — succeeds, no outbox row.
  - Synced item, as `authenticated` admin: `UPDATE … SET quantity = 12` → `throws_ok` with the guard message. `UPDATE … SET name = 'x', quantity = 10` (unchanged quantity) → `lives_ok`, no outbox row.
  - `adjust_synced_item_quantity(id, -2, 'scan')` as admin returns 8 and creates exactly one outbox row with `delta = -2`, `shopify_inventory_item_id = 'inv-A'`, `status = 'pending'`.
  - As a vendor of another consignor: `throws_ok` `'Not allowed'`. With delta 0: `throws_ok`. On the unsynced item: `throws_ok`.
  - With `set_config('ravenpos.sync_origin','shopify',true)` and service role: `UPDATE … SET quantity = 20` creates no outbox row.
  - Calling `create_pos_sale_with_items` for 1 unit of the synced item (copy the argument shape from `supabase/tests/gift_card_batches.sql`/payout tests) creates one outbox row with `delta = -1`.
  - `DELETE` the synced item (as service role) while a pending row exists: the row remains with `item_id IS NULL` and `shopify_inventory_item_id = 'inv-A'` (Review Focus 5).
  - With `app.settings.*` unset, the adjust call still succeeds (kick is a no-op).
- [ ] **Step 2: Run** `npm run local:test:shopify`. Expected: fails, functions missing.
- [ ] **Step 3: Write the migration.**
- [ ] **Step 4: Run** `npm run local:test:shopify` → all `ok`. Run `npm run local:test:payouts` → still passes.
- [ ] **Step 5: Commit** — `"Queue synced-item quantity changes and block stale absolute writes"`

---

### Task 3: Core sync RPCs

**Files:**
- Create: `supabase/migrations/20261210122000_shopify_sync_core_rpcs.sql`
- Create: `supabase/tests/shopify_sync_core.sql`

All functions `SECURITY DEFINER`, `SET search_path = public`, `REVOKE ALL … FROM PUBLIC, anon, authenticated`, `GRANT EXECUTE … TO service_role`.

**Interfaces — Produces:**
- `shopify_undelivered_delta(p_item_id uuid) RETURNS integer` — `coalesce(sum(delta),0)` over that item's rows with status in (`pending`,`failed`,`needs_review`).
- `apply_shopify_inventory_level(p_inventory_item_id text, p_available integer, p_shopify_updated_at timestamptz, p_source text) RETURNS jsonb` — `p_source` in (`webhook`,`worker`,`reconcile`,`enable`). Locks the item `FOR UPDATE`. Returns `{"outcome": …}` with one of: `unknown_item`; `not_enabled` (skipped unless source is `enable`); `stale` when `p_shopify_updated_at < shopify_level_updated_at`; `deferred` when source is `webhook` and the item has a `sending` row; otherwise `applied` with `item_id`, `old_quantity`, `new_quantity`. On `applied`: sets `ravenpos.sync_origin`, `quantity = p_available + shopify_undelivered_delta(id)`, `shopify_available`, `shopify_level_updated_at`, `last_sync_source = 'shopify'`, `last_synced_at = now()`; inserts `sync_log(item_id, direction, old_quantity, new_quantity, success)` with direction `webhook_from_shopify` / `push_to_shopify` / `reconcile` / `enable`. Writes no `sync_log` row when the quantity did not change.
- `claim_shopify_outbox(p_limit integer) RETURNS SETOF shopify_outbox` — first resets rows `sending` with `claimed_at < now() - interval '2 minutes'` to `pending`; then selects `pending` rows with `next_attempt_at <= now()` ordered by `created_at`, `FOR UPDATE SKIP LOCKED`, limit `p_limit`; sets `status='sending'`, `claimed_at=now()`, `attempts=attempts+1`, `first_attempt_at=coalesce(first_attempt_at, now())`. Returns nothing when `shopify_config.sync_paused`.
- `complete_shopify_outbox(p_id uuid, p_available integer, p_shopify_updated_at timestamptz) RETURNS jsonb` — marks the row `sent` (`sent_at=now()`), then calls `apply_shopify_inventory_level(row.shopify_inventory_item_id, p_available, p_shopify_updated_at, 'worker')` in the same transaction and returns its result. Passing `p_available NULL` marks sent without applying.
- `fail_shopify_outbox(p_id uuid, p_error text, p_kind text) RETURNS text` — `p_kind` in (`retryable`,`definitive`,`unknown`). Stores `last_error`; `unknown` sets `had_unknown_outcome = true`. New status, returned:
  - `needs_review` if `had_unknown_outcome` and `now() > first_attempt_at + interval '12 hours'`;
  - `failed` if `p_kind = 'definitive'` and `attempts >= 5`;
  - `failed` if not `had_unknown_outcome` and `now() > first_attempt_at + interval '12 hours'`;
  - otherwise `pending` with `next_attempt_at = now() + least(interval '30 seconds' * power(2, attempts), interval '1 hour')`.
- `shopify_reconcile_candidates(p_levels jsonb) RETURNS TABLE(item_id uuid, sku text, name text, shopify_inventory_item_id text, ravenpos_quantity integer, shopify_available integer, undelivered integer, expected integer, busy boolean, missing_in_shopify boolean)` — `p_levels` is `[{"inventory_item_id": text, "available": int}]`. One row per sync-enabled linked item whose `quantity <> expected` or that is absent from `p_levels`. `busy` is true when the item has a `sending` row, or any outbox row or webhook event in the last 2 minutes.
- `shopify_sync_status() RETURNS jsonb` — granted to `authenticated`, returns `null` unless `is_admin()`. Keys: `config` (store_name, location_name, sync_paused, paused_reason, paused_at), `linked`, `enabled`, `outbox` (count per status), `last_push_at`, `last_webhook_at`, `last_reconcile_at`, `open_alerts`.

- [ ] **Step 1: Write `supabase/tests/shopify_sync_core.sql`.** Fixture: synced item `inv-A` at 10, `shopify_available` 10. Assertions (values are exact):
  - Apply `available=7`, no outbox → quantity 7, outcome `applied`, one `sync_log` row 10→7, **no** new outbox row.
  - Adjust −1 (quantity 6, one pending row), then apply `available=7` → quantity 6 (7 + −1).
  - Claim → row is `sending`, `attempts=1`. Apply as `webhook` `available=6` → outcome `deferred`, quantity unchanged. `complete_shopify_outbox(id, 6, t)` → row `sent`, quantity 6.
  - Apply with `p_shopify_updated_at` one hour older than the last → `stale`, nothing changes. Equal timestamp → `applied`.
  - Apply `available = -3` → quantity −3 (negatives mirrored).
  - `unknown_item` for an unlinked id; `not_enabled` for a linked item with `sync_enabled=false` and source `webhook`.
  - Second concurrent claim returns zero rows for an already-`sending` row; after setting its `claimed_at` to 3 minutes ago, claim returns it again with `attempts=2`.
  - With `sync_paused = true`, claim returns zero rows.
  - `fail_shopify_outbox(id,'boom','retryable')` → `pending`, `next_attempt_at` in the future. With `attempts=5`, kind `definitive` → `failed`. With `had_unknown_outcome` and `first_attempt_at` 13 hours ago → `needs_review`. A `failed` and a `needs_review` row both count in `shopify_undelivered_delta`.
  - `shopify_reconcile_candidates` with a level that matches → no row; mismatched and quiet → row with `busy=false`, `expected` = available + undelivered; item missing from the JSON → `missing_in_shopify=true`.
  - As `authenticated` (admin JWT): `throws_ok` calling `apply_shopify_inventory_level` (permission denied); `shopify_sync_status()` returns non-null. As vendor: `shopify_sync_status()` is null.
- [ ] **Step 2: Run** `npm run local:test:shopify` → fails.
- [ ] **Step 3: Write the migration.**
- [ ] **Step 4: Run** `npm run local:test:shopify` → all `ok`.
- [ ] **Step 5: Commit** — `"Add Shopify sync apply, claim and reconcile functions"`

---

### Task 4: Rollout RPCs (snapshot, link, enable, restore, reversal, pause)

**Files:**
- Create: `supabase/migrations/20261210123000_shopify_sync_rollout_rpcs.sql`
- Create: `supabase/tests/shopify_sync_rollout.sql`

Same security posture as Task 3 (service role only).

**Interfaces — Produces:**
- `snapshot_shopify_sync(p_levels jsonb) RETURNS uuid` — one `shopify_sync_snapshots` row per item of the configured consignor (`to_jsonb(items)`), `shopify_available` from `p_levels` (`[{"item_id": uuid, "available": int}]`) where present. Returns the batch id.
- `link_shopify_items(p_batch_id uuid, p_links jsonb) RETURNS integer` — `p_links`: `[{"item_id","shopify_product_id","shopify_variant_id","shopify_inventory_item_id"}]`. Raises `'Snapshot required before linking'` if the batch has no rows; raises if any item is not in the batch or not of the configured consignor. Sets only the three id columns; `sync_enabled` stays false. Returns rows updated.
- `enable_shopify_item_sync(p_item_id uuid, p_available integer, p_shopify_updated_at timestamptz) RETURNS jsonb` — requires linked item of the configured consignor; sets `sync_enabled = true` and applies the level with source `enable` in one transaction.
- `restore_shopify_sync_snapshot(p_batch_id uuid, p_void_pending boolean) RETURNS integer` — sets `sync_paused = true`; for each snapshot row restores `quantity` and the three `shopify_*` ids, `sync_enabled`, `shopify_available`, `shopify_level_updated_at` from `item_row` (with `sync_origin` set so nothing is queued); when `p_void_pending`, marks `pending`/`failed`/`needs_review` rows of those items `voided`. Touches only items in the batch. Returns items restored.
- `queue_shopify_reversal(p_outbox_ids uuid[]) RETURNS integer` — for each id that is `sent` and has no existing row with `reverses_outbox_id = id`, inserts a `pending` row with `delta = -delta`, same `item_id`/`shopify_inventory_item_id`, `reverses_outbox_id = id`. Does **not** change `items.quantity`. Returns rows queued.
- `set_shopify_sync_paused(p_paused boolean, p_reason text) RETURNS void` — updates the active config row and `paused_at`; when pausing, inserts a `sync_paused` alert.
- `retry_shopify_outbox(p_id uuid) RETURNS void` — only for `failed` rows with `had_unknown_outcome = false`: status `pending`, `next_attempt_at = now()`, `attempts = 0`. Raises otherwise.
- `shopify_recent_alert_exists(p_kind text) RETURNS boolean` — true when an unacknowledged alert of that kind was created in the last hour.
- `resolve_shopify_outbox(p_id uuid, p_resolution text) RETURNS void` — for `needs_review`: `'delivered'` → `sent`; `'resend'` → new `pending` row with a **new id** (new idempotency key) and same delta, original → `voided`.

- [ ] **Step 1: Write `supabase/tests/shopify_sync_rollout.sql`.** Assertions:
  - Snapshot row count equals the Alywillow item count and excludes the other vendor's items; `item_row->>'quantity'` matches.
  - `link_shopify_items` with a random batch id → `throws_ok`; with an other-vendor item id → `throws_ok`; valid → ids set, `sync_enabled` still false.
  - `enable_shopify_item_sync(item, 42, now())` → quantity 42, `sync_enabled` true, zero outbox rows.
  - After enable + an adjust −1: `restore_shopify_sync_snapshot(batch, false)` → quantity back to the snapshot value, `sync_enabled` false, `sync_paused` true, the pending row still `pending`; with `true` → that row `voided`. Other vendor's item `updated_at` unchanged.
  - `queue_shopify_reversal` of a `sent` −1 row → one `pending` +1 row with `reverses_outbox_id` set; calling again → returns 0; passing a `pending` row id → returns 0.
  - `retry_shopify_outbox` on a `failed` row with `had_unknown_outcome = true` → `throws_ok`.
  - `resolve_shopify_outbox(id,'resend')` → original `voided`, new row id differs.
- [ ] **Step 2: Run** → fails. **Step 3: Write the migration.** **Step 4: Run** `npm run local:test:shopify` → all `ok`.
- [ ] **Step 5: Commit** — `"Add Shopify sync rollout, restore and reversal functions"`

---

### Task 5: Shopify client with operation allow-list

**Files:**
- Create: `supabase/functions/_shared/shopifySync/types.ts`
- Create: `supabase/functions/_shared/shopifySync/client.ts`
- Test: `tests/shopify/client.test.ts`, `tests/shopify/allowList.test.ts`

**Interfaces — Produces** (`types.ts`):
```ts
export const SHOPIFY_API_VERSION = '2026-10';
export const ALLOWED_SCOPES = ['read_products', 'read_inventory', 'write_inventory', 'read_locations'] as const;
export const ALLOWED_OPERATIONS = ['AccessScopes', 'Locations', 'Variants', 'InventoryLevel',
  'WebhookSubscriptions', 'InventoryAdjust', 'WebhookCreate', 'WebhookDelete'] as const;
export type ShopifyVariantRow = { productId: string; variantId: string; inventoryItemId: string; barcode: string | null;
  sku: string | null; title: string; tracked: boolean; available: number | null; levelUpdatedAt: string | null };
export type InventoryLevel = { available: number; updatedAt: string };
export class ShopifyRetryableError extends Error {}   // throttled, 429
export class ShopifyDefinitiveError extends Error {}  // userErrors, 4xx other than 401/429
export class ShopifyUnknownOutcomeError extends Error {} // network error, timeout, 5xx
export class ShopifyScopeError extends Error {}
```
(`client.ts`):
```ts
export type ShopifyClientDeps = { storeName: string; clientId: string; clientSecret: string; fetch: typeof fetch };
export function createShopifyClient(deps: ShopifyClientDeps): ShopifyClient;
export interface ShopifyClient {
  assertScopes(): Promise<void>;                       // throws ShopifyScopeError if granted set ≠ ALLOWED_SCOPES
  listLocations(): Promise<{ id: string; name: string }[]>;
  listVariants(locationId: string): Promise<ShopifyVariantRow[]>;   // all pages, 100 per page
  getInventoryLevel(inventoryItemId: string, locationId: string): Promise<InventoryLevel | null>;
  adjustAvailable(a: { inventoryItemId: string; locationId: string; delta: number; idempotencyKey: string }): Promise<void>;
  listWebhookSubscriptions(): Promise<{ id: string; topic: string; callbackUrl: string }[]>;
  createInventoryWebhook(callbackUrl: string): Promise<string>;     // topic INVENTORY_LEVELS_UPDATE, returns id
  deleteWebhook(id: string): Promise<void>;
}
```
Ids cross the interface as plain numeric strings (as stored in `items.shopify_*`); the client converts to and from `gid://shopify/...`.

Decisions the implementer cannot infer:
- Token: `POST https://{store}.myshopify.com/admin/oauth/access_token`, form-encoded `client_id`, `client_secret`, `grant_type=client_credentials`; cache in the client instance; on a `401` from GraphQL, fetch a new token once and repeat the call.
- A single private `run(operationName, query, variables)` posts to `/admin/api/2026-10/graphql.json`. It throws `Error('Shopify operation not allowed')` before any network call if `operationName` is not in `ALLOWED_OPERATIONS`. Every exported method calls `run` with a query whose operation name is one of those constants.
- `adjustAvailable` sends `inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey)` with `name: "available"`, `reason: "correction"`, `referenceDocumentUri: "gid://ravenpos/ShopifyOutbox/<idempotencyKey>"`, one change with `changeFromQuantity: null` present explicitly.
- Error mapping: HTTP 429 or an error with `extensions.code === 'THROTTLED'` → `ShopifyRetryableError`; `userErrors` with code `IDEMPOTENCY_CONCURRENT_REQUEST` → `ShopifyRetryableError`; any other non-empty `userErrors`, or 4xx → `ShopifyDefinitiveError`; fetch rejection, 5xx, or a body that is not JSON → `ShopifyUnknownOutcomeError`.
- `listVariants` reads `barcode`, `sku`, `displayName`, `inventoryItem { id tracked inventoryLevel(locationId:) { updatedAt quantities(names: ["available"]) { quantity } } }`.

- [ ] **Step 1: Write `tests/shopify/client.test.ts`** with a scripted fake `fetch`. Tests:
  - `adjustAvailable` request body contains `@idempotent(key: $idempotencyKey)`, `"changeFromQuantity":null`, `"delta":-2`, `gid://shopify/InventoryItem/123`, and `gid://ravenpos/ShopifyOutbox/<key>`; URL ends `/admin/api/2026-10/graphql.json`.
  - 401 then 200 → resolves, and the token endpoint was called twice (Review Focus 4).
  - 429 → rejects `ShopifyRetryableError`; `THROTTLED` body → same (Review Focus 3); `userErrors:[{code:'IDEMPOTENCY_CONCURRENT_REQUEST'}]` → retryable; other `userErrors` → `ShopifyDefinitiveError`; fetch throws → `ShopifyUnknownOutcomeError`; HTTP 502 → unknown.
  - `assertScopes` resolves for exactly the four scopes; rejects `ShopifyScopeError` when `write_products` is also present and when one is missing.
  - `listVariants` follows `pageInfo.hasNextPage` across two pages and returns `available: null, tracked: false` for an untracked variant.
  - Calling the internal runner with operation name `ProductDelete` (exported for test as `__runForTest`) rejects without calling `fetch`.
- [ ] **Step 2: Write `tests/shopify/allowList.test.ts`** — reads every `.ts` file under `supabase/functions` and asserts: the strings `inventorySetQuantities`, `inventoryItemUpdate`, `inventoryDeactivate`, `inventoryMoveQuantities`, `productDelete`, `productUpdate`, `productVariantsBulkUpdate` appear nowhere; `myshopify.com` appears only in `_shared/shopifySync/client.ts`; the GraphQL mutation names found by `/mutation\s+(\w+)/g` are a subset of `InventoryAdjust`, `WebhookCreate`, `WebhookDelete`. This fails now because of the old functions; Task 11 makes it pass — mark it `it.fails` until then and note that in the test.
- [ ] **Step 3: Run** `npx vitest run tests/shopify/client.test.ts` → fails, module missing.
- [ ] **Step 4: Implement `types.ts` and `client.ts`.**
- [ ] **Step 5: Run** `npx vitest run tests/shopify` → client tests pass, allow-list test passes as expected-failing.
- [ ] **Step 6: Commit** — `"Add allow-listed Shopify client"`

---

### Task 6: Link preview matching

**Files:**
- Create: `supabase/functions/_shared/shopifySync/matching.ts`
- Test: `tests/shopify/matching.test.ts`

**Interfaces — Produces:**
```ts
export type RavenItem = { id: string; sku: string; name: string; quantity: number };
export type LinkPreview = {
  matched: { item: RavenItem; variant: ShopifyVariantRow }[];
  ravenOnly: RavenItem[];
  shopifyOnly: ShopifyVariantRow[];            // no RavenPOS match, incl. blank/placeholder barcodes
  duplicateBarcodes: { barcode: string; variants: ShopifyVariantRow[]; item: RavenItem | null }[];
  untracked: { item: RavenItem; variant: ShopifyVariantRow }[];   // matched but tracked=false or available=null
};
export function normalizeCode(code: string | null): string;       // trim + upper-case; '' for null
export function buildLinkPreview(items: RavenItem[], variants: ShopifyVariantRow[]): LinkPreview;
export function linkPreviewCsv(p: LinkPreview): string;           // columns: category,sku,barcode,name,ravenpos_qty,shopify_available
```
Every item appears in exactly one of `matched`, `ravenOnly`, `untracked`, or as the `item` of a `duplicateBarcodes` entry. Placeholder barcodes: blank, or `REMOVE` (case-insensitive).

- [ ] **Step 1: Write the test.** Cases: `' aly-lpu-001 '` matches SKU `ALY-LPU-001` (Review Focus 1); two variants with barcode `ALY-SAL-PEL` → in `duplicateBarcodes` with the item attached and **not** in `matched`; barcode `REMOVE` and `null` → `shopifyOnly`; matched but `tracked:false` → `untracked` only; item with no variant → `ravenOnly`; partition property holds for a 6-item mixed fixture; CSV has a header plus one line per entry and quotes a name containing a comma.
- [ ] **Step 2: Run** → fails. **Step 3: Implement.** **Step 4: Run** `npx vitest run tests/shopify/matching.test.ts` → passes.
- [ ] **Step 5: Commit** — `"Add Shopify link preview matching"`

---

### Task 7: Alerts and outbox worker

**Files:**
- Create: `supabase/functions/_shared/shopifySync/alerts.ts`, `supabase/functions/_shared/shopifySync/worker.ts`
- Create: `supabase/functions/shopify-sync-worker/index.ts`
- Modify: `supabase/config.toml` (add `[functions.shopify-sync-worker] verify_jwt = false`)
- Test: `tests/shopify/worker.test.ts`

**Interfaces:**
- Consumes: `ShopifyClient` (Task 5); RPCs `claim_shopify_outbox`, `complete_shopify_outbox`, `fail_shopify_outbox` (Task 3).
- Produces:
```ts
// types.ts additions
export type SyncDb = { rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T>;
  insert(table: string, row: Record<string, unknown>): Promise<void>;
  getConfig(): Promise<{ storeName: string; locationId: string; consignorId: string; syncPaused: boolean; webhookSubscriptionId: string | null } | null> };
// alerts.ts
export type AlertDeps = { db: SyncDb; sendEmail: (subject: string, text: string) => Promise<void> };
export function raiseAlert(deps: AlertDeps, kind: string, detail: Record<string, unknown>): Promise<void>;
// worker.ts
export type WorkerDeps = { db: SyncDb; shopify: ShopifyClient; alerts: AlertDeps; now: () => number };
export function runWorker(deps: WorkerDeps): Promise<{ sent: number; retried: number; failed: number; needsReview: number; skipped: 'paused' | 'no_config' | 'scope' | null }>;
```
Decisions:
- `raiseAlert` inserts into `shopify_sync_alerts` first, then emails; an email failure is caught and logged, never thrown. It does not email again if an unacknowledged alert of the same `kind` was created in the last hour (checked with `db.rpc('shopify_recent_alert_exists', { p_kind })`, defined in Task 4).
- `runWorker`: return early on no config or paused; `assertScopes()` — on `ShopifyScopeError` raise `scope_check_failed`, pause via `set_shopify_sync_paused(true, 'Unexpected Shopify permissions')`, return. Then loop: claim 20; for each row `adjustAvailable({…, idempotencyKey: row.id})`, then `getInventoryLevel` and `complete_shopify_outbox(row.id, level.available, level.updatedAt)` (pass nulls if the level read fails — the send itself succeeded and must be marked sent). Map `ShopifyRetryableError → 'retryable'`, `ShopifyDefinitiveError → 'definitive'`, `ShopifyUnknownOutcomeError → 'unknown'` into `fail_shopify_outbox`; raise `outbox_failed` / `outbox_needs_review` when it returns those statuses. Stop when a claim returns nothing or 45 seconds have elapsed.
- `index.ts`: accepts `Authorization: Bearer <SHOPIFY_SYNC_CRON_SECRET>` or an admin user JWT (same check as the existing functions: `users.role = 'admin'`); builds deps from `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `RESEND_API_KEY`, `SHOPIFY_SYNC_ALERT_EMAIL`; email via Resend exactly as `send-till-count-report/index.ts:184-230` does.

- [ ] **Step 1: Write `tests/shopify/worker.test.ts`** with in-memory fakes. Tests:
  - Two claimed rows, both succeed → `adjustAvailable` called with each row's id as key; `complete_shopify_outbox` called with the level read after each; result `{sent: 2}`.
  - Retryable error → `fail_shopify_outbox(id, msg, 'retryable')`, no alert (Review Focus 3).
  - Unknown-outcome error → kind `'unknown'`; when the fake RPC returns `'needs_review'`, an `outbox_needs_review` alert is raised.
  - Definitive error returning `'failed'` → `outbox_failed` alert.
  - Row with `item_id: null` is still sent using `shopify_inventory_item_id` (Review Focus 5).
  - Send succeeds but `getInventoryLevel` throws → `complete_shopify_outbox(id, null, null)`; row is not failed.
  - Paused config → no Shopify calls, `skipped: 'paused'`.
  - `assertScopes` throws → no claim, sync paused, `scope_check_failed` alert, `skipped: 'scope'`.
  - `raiseAlert` when `sendEmail` rejects → resolves, and the insert happened.
- [ ] **Step 2: Run** → fails. **Step 3: Implement** the two modules, the RPC, and `index.ts`. **Step 4: Run** `npx vitest run tests/shopify` and `npm run local:test:shopify` → pass.
- [ ] **Step 5: Commit** — `"Add Shopify outbox worker and alerts"`

---

### Task 8: Webhook handler

**Files:**
- Create: `supabase/functions/_shared/shopifySync/webhook.ts`
- Replace: `supabase/functions/shopify-webhook/index.ts`
- Test: `tests/shopify/webhook.test.ts`

**Interfaces:**
- Consumes: `apply_shopify_inventory_level` (Task 3), `SyncDb`.
- Produces:
```ts
export function verifyHmac(rawBody: string, headerValue: string | null, secret: string): Promise<boolean>; // base64 HMAC-SHA256, constant-time compare
export type WebhookDeps = { db: SyncDb; clientSecret: string };
export function handleInventoryWebhook(deps: WebhookDeps, req: { rawBody: string; headers: Record<string, string | undefined> }): Promise<{ status: 200 | 401; outcome: string }>;
```
Decisions: header names are read lower-cased (`x-shopify-hmac-sha256`, `x-shopify-shop-domain`, `x-shopify-webhook-id`, `x-shopify-topic`). Order of checks: HMAC (401 `bad_signature`) → shop domain equals `<storeName>.myshopify.com` (401 `wrong_shop`) → insert event row keyed on webhook id; a unique violation returns 200 `duplicate` → topic must be `inventory_levels/update` else 200 `ignored_topic` → `available === null` → `untracked` → `location_id` ≠ config → `wrong_location` → paused → `paused` → otherwise the RPC's outcome. The event row's `outcome` is updated to the final outcome. Every path after the signature and shop checks returns 200. Missing webhook id header → 401.

- [ ] **Step 1: Write the test.** Sign fixtures with Node `crypto.createHmac('sha256', secret).update(body).digest('base64')`. Tests: valid → RPC called with `('555', 7, '2026-12-10T10:00:00Z', 'webhook')`, 200 `applied`; tampered body → 401 and no insert; wrong shop → 401; same webhook id twice → second is 200 `duplicate` and the RPC ran once; `available: null` → 200 `untracked`, RPC not called (Review Focus 2); other location → 200 `wrong_location`, RPC not called (Review Focus 2); paused → 200 `paused`; RPC returns `deferred` → 200 `deferred`; topic `products/update` → 200 `ignored_topic`.
- [ ] **Step 2: Run** → fails. **Step 3: Implement**; `index.ts` reads the raw body with `req.text()` before anything else. **Step 4: Run** `npx vitest run tests/shopify/webhook.test.ts` → passes.
- [ ] **Step 5: Commit** — `"Replace Shopify webhook with verified, deduplicated handler"`

---

### Task 9: Reconcile job and cron

**Files:**
- Create: `supabase/functions/_shared/shopifySync/reconcile.ts`, `supabase/functions/shopify-reconcile/index.ts`
- Create: `supabase/migrations/20261210125000_shopify_sync_cron.sql`
- Modify: `supabase/config.toml` (`[functions.shopify-reconcile] verify_jwt = false`)
- Test: `tests/shopify/reconcile.test.ts`

**Interfaces — Produces:**
```ts
export const BREAKER_LIMIT = 25;
export type ReconcileMode = 'scheduled' | 'preview' | 'confirmed';
export type ReconcileRow = { itemId: string; sku: string; name: string; ravenposQuantity: number; shopifyAvailable: number | null;
  undelivered: number; expected: number | null; busy: boolean; missingInShopify: boolean };
export type ReconcileDeps = WorkerDeps & { webhookCallbackUrl: string };
export function runReconcile(deps: ReconcileDeps, mode: ReconcileMode): Promise<{ corrections: ReconcileRow[]; applied: number; breakerTripped: boolean; webhookRecreated: boolean }>;
```
Decisions:
- `scheduled`: returns early if paused. Reads `listVariants(locationId)`, calls `shopify_reconcile_candidates`. Correctable rows are those with `busy=false` and `missingInShopify=false`. If more than `BREAKER_LIMIT` are correctable: apply none, `set_shopify_sync_paused(true, 'Reconcile found N mismatched items')`, `breakerTripped: true`. Otherwise apply each via `apply_shopify_inventory_level(id, available, levelUpdatedAt, 'reconcile')`.
- `preview`: runs even when paused; applies nothing; returns all rows.
- `confirmed`: runs even when paused; no breaker; applies all non-missing rows (busy ones included), then `set_shopify_sync_paused(false, null)`.
- All modes: for `missingInShopify` rows raise one `variant_missing` alert listing the SKUs; never unlink. `scheduled` and `confirmed` also check `listWebhookSubscriptions()` contains an `INVENTORY_LEVELS_UPDATE` subscription for `webhookCallbackUrl`; if not and at least one item is sync-enabled, create it, store the id on `shopify_config.webhook_subscription_id`, raise `webhook_recreated`.
- Cron migration: copy the structure of `056_retry_employee_weekly_email_job_after_cron_secret.sql` (extension checks, `app.settings.supabase_url`, skip with `RAISE NOTICE` when unset, unschedule-then-schedule). Secret setting name `app.settings.shopify_sync_cron_secret`. Jobs: `shopify-sync-worker` `* * * * *` → `/functions/v1/shopify-sync-worker`; `shopify-reconcile` `*/15 * * * *` → `/functions/v1/shopify-reconcile` with body `{"mode":"scheduled"}`.
- `index.ts`: cron secret → `scheduled` only; admin JWT → any mode from the JSON body.

- [ ] **Step 1: Write the test.** Tests: 3 quiet mismatches → 3 applies with source `'reconcile'`; 1 busy + 1 quiet → 1 apply; 26 quiet mismatches in `scheduled` → 0 applies, paused with a reason containing `26`, `breakerTripped`; same 26 in `confirmed` → 26 applies and unpaused; `preview` → 0 applies, 26 rows returned, pause state untouched; missing variant → `variant_missing` alert, no apply; no subscription + enabled items → `createInventoryWebhook(callbackUrl)` called and `webhook_recreated` raised; subscription present → not called; `scheduled` while paused → no Shopify calls.
- [ ] **Step 2: Run** → fails. **Step 3: Implement.** **Step 4: Run** `npx vitest run tests/shopify/reconcile.test.ts` → passes; apply the cron migration on the local clone (`npm run local:test:shopify`) → it prints the skip notice and does not error.
- [ ] **Step 5: Commit** — `"Add Shopify reconcile job with circuit breaker"`

---

### Task 10: Admin actions function

**Files:**
- Create: `supabase/functions/_shared/shopifySync/admin.ts`, `supabase/functions/shopify-sync-admin/index.ts`
- Test: `tests/shopify/admin.test.ts`

**Interfaces — Produces** (`POST /functions/v1/shopify-sync-admin`, admin JWT required, body `{ action, ...params }`):

| action | params | result |
|---|---|---|
| `locations` | `storeName` | `{ locations }` — also runs `assertScopes` and returns `{ scopesOk }` |
| `save_config` | `storeName, locationId, locationName` | saves the active row with the Alywillow consignor id and `sync_paused = true` |
| `link_preview` | — | `{ preview: LinkPreview, csv: string, previewHash: string }` |
| `snapshot` | — | `{ batchId, items }` (reads Shopify levels for matched items first) |
| `link` | `batchId, previewHash` | recomputes the preview; rejects with `'Preview is out of date'` if the hash of the `matched` set differs; links exactly `matched` |
| `enable_items` | `itemIds: string[]` | ensures the webhook subscription exists, then per item reads the level and calls `enable_shopify_item_sync`; `{ enabled, skipped: [{itemId, reason}] }` |
| `pause` | `reason` | `set_shopify_sync_paused(true, reason)` |
| `resume_preview` | — | `runReconcile(…, 'preview')` |
| `resume_confirm` | — | `runReconcile(…, 'confirmed')` |
| `retry_outbox` | `id` | `retry_shopify_outbox` |
| `resolve_outbox` | `id, resolution` | `resolve_shopify_outbox` |
| `reversal_preview` | `from, to, itemId?` | sent rows in range not already reversed |
| `reversal_confirm` | `ids` | `queue_shopify_reversal` |
| `restore` | `batchId, voidPending` | `restore_shopify_sync_snapshot` |

`admin.ts` exports `handleAdminAction(deps, action, params)`; `previewHash` is a SHA-256 hex of the sorted `itemId:inventoryItemId` pairs of `matched`. `enable_items` skips with reason `not_linked`, `untracked` (level null) or `wrong_vendor`. Items are read with `consignor_id = config.consignorId` in every query.

- [ ] **Step 1: Write the test.** Tests: `link` with a stale hash → rejects and `link_shopify_items` not called; `link` passes only `matched` pairs (a duplicate-barcode item in the fixture is absent from the RPC args); `enable_items` creates the webhook subscription when none exists and not when one does; an item whose level is null is skipped `untracked` and not enabled; `save_config` always writes the Alywillow UUID regardless of params; an unknown action → `Error('Unknown action')`; `reversal_preview` excludes rows that already have a reversal.
- [ ] **Step 2: Run** → fails. **Step 3: Implement.** **Step 4: Run** `npx vitest run tests/shopify` → passes.
- [ ] **Step 5: Commit** — `"Add Shopify sync admin actions"`

---

### Task 11: Retire the old sync

**Files:**
- Replace: `supabase/functions/push-to-shopify/index.ts` (returns 200 `{ success: true, skipped: true, message: 'Shopify sync is handled server-side' }` for every POST; keeps CORS)
- Replace: `supabase/functions/import-shopify-products/index.ts`, `supabase/functions/force-sync-from-shopify/index.ts`, `supabase/functions/get-shopify-locations/index.ts` (each returns 410 `{ error: 'This endpoint has been retired' }`)
- Delete: `supabase/functions/_shared/shopify.ts`
- Modify: `src/hooks/useSales.ts:330-360`, `src/hooks/useInventory.ts:639-661` and `:857-878`, `src/hooks/useRefunds.ts:270-292`, `src/lib/offlineCashSales.ts:101-132` — delete the push-to-Shopify blocks (and the item re-fetch in `offlineCashSales.ts` that exists only to feed them)
- Test: `tests/shopify/retiredPaths.test.ts`; update `tests/shopify/allowList.test.ts` (remove `it.fails`)

- [ ] **Step 1: Write `tests/shopify/retiredPaths.test.ts`** — asserts no file under `src/` contains `push-to-shopify`, `import-shopify-products` or `force-sync-from-shopify`; `supabase/functions/_shared/shopify.ts` does not exist; `push-to-shopify/index.ts` contains `skipped: true` and no `shopifySync` import.
- [ ] **Step 2: Run** `npx vitest run tests/shopify` → `retiredPaths` fails; `allowList` (now a normal `it`) fails.
- [ ] **Step 3: Make the edits.** `src/components/integrations/ShopifySync.tsx` and `src/pages/ShopifySetup.tsx` still call the retired endpoints; reduce both to a placeholder that renders "Shopify sync is being upgraded" until Task 13.
- [ ] **Step 4: Run** `npm test` → all pass. `npm run build` → succeeds. `npm run lint` → no new errors.
- [ ] **Step 5: Commit** — `"Retire browser-driven Shopify sync"`

---

### Task 12: Synced-item quantity paths in the client, and selling below zero

**Files:**
- Create: `supabase/migrations/20261210124000_synced_items_sell_below_zero.sql`, `supabase/tests/shopify_sync_sell_below_zero.sql`
- Create: `src/lib/syncedQuantity.ts`
- Modify: `src/types/index.ts:76-80` (add `shopify_available: number | null`, `shopify_level_updated_at: string | null` to `Item`)
- Modify: `src/hooks/useInventory.ts` (`updateItem` ~627, bulk update ~850, `decrementQuantity` ~735), `src/hooks/useRefunds.ts:246-268`, `src/pages/ScanInventory.tsx:110-128`, `src/components/inventory/ItemForm.tsx:75-99,185-195`, `src/components/inventory/BulkEditTable.tsx:60-66,270-276`, `src/pages/POS.tsx:870,894,991,3887,3899`
- Test: `tests/shopify/syncedQuantity.test.ts`

**Interfaces — Produces** (`src/lib/syncedQuantity.ts`):
```ts
export function isSyncedItem(item: { sync_enabled?: boolean | null; shopify_inventory_item_id?: string | null }): boolean;
/** For a synced item, removes `quantity` from an update and returns the delta to apply separately. For any other item returns the updates object itself (same reference) and delta 0. */
export function splitQuantityUpdate<T extends { quantity?: number }>(item: { quantity: number; sync_enabled?: boolean | null; shopify_inventory_item_id?: string | null }, updates: T): { updates: T | Omit<T, 'quantity'>; delta: number };
/** True when the register may add `requested` units of `item` to the cart. */
export function canSellQuantity(item: { quantity: number; sync_enabled?: boolean | null; shopify_inventory_item_id?: string | null }, requested: number): boolean;
export function belowZeroWarning(item: …, requested: number): string | null; // 'Count shows N — selling anyway' when synced and requested > quantity
```
Decisions:
- Sale RPC migration: `CREATE OR REPLACE FUNCTION public.create_pos_sale_with_items` copied verbatim from `supabase/migrations/20261115120000_cash_rounding.sql` (the latest definition) with one change at its line 276: `AND (item.quantity >= existing_sale_item_quantities.quantity_sold OR item.sync_enabled)`. Diff the new file against the old definition before committing; that line must be the only difference.
- In hooks, wherever a quantity is written: if `isSyncedItem(item)`, send non-quantity fields through the existing update and the delta through `supabase.rpc('adjust_synced_item_quantity', { p_item_id, p_delta, p_reason })`; skip the RPC when delta is 0. Reasons: `'manual_edit'`, `'bulk_edit'`, `'scan_inventory'`, `'refund_restock'`. The non-synced branch is the existing statement, untouched.
- `ScanInventory.tsx`: for synced items pass `±quantityChange` as the delta; do not clamp at 0.
- `ItemForm.tsx` / `BulkEditTable.tsx`: for a synced item the quantity input is read-only and labelled "Synced with Shopify"; next to it an "Adjust by" integer input (default 0) whose value becomes the delta. New-item creation is unchanged.
- `src/pages/ImportCSV.tsx` and `src/pages/vendor/VendorImportCSV.tsx`: read both first. If either can update an existing item's quantity (rather than only insert new items), run that update through `splitQuantityUpdate` and drop the quantity for synced items, with a line in the import summary: "Quantity skipped for N items synced with Shopify". If they only insert, leave them alone and say so in the commit message.
- `POS.tsx`: replace the five stock comparisons with `canSellQuantity`; when `belowZeroWarning` returns text, show it on the cart line (existing muted/warning text style) instead of blocking. Non-synced items keep the existing error strings `'No more in stock'`, `'Out of stock'`, `` `Only ${n} in stock` ``.

- [ ] **Step 1: Write `supabase/tests/shopify_sync_sell_below_zero.sql`**: other-vendor item at 0 → `create_pos_sale_with_items` for 1 unit `throws_ok` `'Insufficient inventory for one or more POS sale items.'`; synced Alywillow item at 0 → `lives_ok`, quantity −1, one outbox row `delta = -1`; unsynced Alywillow item at 0 → `throws_ok`.
- [ ] **Step 2: Write `tests/shopify/syncedQuantity.test.ts`**: `splitQuantityUpdate` on a non-synced item returns the **same object reference** and delta 0; on a synced item at 10 with `{name:'x', quantity: 12}` returns `{name:'x'}` and delta 2; with unchanged quantity returns delta 0 and no `quantity` key; `canSellQuantity` non-synced `(quantity 0, 1)` false, `(2, 2)` true, `(2, 3)` false; synced `(0, 1)` true; `belowZeroWarning` synced at 0 → `'Count shows 0 — selling anyway'`, non-synced → null. Plus a source check: `src/hooks/useInventory.ts`, `useRefunds.ts`, `ScanInventory.tsx` each contain `adjust_synced_item_quantity` or import from `syncedQuantity`.
- [ ] **Step 3: Run** both → fail. **Step 4: Implement** migration, helper, then the call sites.
- [ ] **Step 5: Run** `npm run local:test:shopify`, `npm run local:test:payouts`, `npm test`, `npm run build`, `npm run lint` → all pass.
- [ ] **Step 6: Manual check on the local clone** (`npm run local:dev`): mark one local Alywillow item linked and enabled via SQL; edit its name in the item form (saves, no error); adjust by +2 (quantity rises by 2, one outbox row); ring it up at quantity 0 (warning shown, sale completes); ring up another vendor's item at 0 (blocked as before).
- [ ] **Step 7: Commit** — `"Route synced-item quantity changes through adjustments; allow synced sales below zero"`

---

### Task 13: Admin page

**Files:**
- Create: `src/hooks/useShopifySync.ts`
- Rebuild: `src/pages/ShopifySetup.tsx`, `src/components/integrations/ShopifySync.tsx`; adjust `src/pages/Integrations.tsx` to match
- Test: extend `tests/smoke/portalNavigation.test.ts` only if navigation entries change (they should not)

**Interfaces:**
- Consumes: `shopify_sync_status()` RPC (Task 3), `shopify-sync-admin` actions (Task 10), tables `shopify_outbox`, `shopify_sync_alerts`, `sync_log` (admin SELECT).
- Produces: `useShopifySync()` returning `{ status, alerts, outbox, log, isLoading, error, refresh, run(action, params) }`.

Page sections, in order, using the existing admin design-system components (rounded, light + dark; no charts):
1. **Status** — store, location, Paused/Running badge with reason, linked / enabled counts, last push / webhook / reconcile times, Pause button (asks for a reason) or Resume button.
2. **Alerts** — open alerts, newest first, with Acknowledge.
3. **Rollout** — numbered stages matching the spec's table; each is disabled until the previous is done:
   connect (store name → locations → save) · link preview (five counts, expandable lists, Download CSV) · snapshot · link (shows the matched count and asks for confirmation) · pilot (pick up to 5 matched items) · enable the rest (confirmation shows the count).
4. **Queue** — counts per status; table of `failed` and `needs_review` rows with Retry / Mark delivered / Resend. For a `needs_review` row show its reference (`gid://ravenpos/ShopifyOutbox/<id>`), the change amount and time, and a link to the product in Shopify admin (`https://<store>.myshopify.com/admin/products/<shopify_product_id>`) with the instruction "Check this item's inventory history in Shopify for this change before choosing". (Simplification of the spec, which has the page fetch that history itself; fetching it would add another Shopify read operation for a rare case.)
5. **Resume** (only while paused) — "Preview corrections" lists every row from `resume_preview`; "Apply and resume" calls `resume_confirm`.
6. **Undo** — reversal (date range → preview list → confirm) and restore from snapshot (batch picker, "also void undelivered changes" checkbox, typed confirmation `RESTORE`).
7. **Recent activity** — last 50 `sync_log` rows.

Copy rules: sentence case; say "Shopify count", "RavenPOS count", "adjustment"; never "outbox", "delta" or "reconcile" in UI text ("queue", "change", "check against Shopify").

- [ ] **Step 1: Implement the hook and page.**
- [ ] **Step 2: Run** `npm run build`, `npm run lint`, `npm test` → pass.
- [ ] **Step 3: Verify in the browser** against the local clone (`npm run local:dev`, admin login from `docs/local-supabase-clone.md`): page renders in light and dark, at phone width; with no config every stage after "connect" is disabled; Pause/Resume toggles the badge; a hand-inserted `failed` outbox row appears with a Retry button. Capture a screenshot of each theme.
- [ ] **Step 4: Commit** — `"Rebuild Shopify sync admin page"`

---

### Task 14: Documentation and rollout runbook

**Files:**
- Rewrite: `docs/SHOPIFY_SYNC.md`
- Modify: `docs/FEATURE_LIST.md`, `docs/WEB_APP_USER_GUIDE.md` (replace the old Shopify sections with a pointer and a short description)

`docs/SHOPIFY_SYNC.md` sections:
1. How it works (the model, in the spec's words; what each side owns; counts are done in Shopify).
2. What it can never do (the two hard limits and how each is enforced).
3. **Rollout runbook** — the spec's stages 0-7 as a checklist with the exact admin-page button for each, plus:
   - Stage 0 for Alywillow: create a custom app in their Shopify Dev Dashboard, grant exactly the four scopes, install on their store, hand over client id and secret. For Ravenlia: `supabase secrets set SHOPIFY_CLIENT_ID=… SHOPIFY_CLIENT_SECRET=… SHOPIFY_SYNC_CRON_SECRET=… SHOPIFY_SYNC_ALERT_EMAIL=…`; set `app.settings.shopify_sync_cron_secret` the same way `app.settings.employee_schedule_cron_secret` was set; `npm run backup:db`; `supabase db push`; `supabase functions deploy` for the seven functions; confirm the page shows Paused.
   - Before stage 4: every register shows the new version (auto-update via `electron-updater`; check Help → About on each).
   - Stage 5 checks: +1 in Shopify appears in RavenPOS; a test sale in RavenPOS lowers Shopify by 1; both appear in Recent activity.
4. Stopping and undoing (pause, resume with preview, reversal, restore from snapshot, and the SQL call for a restore if the page is unavailable).
5. Troubleshooting (each alert kind: what it means, what to do).
6. Known limits (the timestamp-tie window; counts must be done in Shopify).

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Check** every function, secret and button named in the runbook exists under that exact name in the code (`grep`).
- [ ] **Step 3: Commit** — `"Document Shopify sync and its rollout"`

---

### Task 15: Whole-feature verification

- [ ] **Step 1:** `npm run local:pull && npm run local:restore` (fresh production-shaped data), then `npm run local:test:shopify` and `npm run local:test:payouts` → all pass.
- [ ] **Step 2:** `npm test && npm run build && npm run lint` → pass.
- [ ] **Step 3: Other-vendor proof on the clone.** Record `SELECT md5(string_agg(t::text, '' ORDER BY id)) FROM items t WHERE consignor_id <> '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'`. Run stages 2-6 locally by calling the RPCs directly with fabricated levels for the Alywillow items (snapshot, link, enable all, a few adjusts, restore). Recompute the hash → identical.
- [ ] **Step 4: Restore proof.** After Step 3's restore, Alywillow items' `quantity` and `shopify_*` columns equal the snapshot (`EXCEPT` query returns zero rows).
- [ ] **Step 5: End-to-end against a Shopify development store** (not Alywillow's): only if Jonah supplies dev-store credentials. Serve functions locally (`supabase functions serve --env-file <dev env>`), run connect → preview → snapshot → link → pilot; adjust +1 in Shopify admin and confirm the webhook applies; sell 1 locally and confirm Shopify drops by 1; pause, change both sides, resume with preview. If no dev store is available, say so in the hand-off; do not substitute the live store.
- [ ] **Step 6:** Report results. Do not deploy; do not merge.
