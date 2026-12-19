# Alywillow Packs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** RavenPOS treats Shopify fixed-bundle variants (packs) like Shopify does. A pack has no count of its own, and every stock movement on a pack lands on its single as movement × pack size.

**Architecture:**
- **Database.** New columns on `items` record pack details. One helper (`resolve_stock_target`) redirects pack movements, and the two stock functions (the sale and adjust RPCs) call it. An AFTER trigger keeps each pack's stored count at floor(single ÷ size). A BEFORE trigger refuses every other write to a pack's count.
- **Edge functions.** The Shopify read gains the bundle fields. A new RPC, `shopify_sync_packs`, brings pack details in line, and reconcile runs it before computing candidates.
- **UI.** Small changes to the sync page, the synced-quantity editor and the stock totals.

**Tech Stack:** Postgres/Supabase (plpgsql, pgTAP), Deno edge functions (TypeScript, Shopify Admin GraphQL 2026-10), React + Vite, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-17-alywillow-shopify-packs-design.md`

## Global Constraints

- Work in `/Users/jonah/RavenPOS/.claude/worktrees/alywillow-shopify-sync`, on branch `alywillow-shopify-sync`.
- Leave the uncommitted Dec 12 changes alone and never stage them: `docs/SHOPIFY_SYNC.md`, `src/components/integrations/shopify/ResumeSection.tsx`, `src/lib/shopifySyncView.ts`, `tests/shopify/resumePreviewSummary.test.ts`, `supabase/.temp/cli-latest`. Commit by path only: `git commit -m "<msg>" -- <paths>`. No `Co-Authored-By` or other attribution lines.
- Migrations are additive and idempotent (`CREATE OR REPLACE`, `IF NOT EXISTS`), because the database is shared with production. New files go in `supabase/migrations/` and sort after `20261210135000`.
- No new Shopify scopes and no new mutations. `ALLOWED_SCOPES` and `ALLOWED_OPERATIONS` stay as they are. Only the `Variants` read document gains fields.
- Synced items sell below zero. Packs must never block a sale for lack of stock.
- A pack's count is mathematical floor: `floor(single::numeric / pack_size)::int`, so −1 ÷ 12 = −1.
- Lock order on every path: the single first, then its pack rows in id order.
- Redirect only while the pack and its single both have `sync_enabled = true` and both belong to `shopify_sync_consignor_id()`.
- SECURITY DEFINER functions use `SET search_path = public` (match existing files). Revoke from `PUBLIC, anon, authenticated` and grant to the roles the existing functions use.
- Test commands:
  - pgTAP: `supabase test db`. This needs a local stack: Docker running, then `supabase start`.
  - Vitest: `npm test`
  - Types: `npx tsc -b`
  - Lint: `npm run lint`

## Decisions this plan makes (from the spec's "left to the builder")

- **Pack details:** columns on `items`, namely `pack_of_item_id uuid`, `pack_size integer` and `pack_unsupported_reason text`.
- **Logging pack changes:** a `sync_log` row with `direction = 'pack_change'`, plus `old_quantity` and `new_quantity`. Voided queue rows carry the reason "item became a pack" in their own `error` column. No `pack_changed` alert kind. The only new alert kind is `pack_unsupported`.
- **Reconcile order:**
  - A **scheduled** run applies pack changes, then computes candidates.
  - A **preview** runs the pack sync in dry-run mode.
  - A **confirmed** run dry-runs, checks the hash, then applies the pack changes, then the corrections.
  - Candidates always leave out bundle parents, filtered in TypeScript by inventory item. An item that *stops* being a pack gets its own count corrected at the next scheduled reconcile (within 15 minutes), not in the same confirmed run. This keeps preview and confirmation identical.
- **Hash:** `hashCorrections` gains pack changes, and its version string becomes `reconcile-corrections-v2`.
- **Enabling a pack** in the admin page needs its single to be synced already. Its starting count is floor(single's Shopify available ÷ size), using the single's `levelUpdatedAt`.

## Review Focus

1. **A pack sold together with its single in one cart.** The single should drop by n + 12·m with no SQLSTATE 27000. *Test in Task 2.*
2. **A case refund retried after a timeout** (`useRefunds` retries with the same request id). It should be treated as a repeat and not raise "Request id reused". *Test in Task 2.*
3. **An online order arriving while a case is being sold in the shop.** There should be no deadlock, and both changes should land. *Concurrency test in Task 2.*
4. **The single going negative.** The pack should show negative (floor) and stay sellable. *Test in Task 1.*
5. **A case-line variant and the WARRIOR set both drawing from Individual Bar.** One single sale should refresh both packs. *Test in Task 1.*

---

### Task 1: Pack columns, redirect helper, refresh and guard triggers

**Files:**
- Create: `supabase/migrations/20261219120000_shopify_packs_core.sql`
- Create: `supabase/tests/shopify_sync_packs_core.sql`

**Interfaces:**
- Produces:
  - Columns `items.pack_of_item_id uuid REFERENCES items(id) ON DELETE SET NULL`, `items.pack_size integer`, `items.pack_unsupported_reason text`.
  - Constraint `items_pack_details_together CHECK ((pack_of_item_id IS NULL) = (pack_size IS NULL) AND (pack_size IS NULL OR pack_size >= 1))`.
  - Partial index on `pack_of_item_id WHERE pack_of_item_id IS NOT NULL`.
  - `public.resolve_stock_target(p_item_id uuid, p_quantity integer) RETURNS TABLE(target_item_id uuid, target_quantity integer)`, STABLE, SECURITY DEFINER.
  - Setting `ravenpos.pack_refresh` (`'on'` while a pack write is allowed).
  - Trigger `items_pack_refresh` (AFTER UPDATE OF quantity).
  - Trigger `items_pack_guard` (BEFORE UPDATE OF quantity).
  - Updated `items_shopify_outbox()`: no row is queued when `NEW.pack_of_item_id IS NOT NULL OR NEW.pack_unsupported_reason IS NOT NULL`.
  - Updated `apply_shopify_inventory_level(...)`: returns `{"outcome":"pack"}` without writing for such items.
  - Updated `shopify_reconcile_candidates(jsonb)`: leaves such items out.
  - Alert kind `pack_unsupported` added to `shopify_sync_alerts_kind_check`.
  - Client roles may not write the three new columns: extend the existing column guard pattern (see `src/types/itemInputGuard.ts` and its DB trigger) or add a trigger that refuses changes from `authenticated`/`anon`.

- [ ] **Step 1: Write the failing pgTAP tests** in `supabase/tests/shopify_sync_packs_core.sql`.
  - Follow the setup in `supabase/tests/shopify_sync_core.sql`: `BEGIN`, `no_plan()`, the Alywillow consignor `3b8c16cc-b807-4c03-a9ed-de7bdb74ead8`, clear the outbox and alerts, insert a config with `sync_paused = FALSE`, and finish with `ROLLBACK`.
  - Fixtures:
    - single S (qty 30, `inv-S`, synced)
    - pack P1 (`inv-P1`, synced, `pack_of_item_id = S`, `pack_size = 12`)
    - pack P2 (`inv-P2`, synced, pack of S, size 6)
    - unsynced pack U (pack of S, `sync_enabled = false`)

    Set pack columns with `set_config('ravenpos.pack_refresh','on',true)` around the fixture update.
  - Assertions:
    - `resolve_stock_target(P1, 2)` returns `(S, 24)`.
    - `resolve_stock_target(S, 2)` returns `(S, 2)`.
    - `resolve_stock_target(U, 2)` returns `(U, 2)`, because U isn't synced.
    - After `UPDATE items SET quantity = 18 WHERE id = S` (run as service role):
      - P1.quantity = 1
      - P2.quantity = 3
      - one outbox row for S with delta −12
      - no outbox row for `inv-P1` or `inv-P2`
    - After S is set to −1: P1.quantity = −1 and P2.quantity = −1.
    - `UPDATE items SET quantity = 5 WHERE id = P1` without the flag raises (`throws_ok`) with the message `'Pack counts follow their single; adjust the single or sell the pack'`.
    - `apply_shopify_inventory_level('inv-P1', 7, now(), 'webhook')->>'outcome'` = `'pack'`, and P1 is unchanged.
    - `shopify_reconcile_candidates('[{"inventory_item_id":"inv-S","available":0}]')` has no row for P1 or P2.
    - Inserting an alert with kind `pack_unsupported` succeeds.
    - Setting `pack_of_item_id` as `authenticated` raises.

- [ ] **Step 2: Run the tests and check they fail.** Run `supabase test db`. Expected: FAIL (the column or function doesn't exist).

- [ ] **Step 3: Write the migration.**
  - Re-create `items_shopify_outbox`, `apply_shopify_inventory_level` and `shopify_reconcile_candidates` by copying their latest bodies:
    - `items_shopify_outbox` from `20261210130000_shopify_adjust_request_id.sql`
    - the other two from `20261210122000_shopify_sync_core_rpcs.sql`

    Add only the pack checks. Re-state their existing REVOKE and GRANT lines.
  - Re-create the alert kind check using the full list from `20261210131000_shopify_sync_watchdog.sql`, plus `'pack_unsupported'`.
  - `items_pack_refresh`: SECURITY DEFINER. It fires when `NEW.quantity IS DISTINCT FROM OLD.quantity` and packs exist for `NEW.id`. Save the previous flag, set the flag, then `UPDATE items SET quantity = floor(NEW.quantity::numeric / pack_size)::int WHERE pack_of_item_id = NEW.id AND id IN (SELECT id FROM items WHERE pack_of_item_id = NEW.id ORDER BY id FOR UPDATE)`. Restore the flag afterwards.
  - `items_pack_guard`: raises the exact message above when `OLD.pack_of_item_id IS NOT NULL`, the quantity changes, and `COALESCE(current_setting('ravenpos.pack_refresh', true), '') <> 'on'`.

- [ ] **Step 4: Run the tests and check they pass.** Run `supabase test db`. Expected: all files pass, including the existing `shopify_sync_*.sql`.

- [ ] **Step 5: Commit.**
```bash
git add -- supabase/migrations/20261219120000_shopify_packs_core.sql supabase/tests/shopify_sync_packs_core.sql
git commit -m "Packs: pack columns, redirect helper, refresh and guard triggers" -- supabase/migrations/20261219120000_shopify_packs_core.sql supabase/tests/shopify_sync_packs_core.sql
```

### Task 2: Sales and adjustments move pack stock onto the single

**Files:**
- Create: `supabase/migrations/20261219121000_shopify_packs_stock_paths.sql`
- Create: `supabase/tests/shopify_sync_packs_stock_paths.sql`
- Create: `scripts/packs-concurrency-check.sh` (a manual concurrency check against the local stack)

**Interfaces:**
- Consumes: `resolve_stock_target` and the triggers from Task 1.
- Produces:
  - `create_pos_sale_with_items(jsonb, jsonb)`: same signature and the same sale lines. Its stock step aggregates by target.
  - `adjust_synced_item_quantity(uuid, integer, text, uuid)`: same signature. It returns `{"quantity": <count of the item passed in>, "replayed": bool}`. For a pack, that's the pack's new derived count.

- [ ] **Step 1: Write the failing pgTAP tests.** Use the Task 1 fixtures plus an employee or admin session. Copy the session setup from `supabase/tests/shopify_sync_sell_below_zero.sql` and `shopify_sync_idempotent_adjust.sql`. Assertions:
  - **Sale of one P1:** S goes 30 → 18 and P1 shows 1. There is one outbox row on S with delta −12. The sale line has `item_id = P1` and quantity 1.
  - **One cart with S ×1 and P1 ×1:** S goes 30 → 17, with no error. There is one outbox row on S with delta −13.
  - **One cart with P1 ×1 and P2 ×1:** S goes 30 → 12.
  - **Sale of P1 ×3 with S at 30:** S goes to −6 and P1 shows −1. The sale succeeds.
  - **`adjust_synced_item_quantity(P1, 1, 'refund_restock', r1)`:** S goes +12. The return is `{"quantity": <floor(S/12)>, "replayed": false}`. The outbox row has `item_id = S`, `delta = 12` and `request_id = r1`.
  - **The same call again with r1:** returns `replayed: true` and doesn't raise. S is unchanged.
  - **`adjust_synced_item_quantity(P1, 2, 'refund_restock', r1)`** (the same id with a different delta): raises `'Request id reused for a different change'`.
  - **An unsynced pack U sold:** only U's own quantity changes, and the normal insufficient-stock rule applies to it.

- [ ] **Step 2: Run the tests and check they fail.** Run `supabase test db`. Expected: FAIL on the cart and refund assertions.

- [ ] **Step 3: Write the migration.**
  - Copy `create_pos_sale_with_items` from `20261210126000_synced_items_sell_below_zero.sql` and change only the stock CTE:
    - map each `item_id` and quantity through `resolve_stock_target`;
    - `GROUP BY target_item_id`;
    - the UPDATE and the below-zero rule apply to the target;
    - the expected count is the number of distinct targets.
  - Set `ravenpos.quantity_reason` for the stock step to `'sale'`, or keep the existing value if the function already sets one.
  - Copy `adjust_synced_item_quantity` from `20261210130000_shopify_adjust_request_id.sql`:
    - read the passed item with a plain `SELECT` (no lock);
    - resolve the target, then `SELECT … FOR UPDATE` the target row;
    - run the permission and sync checks on the passed item, and also on the target when they differ;
    - in both replay checks, compare `v_prior.item_id` and `v_prior.delta` with the **resolved** target and quantity;
    - UPDATE the target;
    - return the passed item's quantity, read after the update.

  Re-state the REVOKE and GRANT lines.

- [ ] **Step 4: Write `scripts/packs-concurrency-check.sh`.**
  - Against the local DB, open two `psql` sessions at once. Session A runs a sale of P1 inside `BEGIN; … pg_sleep(2); COMMIT`. Session B runs `apply_shopify_inventory_level('inv-S', …, 'webhook')`.
  - Repeat the pair 20 times, in both orders.
  - Exit non-zero if any output contains `deadlock detected`.
  - The script creates and removes its own fixture rows.

- [ ] **Step 5: Run everything.**
  - `supabase test db`: expected PASS.
  - `bash scripts/packs-concurrency-check.sh`: expected `OK: 40 runs, no deadlock`.

- [ ] **Step 6: Commit** the three files by path, with the message "Packs: sales and adjustments move pack stock onto the single".

### Task 3: `shopify_sync_packs` brings pack details in line with Shopify

**Files:**
- Create: `supabase/migrations/20261219122000_shopify_sync_packs_rpc.sql`
- Create: `supabase/tests/shopify_sync_packs_rpc.sql`

**Interfaces:**
- Consumes: the Task 1 columns and flag.
- Produces: `public.shopify_sync_packs(p_bundles jsonb, p_dry_run boolean) RETURNS jsonb`. It is SECURITY DEFINER and granted to `service_role` only.
  - **Input:** an array with one element per Shopify variant where `requiresComponents = true`: `{"inventory_item_id": text, "component_inventory_item_id": text|null, "pack_size": int|null, "multi_component": bool}`.
  - **Output:** an array of changes: `{"item_id", "sku", "name", "change", "old_quantity", "new_quantity", "pack_size", "single_item_id", "voided_rows", "reason"}`.
    - `change` is one of `became_pack | size_changed | single_changed | no_longer_pack | unsupported | supported_again | cleared_not_synced`.
    - `reason` is one of `single_not_synced | multi_component | null`.
  - **When `p_dry_run = true`** it changes nothing and returns the same list a real run would return.

- [ ] **Step 1: Write the failing pgTAP tests.** Use fixtures: single S (`inv-S`, synced, qty 30) and item D (`inv-D`, synced, qty 5), plus one pending, one failed and one sent outbox row on D. Assertions:
  - **Dry run** with `[{inv-D → inv-S, 12}]`: returns one `became_pack`. D is unchanged and its outbox rows are unchanged.
  - **Real run:**
    - D has pack of S, size 12, quantity 2.
    - Its pending and failed rows are `voided`, with `error = 'item became a pack'`, and `voided_rows = 2`. The sent row is untouched.
    - There's a `sync_log` row with `direction = 'pack_change'`, `old_quantity = 5` and `new_quantity = 2`.
  - **The same input again:** returns `[]`.
  - **Size 12 → 6:** returns `size_changed` and D's quantity is 5.
  - **D left out of the input:** returns `no_longer_pack`, D's pack columns are null, and its quantity is unchanged.
  - **A bundle whose component isn't a synced Alywillow item:** returns `unsupported` with reason `single_not_synced`. `pack_unsupported_reason` is set.
  - **A bundle with `multi_component = true`:** returns `unsupported` with reason `multi_component`.
  - **An unsupported item that later becomes valid:** returns `became_pack`, and the reason is cleared.
  - **A pack whose single has `sync_enabled` turned off:** returns `cleared_not_synced`.
  - **D's bundle now draws from a second synced single T:** returns `single_changed`, D's `pack_of_item_id` is T, and D's quantity is floor(T ÷ size).
  - **Calling as `authenticated`:** raises a permission error.

- [ ] **Step 2: Run the tests and check they fail.** Run `supabase test db`.

- [ ] **Step 3: Write the function.**
  - Work only on items of `shopify_sync_consignor_id()`.
  - For each change, lock the single before the pack (`SELECT … FOR UPDATE` on the single, then the pack).
  - Wrap writes to pack quantity in the `ravenpos.pack_refresh` flag.
  - The voided rows' status is `'voided'`: use the same status value that `void_shopify_outbox` sets.

- [ ] **Step 4: Run the tests and check they pass.** Run `supabase test db`.

- [ ] **Step 5: Commit** both files by path, with the message "Packs: shopify_sync_packs RPC".

### Task 4: Read bundles from Shopify

**Files:**
- Modify: `supabase/functions/_shared/shopifySync/client.ts` (the `Variants` document and `listVariants`)
- Modify: `supabase/functions/_shared/shopifySync/types.ts` (`ShopifyVariantRow`)
- Test: `tests/shopify/client.test.ts`

**Interfaces:**
- Produces:
  - `ShopifyVariantRow.pack: { componentInventoryItemId: string; quantity: number } | null`
  - `ShopifyVariantRow.multiComponent: boolean`

  `pack` is set only when `requiresComponents` is true and exactly one component is returned. `multiComponent` is true when `requiresComponents` is true and more than one component is returned.
- Variants document additions: `requiresComponents` and `productVariantComponents(first: 2) { nodes { quantity productVariant { inventoryItem { id } } } }`.

- [ ] **Step 1: Write the failing tests** in `tests/shopify/client.test.ts`, using the file's existing fake fetch:
  - `'listVariants maps a single-component bundle to pack'`: input `requiresComponents: true` with one node `{quantity: 12, productVariant: {inventoryItem: {id: 'gid://shopify/InventoryItem/77'}}}`. Expect `pack` to equal `{ componentInventoryItemId: '77', quantity: 12 }` and `multiComponent` to be `false`.
  - `'listVariants flags multi-component bundles'`: two nodes. Expect `pack` to be `null` and `multiComponent` to be `true`.
  - `'listVariants leaves ordinary variants alone'`: `requiresComponents: false`. Expect `pack` to be `null` and `multiComponent` to be `false`.
  - Every existing `ShopifyVariantRow` literal in `tests/shopify/*.test.ts` gains `pack: null, multiComponent: false`.

- [ ] **Step 2: Run the tests and check they fail.** Run `npx vitest run tests/shopify/client.test.ts`.

- [ ] **Step 3: Implement.** Use `fromGid` for the component id. If `allowList.test.ts` or `rpcContract.test.ts` pins the document text, update the pinned text to match.

- [ ] **Step 4: Check the query cost.** Fill in the dev store's domain, then run:
```bash
shopify app execute --store <dev store> --no-input --query '<Variants document with first: 100>'
```
  If `extensions.cost.requestedQueryCost` is over 1000, lower `PAGE_SIZE` for `Variants` only (add a `VARIANTS_PAGE_SIZE` constant), and record the measured cost in a comment. If the CLI can't reach any store, keep 100 and note "cost not measured" in the commit message.

- [ ] **Step 5: Run checks.** `npm test` and `npx tsc -b`: expected PASS.

- [ ] **Step 6: Commit** the changed files by path, with the message "Packs: read Shopify bundle components".

### Task 5: Reconcile runs the pack sync before candidates

**Files:**
- Modify: `supabase/functions/_shared/shopifySync/reconcile.ts`
- Test: `tests/shopify/reconcile.test.ts`

**Interfaces:**
- Consumes:
  - `shopify_sync_packs` (Task 3)
  - `ShopifyVariantRow.pack` and `multiComponent` (Task 4)
- Produces:
  - `export type PackChange = { itemId: string; sku: string; name: string; change: string; oldQuantity: number | null; newQuantity: number | null; packSize: number | null; singleItemId: string | null; voidedRows: number; reason: string | null }`
  - `ReconcileResult.packChanges: PackChange[]`
  - `export function bundlesFromVariants(variants: ShopifyVariantRow[]): { inventory_item_id: string; component_inventory_item_id: string | null; pack_size: number | null; multi_component: boolean }[]`
  - `hashCorrections(rows: FingerprintRow[], packChanges?: Pick<PackChange,'itemId'|'change'|'packSize'>[])`. The version string becomes `reconcile-corrections-v2`, and the hash adds sorted lines `pack <itemId> <change> <packSize ?? 'none'>`.

- [ ] **Step 1: Write the failing tests** in `tests/shopify/reconcile.test.ts`, using the file's existing fake deps:
  - `'preview dry-runs packs and hides bundle parents from corrections'`:
    - The fake DB is given `shopify_sync_packs` and returns one `became_pack` change.
    - Expect it to have been called with `p_dry_run: true`.
    - Expect `packChanges` to have length 1.
    - Expect no correction row for the bundle's inventory item.
    - Expect no `variant_missing` alert.
  - `'scheduled run applies packs before candidates'`: the call order is `shopify_sync_packs` (`p_dry_run: false`) before `shopify_reconcile_candidates`.
  - `'confirmed run dry-runs, checks the hash, then applies packs'`: the order is a dry run, then the candidates, then a real run. A hash from a preview with different pack changes throws `PreviewOutOfDateError`, and the real pack run is never called.
  - `'unsupported packs raise pack_unsupported'`: a change with `change: 'unsupported', reason: 'single_not_synced'`. Expect one `pack_unsupported` alert, with detail `{ total: 1, items: [{ sku, reason }] }`, raised with `dedupeInsert: true`.
  - `'hashCorrections changes when pack changes differ'`: two hashes with the same rows but different `packChanges` are unequal. A hash with no packs equals the hash with `[]`.
  - Update existing tests that assert on the `v1` hash value.

- [ ] **Step 2: Run the tests and check they fail.** Run `npx vitest run tests/shopify/reconcile.test.ts`.

- [ ] **Step 3: Implement.**
  - Call the pack sync right after the `variants.length === 0` guard.
  - In preview and confirmed modes, `p_dry_run` is true for the first call.
  - In confirmed mode, call the real run after the hash check and before the corrections are applied.
  - Filter candidate rows whose `inventoryItemId` is in the set of bundle parents.
  - In scheduled mode, a failing pack-sync call raises `reconcile_failed` (`source: 'packs'`, REPEATING) and the run continues without packs. In preview and confirmed modes the error propagates.

- [ ] **Step 4: Run checks.** `npm test` and `npx tsc -b`: expected PASS.

- [ ] **Step 5: Commit** by path, with the message "Packs: reconcile syncs packs before candidates".

### Task 6: Admin actions: link preview, enabling packs, status

**Files:**
- Modify: `supabase/functions/_shared/shopifySync/matching.ts` (`LinkPreview`, `buildLinkPreview` or its equivalent, the CSV)
- Modify: `supabase/functions/_shared/shopifySync/admin.ts` (`enableItems`, `resume_preview` / `resume_confirm` pass `packChanges` through, `status` adds packs)
- Modify: `src/lib/shopifySyncAdmin.ts` (types)
- Test: `tests/shopify/matching.test.ts`, `tests/shopify/admin.test.ts`

**Interfaces:**
- Consumes: Tasks 3–5.
- Produces:
  - `LinkPreview.packs: { item: RavenItem; variant: ShopifyVariantRow; single: RavenItem | null; packSize: number }[]`. Bundle parents go here, and never in `untracked`, `matched` or `shopifyOnly`.
  - CSV rows with status `pack`.
  - `SkipReason` gains `'pack_single_not_synced'`.
  - The `status` action result gains `packs: { itemId: string; sku: string; name: string; packSize: number; singleSku: string; singleTracked: boolean | null; quantity: number }[]` and `unsupportedPacks: { itemId: string; sku: string; reason: string }[]`. These are read from `items`.

- [ ] **Step 1: Write the failing tests.**
  - `matching.test.ts`, `'bundle parents are listed as packs'`: the variant has `pack: { componentInventoryItemId: 'S', quantity: 12 }` and `available: null`. The RavenPOS item matches by SKU, and the single S is a RavenPOS item. Expect it in `packs` with `single` set and `packSize: 12`, and not in `untracked`.
  - `admin.test.ts`, `'enabling a pack uses the single's count'`: the single is synced with Shopify available 30. Expect `enable_shopify_item_sync` to be called with `p_available: 2` and the single's `levelUpdatedAt`, then `shopify_sync_packs` with `p_dry_run: false`.
  - `admin.test.ts`, `'enabling a pack whose single is not synced is skipped'`: expect reason `pack_single_not_synced`.
  - `admin.test.ts`, `'resume_preview returns packChanges'`.

- [ ] **Step 2: Run the tests and check they fail.** Run `npx vitest run tests/shopify/matching.test.ts tests/shopify/admin.test.ts`.

- [ ] **Step 3: Implement.** Keep `adminPageContract.test.ts` and `rpcContract.test.ts` passing, and update their pinned shapes where they list result fields.

- [ ] **Step 4: Run checks.** `npm test` and `npx tsc -b`: expected PASS.

- [ ] **Step 5: Commit** by path, with the message "Packs: link preview, enabling packs, status".

### Task 7: Sync page, synced-quantity editor and stock totals

**Files:**
- Create: `src/components/integrations/shopify/PacksSection.tsx`. It lists packs and unsupported bundles from `status`, and warns when `singleTracked === false`.
- Modify: `src/components/integrations/shopify/PreviewStage.tsx` (a packs group in the link preview)
- Modify: the sync page that lays out the sections (the file that renders `StatusSection`; add `PacksSection` after it)
- Modify: `src/components/integrations/shopify/ResumeSection.tsx`, **only if** the Dec 12 changes have been committed or discarded by then. Otherwise render the resume preview's `packChanges` from `PacksSection`, passed down through the sync page state, and leave `ResumeSection.tsx` untouched.
- Create: `src/lib/packs.ts`
- Modify: `src/components/inventory/SyncedQuantityFields.tsx`, `src/components/inventory/ItemForm.tsx`, `src/components/vendor/VendorItemForm.tsx`
- Modify: `src/hooks/useInventory.ts` (summary select and sum), `src/pages/ConsignorDetail.tsx` (around line 387), `src/pages/vendor/VendorInventory.tsx` (around line 203)
- Modify: `src/types/index.ts` (`pack_of_item_id?`, `pack_size?` on `Item`, both excluded from `ItemInput` like `shopify_tracked`), and `src/types/itemInputGuard.ts`
- Test: `tests/shopify/packs.test.ts`, `tests/shopify/adminPageView.test.ts`

**Interfaces:**
- Produces, in `src/lib/packs.ts`:
  - `countsTowardStock(item: { pack_of_item_id?: string | null }): boolean`
  - `packChangeText(c: PackChange): string`
  - `packAdjustHint(packSize: number, singleName: string, adjustBy: number): string`
- `SyncedQuantityFields` gains optional props `packSize?: number` and `singleName?: string`. With them set, the hint reads `Counted from <singleName>`, and below the adjust box it shows `packAdjustHint(...)`.

- [ ] **Step 1: Write the failing tests** in `tests/shopify/packs.test.ts`:
  - `countsTowardStock({ pack_of_item_id: 'x' })` is `false`; `countsTowardStock({})` is `true`.
  - `packAdjustHint(12, 'Individual Bar', 1)` is `'Adjusting by 1 changes Individual Bar by 12'`, and `packAdjustHint(12, 'Individual Bar', -2)` is `'Adjusting by -2 changes Individual Bar by -24'`.
  - `packChangeText`:
    - `became_pack`: `'Set of 12 Bars will become a pack of 12 × its single; its own count of 5 will be dropped'`.
    - `no_longer_pack`: `'Set of 12 Bars is no longer a pack; it keeps its own count again'`.
    - `unsupported` with reason `single_not_synced`: `'Set of 12 Bars is a Shopify bundle, but its single is not synced in RavenPOS'`.
    - `unsupported` with reason `multi_component`: `'Set of 12 Bars is a Shopify bundle of several items; RavenPOS leaves it alone'`.
  - A sum over `[{price: 12.75, quantity: 30}, {price: 153, quantity: 2, pack_of_item_id: 's'}]` using the same reducer as the stock totals gives a value of 382.5 and 30 units.
  - In `adminPageView.test.ts`, the new alert kind `pack_unsupported` has words: `'A Shopify bundle could not be set up as a pack'`.

- [ ] **Step 2: Run the tests and check they fail.** Run `npx vitest run tests/shopify/packs.test.ts tests/shopify/adminPageView.test.ts`.

- [ ] **Step 3: Implement.**
  - Add `pack_of_item_id` to the selects that feed the three totals.
  - The `ALERT_WORDS` entry lives in `src/lib/shopifySyncView.ts`, which has uncommitted Dec 12 changes. If they're still uncommitted, put the pack alert words in `src/lib/packs.ts` as `PACK_ALERT_WORDS` and merge them where the alerts section reads the words (`AlertsSection.tsx`). Point the test at that export.

- [ ] **Step 4: Run checks.** Run `npm test`, `npx tsc -b`, `npm run lint`. Expected: PASS.

- [ ] **Step 5: Check the page in the browser.** Start the dev server (`.claude/launch.json`; add a `vite` entry if it's missing). Open `/admin/shopify-setup` and an Alywillow item's editor, and check the packs section and the pack hint render without console errors. Fixtures come from the local stack.

- [ ] **Step 6: Commit** by path, with the message "Packs: sync page, pack editor hint, stock totals leave packs out".

### Task 8: Docs and the whole-feature check

**Files:**
- Modify: `docs/SHOPIFY_SYNC.md`, adding a "Packs" section after section 1. If the Dec 12 change to this file is still uncommitted, write the section to `docs/SHOPIFY_PACKS.md` instead, and link it from nothing else until merged.
- Modify: `tests/shopify/docsNames.test.ts`, which pins the names used: `shopify_sync_packs`, `resolve_stock_target`, `pack_unsupported`, `pack_of_item_id`.
- Modify: `supabase/tests/shopify_sync_whole_feature.sql`, adding one end-to-end case: a pack becomes a pack through `shopify_sync_packs`, sells, is refunded, and the single and the outbox are right.

The Packs section covers:
- how packs work, in plain words
- that Individual Bar must be tracked in Shopify, with a real count
- the rollout steps from the spec (steps 2–6)
- the `pack_unsupported` alert and what to do about it
- that nothing in RavenPOS creates packs

- [ ] **Step 1: Write the docs and the test updates.**

- [ ] **Step 2: Run everything.** `supabase test db`, `npm test`, `npx tsc -b` and `npm run lint`: all pass.

- [ ] **Step 3: Commit** by path, with the message "Packs: docs and whole-feature test".
