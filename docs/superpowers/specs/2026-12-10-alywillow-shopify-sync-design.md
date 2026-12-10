# Alywillow ↔ Shopify inventory sync — design

Date: 2026-12-10
Status: approved by Jonah 2026-12-10

## Intent

Alywillow sells the same physical stock two ways: online through its Shopify
store and in person through the RavenPOS register at Ravenlia Galleria.
Everything ships from one building, so there is one pool of stock.

Today RavenPOS holds placeholder quantities for Alywillow (most items sit at
100). We want RavenPOS to carry Shopify's real counts, and from then on a
stock change on either side should show up on the other.

## Goals

1. Alywillow's RavenPOS quantities are replaced with Shopify's.
2. A RavenPOS change (sale, refund restock, manual edit, vendor edit, offline
   sale) reaches Shopify without depending on a browser staying open.
3. A Shopify change (online order, restock, manual adjustment) reaches
   RavenPOS.
4. Drift between the two is detected and corrected automatically, and visible
   to an admin.
5. Every step of the rollout can be undone.

## Anti-goals (hard limits)

These must be true by construction, not by care:

- **Nothing is ever removed from or edited in Alywillow's Shopify catalog.**
  The integration can change inventory quantities and nothing else.
- **No other Ravenlia vendor is affected.** No item outside the Alywillow
  consignor (`3b8c16cc-b807-4c03-a9ed-de7bdb74ead8`) can be linked, synced,
  overwritten or created by this feature.
- **No RavenPOS item is deleted** by this feature, ever.

## Non-goals

- Syncing names, prices, images, descriptions or categories. Alywillow's
  RavenPOS copy is curated by hand (see `ALYWILLOW_UPDATE_REFERENCE.md`).
- Syncing orders, customers or sales figures.
- Supporting more than one Shopify store or more than one location.
- Changing how the register decides whether a sale is allowed for any item
  that is not synced.

## What exists today, and why it cannot be reused as is

The repo has a Shopify sync from January 2026, built against a test store
(`docs/SHOPIFY_SYNC.md`, `supabase/functions/*shopify*`). No item is linked or
sync-enabled as of the July 15 backup, and `shopify_config` is empty.
Problems:

| Problem | Where |
|---|---|
| Import inserts a new item per Shopify variant; would duplicate or collide with all 569 Alywillow items | `import-shopify-products` |
| Import picks the consignor by name and auto-creates one at 60% | `import-shopify-products` |
| Webhook ignores `location_id`; import/force-sync use all-location totals | `shopify-webhook`, `force-sync-from-shopify` |
| Push is called from the browser after a sale, best effort, no retry | `useSales.ts`, `useInventory.ts`, `useRefunds.ts`, `offlineCashSales.ts` |
| Push requires an admin user, so employee sales never push | `push-to-shopify` |
| Loop prevention is a 10-second timer | `shopify-webhook` |
| Uses REST API version 2024-01 (retired) and assumes app and store share an owner | `_shared/shopify.ts` |
| RavenPOS SKU (`ALY-LPU-001`) equals Shopify **barcode**, not Shopify SKU (`LPU`) | data |

## Approaches considered

**A. Patch the existing sync.** Keep browser-initiated pushes and fix the
holes. Least work, but a closed tab, a dropped connection or a Shopify blip
loses the update for good and nothing notices.

**B. Server-side queue with reconciliation — chosen.** The database records
every quantity change itself; a background worker delivers to Shopify with
retries; webhooks bring Shopify changes in; a scheduled job compares both
sides. Chosen because no update depends on a browser, and drift is caught.

**C. Polling only.** Pull counts every few minutes, no webhooks. Simple, but
counts are minutes stale, so the register and the online store can both sell
the last unit.

Jonah picked B on 2026-12-10 and asked for the most reliable outcome.

## How the anti-goals are enforced

**Shopify catalog is untouchable**

- The Shopify app is granted only `read_products`, `read_inventory`,
  `write_inventory`, `read_locations`. Without `write_products` Shopify itself
  rejects `productDelete`, `productUpdate` and `productVariantsBulkUpdate`
  (confirmed against the 2026-10 docs). Products and variants cannot be
  removed or edited by this app no matter what our code does.
- `write_inventory` is broader than "change a count": it also permits
  `inventoryItemUpdate`, `inventoryDeactivate`, `inventorySetQuantities` and
  `inventoryMoveQuantities`. Shopify does not block those, so we do:
  every Shopify call goes through one client module
  (`_shared/shopifyClient.ts`) that holds a fixed allow-list of operations
  and throws on anything else. The allow-list is: the read queries,
  `inventoryAdjustQuantities`, `webhookSubscriptionCreate`,
  `webhookSubscriptionDelete`. No other file may call `fetch` against
  Shopify.
- A test fails the build if any other Shopify mutation name, or a direct
  Shopify `fetch`, appears under `supabase/functions`.
- On every run the worker reads `currentAppInstallation.accessScopes` and
  refuses to do anything if any scope beyond the four above is present.
- We only ever send **deltas** (+/-n). We never send an absolute "set to n",
  so a RavenPOS bug cannot stamp a wrong number over Shopify's count.

**Other vendors are untouchable**

- `shopify_config` gains `consignor_id` (FK to `consignors`) with a CHECK
  constraint pinning it to Alywillow's UUID. It replaces `consignor_name`;
  nothing looks a consignor up by name or creates one. Pointing the sync at
  a different vendor would take a new migration, on purpose.
- `shopify_config` is currently writable by any signed-in app user
  (`040_employee_anon_auth_and_rls_hardening.sql`). Its policies are replaced
  with admin-only read and write.
- A database trigger on `items` rejects any row where `sync_enabled` is true
  or a `shopify_*` id is set unless `consignor_id` equals the configured one.
  It also rejects moving a linked item to another consignor.
- The outbox trigger (below) only fires for rows with `sync_enabled = true`
  and a `shopify_inventory_item_id`. For every other vendor's items it is a
  no-op.
- Every write this feature makes to `items` filters on the configured
  `consignor_id` in SQL, in addition to the trigger.
- No shared function (`create_pos_sale_with_items`, refund logic, inventory
  hooks) changes behaviour for non-synced items. Shared client code changes
  in two ways only: the old browser-side push calls are deleted, and
  quantity writes gain a branch that is taken only when the item has
  `sync_enabled = true` (see "Quantity writes on synced items"). For every
  other item the code path is byte-for-byte what it is today, and a test
  asserts that.

**No RavenPOS deletes**

- No `DELETE FROM items` anywhere in the feature. Items that have no Shopify
  match are reported and left alone.

## Design

### Shopify connection

- Alywillow creates a custom app in **their own** Shopify Dev Dashboard and
  installs it on their store with the four scopes above. Shopify removed
  admin-created custom apps on 2026-01-01, and the client-credentials grant
  only works when app and store belong to the same Shopify organization, so
  the app must live in Alywillow's organization, not Ravenlia's.
- RavenPOS stores the client ID and client secret as Supabase function
  secrets (`SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`). It requests a
  24-hour token with the client-credentials grant when needed and caches it
  in memory per invocation. No token is stored in the database.
- GraphQL Admin API, version pinned to `2026-10` (supported until October
  2027). REST is not used.
- `shopify_config` (one active row) holds: `store_name`, `location_id`,
  `location_name`, `consignor_id`, `sync_paused` (the off switch),
  `paused_reason`, `paused_at`. `webhook_secret` is dropped; webhooks are
  verified with the app's client secret.

### The model

Shopify holds the truth for the count. RavenPOS holds a mirror plus any of
its own changes that Shopify has not acknowledged yet:

```
RavenPOS quantity = Shopify available + RavenPOS changes not yet delivered
```

Outbound changes are deltas; inbound changes are absolute counts corrected by
the undelivered deltas. That one rule removes the echo problem: when our own
push comes back as a webhook, the delivered delta is no longer pending, so the
webhook's count is already the right answer.

### Quantity writes on synced items

The outbox (next section) turns each RavenPOS quantity change into a delta.
That is only correct if the change was computed from the current count.
Today most client paths write an absolute number computed from whatever the
browser last loaded: the item edit form always submits `quantity` even when
only the name changed (`ItemForm.tsx`), refund restock reads then writes
(`useRefunds.ts`), scan-inventory and bulk edit do the same. Example of the
damage: both sides at 10; an admin opens the edit form; an online order of 3
makes both sides 7; the admin fixes a typo and saves `quantity = 10`; the
outbox sends +3; both sides now agree on 10 and three sold units are back on
sale with nothing to detect it.

So, for synced items only:

- A `BEFORE UPDATE` trigger on `items` rejects a quantity change made
  directly by a client role (`authenticated`, `anon`) when the row is
  sync-enabled. Changes made inside `SECURITY DEFINER` functions (the sale
  RPC already is one) or by the service role pass. The error message says to
  use an adjustment. Non-quantity edits are unaffected, and an update that
  includes an unchanged quantity passes.
- New RPC `adjust_synced_item_quantity(item_id, delta, reason)`,
  `SECURITY DEFINER`, applies `quantity = quantity + delta` atomically. It
  authorizes the caller the same way the existing item policies do (admin,
  employee with inventory access, or the vendor who owns the item) and
  refuses items that are not sync-enabled.
- Client code, when `item.sync_enabled` is true: refund restock, scan
  inventory and `decrementQuantity` call the RPC with a delta; the item form
  and bulk edit show quantity read-only with an "adjust by +/- n" control;
  CSV import skips the quantity column and says so.
- **Full stock counts for Alywillow are done in Shopify, not RavenPOS.**
  Shopify's `available` excludes units committed to unfulfilled online
  orders that are still physically on the shelf, so a shelf count typed into
  RavenPOS would put those units back on sale. RavenPOS records movements
  (sold, returned, +/- adjustment); Shopify owns the count.

This fails closed: an old client that still writes an absolute quantity to a
synced item gets an error instead of corrupting both systems. Old desktop
builds log, rather than show, a failed refund restock, so every register
must be on the new build before stage 4 (rollout precondition).

### Selling below zero (decided by Jonah, 2026-12-10)

Synced items can be sold when RavenPOS shows fewer than the quantity being
bought. The customer is holding the item, so the sale is real; the count
goes negative on both sides (Shopify permits negative counts) and gets
corrected in Shopify.

- `create_pos_sale_with_items`: the stock condition becomes
  `item.quantity >= quantity_sold OR item.sync_enabled`. Non-synced items
  hit the same check, with the same error, as today.
- `POS.tsx`: the two client-side stock checks (scan and quantity change)
  skip the block when `item.sync_enabled` and show a warning on the line
  instead ("Count shows 0 — selling anyway").
- Offline cash sales of synced items therefore replay successfully instead
  of being parked as failed.
- The public storefront and item listing policies already hide items with
  `quantity <= 0`; that is unchanged.
- Tests: a non-synced item at 0 is still refused; a synced item at 0 sells
  and queues a -1.

### Outbound: RavenPOS → Shopify

New table `shopify_outbox`:

| column | notes |
|---|---|
| `id` uuid pk | also the Shopify idempotency key |
| `item_id` uuid, FK `ON DELETE SET NULL` | |
| `shopify_inventory_item_id` text | copied at insert so the row survives item edits |
| `delta` integer, non-zero | `NEW.quantity - OLD.quantity` |
| `status` | `pending`, `sending`, `sent`, `failed`, `needs_review`, `voided` |
| `attempts`, `next_attempt_at`, `last_error` | |
| `first_attempt_at` | starts the 24-hour idempotency clock |
| `created_at`, `sent_at` | |

Rows are never deleted.

Trigger `items_shopify_outbox`, `AFTER UPDATE OF quantity ON items`, fires
when the quantity changed, the row is sync-enabled and linked, and the change
did not come from the sync itself. "From the sync itself" is signalled by a
transaction-local setting (`set_config('ravenpos.sync_origin', 'shopify',
true)`) that only the inbound function sets. The trigger inserts one outbox
row in the same transaction as the quantity change, so a change cannot be
committed without being queued.

This captures every write path without touching any of them: the sale RPC,
refund restocks, admin and vendor edits, bulk edits, offline-sale replay,
`decrementQuantity`.

Worker (edge function `shopify-sync-worker`):

- Started every minute by `pg_cron` + `pg_net`, using the same mechanism and
  secret pattern as the weekly schedule email job
  (`056_retry_employee_weekly_email_job_after_cron_secret.sql`). The outbox
  trigger also kicks it immediately through `pg_net` so normal latency is a
  few seconds; the cron tick is the guarantee.
- Does nothing if `sync_paused`.
- Claims due rows through an RPC that uses `FOR UPDATE SKIP LOCKED`, so two
  overlapping runs cannot send the same row.
- Sends `inventoryAdjustQuantities` (`name: "available"`, `reason:
  "correction"`, the configured location, `changeFromQuantity: null` passed
  explicitly as the API requires, `referenceDocumentUri` carrying the row
  id) with `@idempotent(key: <row id>)`. One row per call, so the payload
  for a key never changes.
- Shopify remembers an idempotency key for **24 hours**. Inside that window
  a resend of an already-applied row is not re-applied. All automatic
  retries (exponential backoff) therefore stop 12 hours after
  `first_attempt_at`.
- **After each successful send, the worker re-reads that item's `available`
  and `updatedAt` from Shopify and applies it** through
  `apply_shopify_inventory_level`, in the same step that marks the row
  `sent`. RavenPOS is then correct without waiting for the echo webhook.
- Failure handling distinguishes two cases:
  - Shopify definitively refused (a `userErrors` entry or a 4xx other than
    429): nothing was applied. The row becomes `failed` after retries and an
    admin may retry it at any time.
  - The outcome is unknown (timeout, network error, 5xx) and the 12-hour
    window has closed: the row becomes `needs_review`. It is never resent
    automatically, because a resend after key expiry could apply twice. The
    admin page shows Shopify's adjustment history for the item (matched on
    `referenceDocumentUri`) and the admin marks it delivered or resends.
  - Both raise an alert. Both still count as undelivered in the model.
- Rows stuck in `sending` for more than 2 minutes are returned to `pending`
  and resent with the same key.

### Inbound: Shopify → RavenPOS

Webhook topic `inventory_levels/update`, subscribed through the Admin API so
it is signed with the app's client secret. The existing `shopify-webhook`
function is replaced in place (same URL).

On each delivery:

1. Verify `X-Shopify-Hmac-SHA256` over the raw body. Reject on failure.
2. Check `X-Shopify-Shop-Domain` equals the configured store.
3. Insert into `shopify_webhook_events` keyed on `X-Shopify-Webhook-Id`
   (unique). A duplicate delivery stops here with 200.
4. Ignore, with 200, if `location_id` is not the configured location, if no
   item has that `shopify_inventory_item_id`, if the item is not
   sync-enabled, or if `sync_paused`. The event row records which.
5. If the item has an outbox row in `sending`, record the event as
   `deferred` and do not apply it. A send is in flight, so we cannot tell
   whether this count already includes it; the worker's re-read after the
   send supersedes this webhook.
6. Otherwise call `apply_shopify_inventory_level(inventory_item_id,
   available, shopify_updated_at, source)`.
7. Always answer inside Shopify's 5-second limit.

`apply_shopify_inventory_level` is a `SECURITY DEFINER` function executable
only by the service role. In one transaction it:

- locks the item row;
- ignores the update if `shopify_updated_at` is older than the last one
  applied for that item (webhooks are not ordered);
- sums undelivered outbox deltas for the item (`pending`, `failed`,
  `needs_review`; never `sending`, which is handled by deferral);
- sets `sync_origin` and updates `quantity = available + undelivered`;
- stores `shopify_available` and `shopify_level_updated_at` on the item;
- writes a `sync_log` row.

New `items` columns: `shopify_available integer`, `shopify_level_updated_at
timestamptz`. A partial unique index on `shopify_inventory_item_id` makes the
lookup unambiguous.

Remaining limit: a webhook that predates one of our pushes but is delivered
after it would carry an older `updated_at` than the worker's post-send
re-read and is ignored by the ordering check. If Shopify's timestamps tie at
one-second resolution the count can be off by the pushed amount until the
next webhook or reconcile. Reconciliation is the backstop.

### Reconciliation

Edge function `shopify-reconcile`, every 15 minutes by cron and on demand
from the admin page:

- Reads `available` at the configured location for every linked variant.
- For each item computes `expected = available + undelivered deltas`.
- If RavenPOS differs and the item has had no outbox or webhook activity in
  the last 2 minutes, corrects RavenPOS through
  `apply_shopify_inventory_level` with source `reconcile`. Busy items are
  left for the next run.
- **Circuit breaker:** if one run would correct more than 25 items, it
  corrects none, sets `sync_paused` with a reason, and alerts. Mass drift
  means something is wrong, and it should be looked at, not papered over.
- **Resuming after a pause** (manual or breaker): the admin runs a
  reconcile preview that lists every correction it would make, confirms it,
  and that one confirmed run is exempt from the breaker. Sync is unpaused
  only after it completes. This is also the recovery path after a long
  webhook outage.
- Checks the webhook subscription still exists (Shopify deletes API-created
  subscriptions after 8 consecutive failures) and recreates it, with an
  alert.
- Flags linked items whose Shopify variant no longer exists. It does not
  unlink or delete them.

### Admin page and alerts

`/admin/shopify-setup` and the Integrations page are rebuilt around:

- connection status, store, location, last successful push / webhook /
  reconcile;
- counts of pending and failed outbox rows, with retry;
- the pause / resume switch;
- the staged rollout controls below;
- recent `sync_log`.

Alerts (sync paused, failed outbox row, webhook subscription recreated,
scope check failed) appear on that page and are emailed to the admin through
the existing email function setup.

The old "Import Products" and "Force Sync" buttons are removed.

### Retiring the old pieces

Desktop (Electron) installs can run old client code for a while, so the old
endpoints are neutralised rather than just unlinked:

- `push-to-shopify` becomes a stub that returns `{ success: true, skipped:
  true }`. Otherwise an old client would push a sale that the outbox also
  pushes, deducting twice.
- `import-shopify-products` and `force-sync-from-shopify` return 410.
- Browser-side push blocks are deleted from `useSales.ts`,
  `useInventory.ts`, `useRefunds.ts`, `offlineCashSales.ts`.
- `docs/SHOPIFY_SYNC.md` is rewritten.

These ship before any item is sync-enabled.

## Rollout

Each stage is a separate, admin-triggered action. Nothing advances on its
own.

| # | Stage | Writes | Undo |
|---|---|---|---|
| 0 | Alywillow creates the Shopify app; secrets set; code deployed with sync paused and nothing linked | none to data | n/a |
| 1 | **Link preview** (dry run) | none | n/a |
| 2 | **Snapshot** Alywillow's `items` rows to `shopify_sync_snapshots` (full row as jsonb, batch id) and, read-only, Shopify's `available` for every matched variant; also a full `npm run local:pull` backup | snapshot only | n/a |
| 3 | **Link**: write the three `shopify_*` ids on matched items; `sync_enabled` stays false | Alywillow items, ids only | clear ids from snapshot |
| 4 | **Pilot** (precondition: every register is on the new build): for 5 chosen items, set quantity from Shopify and turn sync on, in one transaction per item; create the webhook subscription | 5 items | pause; restore the 5 from snapshot |
| 5 | Watch for several days; exercise both directions on a pilot item | | |
| 6 | **Enable the rest** the same way | remaining linked items | pause; restore quantities from snapshot |
| 7 | Optional: create RavenPOS items for Shopify variants that have no match | new Alywillow items | unlist and unlink the rows tagged with that batch id; never delete |

Quantities are replaced at the moment an item is enabled, not before, so no
item sits with a Shopify count that is not being kept current.

**Link preview** matches Shopify variant `barcode` to RavenPOS `sku`
(trimmed, case-insensitive) within the Alywillow consignor and reports:

- matched one-to-one, with current and Shopify quantity side by side;
- RavenPOS items with no Shopify match (left untouched and unsynced);
- Shopify variants with no RavenPOS match, including blank or placeholder
  barcodes such as `REMOVE`;
- barcodes that appear on more than one Shopify variant (known cases:
  `ALY-SAL-PEL`, `ALY-SAL-PEL-BAG`, `ALY-LPU-001`). These are never linked
  automatically;
- variants whose inventory Shopify does not track, or that are not stocked
  at the location. Not linked.

The report is shown on screen and downloadable as CSV. Stage 3 links exactly
the one-to-one set from a preview the admin has confirmed, and re-checks it
at apply time.

**Stopping:** `sync_paused` halts outbound sends and inbound applies at once.
While paused, RavenPOS changes keep queuing and are delivered on resume, so
sales made during a pause are not lost; inbound changes are picked up by
reconciliation on resume.

**Full restore (RavenPOS):** a documented SQL procedure pauses sync, sets
Alywillow items' `quantity` and `shopify_*` columns back to a chosen
snapshot batch and turns sync off. It touches only rows in the snapshot.
Undelivered outbox rows are real stock movements (mostly sales), so by
default they are still delivered; the admin may instead mark them `voided`.

**Undoing changes in Shopify:** we never "set" a Shopify count. Every delta
we ever sent is a `sent` outbox row. An admin tool selects sent rows (by
time range or item) and queues the opposite deltas as new outbox rows, after
showing the list for confirmation. The stage-2 record of Shopify's counts
gives a reference point to check the result against.

## Behaviour changes to expect

- Alywillow items can be sold at the register when the count shows 0 or
  less, with a warning. Every other vendor's items are still blocked at 0.
- Shopify allows negative counts (the product export shows some). RavenPOS
  mirrors them as is.
- Alywillow quantities in RavenPOS can no longer be typed over; they change
  by sale, refund or a +/- adjustment. Full counts are done in Shopify.
- Alywillow's public storefront listings on Ravenlia will show real stock.

## Testing

- SQL tests under `supabase/tests/` on the local clone
  (`docs/local-supabase-clone.md`): direct client quantity writes to synced
  items are rejected while the sale RPC and the adjust RPC succeed, and
  writes to non-synced items behave exactly as before; outbox trigger fires
  only for linked,
  enabled Alywillow items; other consignors' items never produce outbox rows
  and cannot be linked; `apply_shopify_inventory_level` arithmetic with
  pending deltas, stale timestamps and concurrent sales; snapshot and
  restore.
- Worker, webhook and reconcile tested against a mocked Shopify GraphQL
  endpoint: retry and backoff, idempotent resend, HMAC failure, duplicate
  delivery, wrong location, wrong shop, paused, scope-check failure, circuit
  breaker.
- A test that fails if any Shopify mutation other than
  `inventoryAdjustQuantities`, `webhookSubscriptionCreate` or
  `webhookSubscriptionDelete` appears in `supabase/functions`.
- End to end against a Shopify development store before the live store is
  connected. The live store sees no write until stage 4.
- Existing smoke tests (`tests/smoke`) and payout tests still pass.

## Open decisions for Jonah

Neither blocks the build; both are settled after the stage-1 report.

1. RavenPOS items with no Shopify match: left as they are, unsynced
   (default, Claude's call), or hidden from sale?
2. Stage 7, creating RavenPOS items for unmatched Shopify variants: decide
   once the report shows how many there are. Not built until asked for.

## Left to the builder

- Exact GraphQL query shapes and page sizes; whether to batch several outbox
  rows into one `inventoryAdjustQuantities` call (if so, one idempotency key
  per batch, stored on the rows).
- Confirming `reason: "correction"` is in Shopify's allowed list (the docs
  use it in the adjust example but the list was not read).
- Whether to show Shopify's `committed` figure next to the count on the
  admin page.
- How the cron secret and function URL are supplied on the hosted project;
  follow the existing weekly-email job and confirm it is still supported.
- Migration file naming, following the timestamped convention in
  `supabase/migrations`.
- UI layout within the existing admin design system.

## Not yet verified

- The live database. Counts here come from the 2026-07-15 backup; stage 1
  re-reads everything live.
- Alywillow's Shopify store: location id, how many variants carry barcodes,
  whether inventory tracking is on for all of them. Stage 1 answers this.
- Whether Alywillow's own Dev Dashboard app can use the client-credentials
  grant against its store. The docs say same-organization apps can; stage 0
  proves it with a read-only call before anything else is built on it.
- Whether all desktop registers can be forced onto the new build, or need
  updating by hand before stage 4.
