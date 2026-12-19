# Alywillow packs in RavenPOS: design

Date: 2026-12-17. This builds on `2026-12-10-alywillow-shopify-sync-design.md` and `2026-12-11-shopify-sync-untracked-and-sku-match-design.md`. Read those first; this document describes only what changes.

## Intent

Alywillow now sells packs as Shopify fixed bundles, made by the separate "Alywillow Cases" Shopify app (code in `/Users/jonah/Alywillow_Apps/wholesale-cases`; see its `docs/HANDOFF.md`). The first pack is WARRIOR Nutrient Bar Cleanser's "Set of 12 Bars", RavenPOS SKU `ALY-WAB-DZN`. It draws 12 from "Individual Bar" (SKU `WAB`) and has no stock count of its own. Shopify works out its availability as floor(Individual Bar ÷ 12), and each one sold online takes 12 bars off.

RavenPOS still treats the set as an ordinary item with its own count, which causes two problems:

- Reconcile finds no usable count for the set in Shopify, so every run raises `variant_missing` for `ALY-WAB-DZN`.
- A set sold in the shop queues a change against the set's own inventory item. Shopify ignores that count now, so Individual Bar never goes down.

Jonah wants RavenPOS to behave like Shopify. A pack has no count of its own. Selling, refunding or adjusting a pack changes its single by quantity × pack size, both in RavenPOS and in Shopify. Jonah plans to roll packs out to every bar cleanser, and to other products that sell by the case: everyone can buy the pack, and wholesalers get 50% off. This has to be solid before any more packs are created in Alywillow.

## Goals

1. A pack item in RavenPOS never holds a count of its own. Every stock movement on it lands on its single as movement × pack size.
2. Shopify only ever receives changes for the single. Nothing is sent to a pack's inventory item.
3. RavenPOS shows a pack's count as floor(single ÷ pack size), as Shopify does, and keeps it current as the single changes from either side.
4. Which items are packs, what each draws from, and the pack size are all read from Shopify. RavenPOS never creates, edits or removes packs.
5. Packs stop raising `variant_missing` and stop appearing as reconcile mismatches, starting with the preview.
6. An item becoming a pack, or going back if it is unlinked in Alywillow, is handled automatically at the next reconcile, and every count change is logged.

## Non-goals

- Creating or editing packs from RavenPOS. That stays in Alywillow Cases and Shopify.
- Bundles with more than one component, such as gift sets. They are reported and left alone (see Edge cases).
- Pricing. A pack's price stays whatever Shopify or RavenPOS has, as today.
- Any change to consignment payouts. A pack sold is one sale line at the pack's price. A set of 12 costs the same as 12 singles.
- Anything for vendors other than Alywillow.

## Anti-goals

- **Never block a sale for lack of stock.** Synced items already sell below zero (decided 2026-12-10). A pack sold while the single shows 11 takes the single to −1. In Jonah's words, a negative count means something wasn't counted right, and that is useful to see.
- **Never write to Shopify's catalog.** No new scopes and no new kinds of mutation. The Shopify app's permissions and the fixed list of operations in `client.ts` stay as they are, apart from extra fields on the existing variants read.
- **Never count stock twice.** The bars inside a pack must not be counted once as bars and again as packs, either in Shopify or in stock-value figures.
- **No silent count changes.** When an item becomes a pack, it drops its own count and its unsent queued changes, and that is logged.
- **A stock path that forgets about packs fails loudly.** It must never drift silently.

## Constraints

- Shopify owns the count. RavenPOS sends ± changes only (`inventoryAdjustQuantities`), as today.
- RavenPOS changes stock on a synced item in only two places:
  - Sales: `create_pos_sale_with_items`, one `UPDATE items … FROM` across all lines, with no explicit row locks (`20261210126000_synced_items_sell_below_zero.sql`).
  - Refunds and manual adjustments: `adjust_synced_item_quantity`, with request-id replay protection (`20261210130000_shopify_adjust_request_id.sql`). `src/hooks/useRefunds.ts` calls it and retries automatically.

  There is no separate void path. Inbound counts arrive through `apply_shopify_inventory_level`, and reconcile corrections and recovery-point restores (`restore_shopify_sync_snapshot`) also go through it. The `items_shopify_outbox` trigger turns every RavenPOS-originated quantity change into a queued change.
- Reading bundles needs only `read_products`, which the sync already has. The fields are `ProductVariant.requiresComponents` and `productVariantComponents { quantity productVariant { id inventoryItem { id } } }`.
- In Shopify a variant can be a bundle or a component, never both, and bundles can't be nested. So a pack's single is never itself a pack.
- Shopify computes bundle availability from stock across all locations, while RavenPOS syncs one location. Goal 3 holds only while the single is stocked at that one location (see Open questions).
- The database is shared with production, so migrations stay additive.
- Postgres raises SQLSTATE 27000 ("tuple to be updated was already modified by an operation triggered by the current command") when a row trigger changes a row that the same statement will update later. The design must never have a trigger update a row that the firing statement also targets.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **Redirect in the database.** A pack's stock movements are moved onto its single, and the pack's stored `quantity` becomes a copy of floor(single ÷ size). Every screen and report that reads `items.quantity` keeps working. | The movements and locking need careful work in the database. |
| B | Teach every screen and report about packs, and compute pack counts on the fly. | Touches many screens and makes pack counts expensive to read. |
| C | Translate only what goes to Shopify (a pack sale sends −12 for bars) and leave RavenPOS's own pack count alone. | Rejected: RavenPOS and Shopify drift apart, which is the opposite of what Jonah wants. |

Jonah picked A on 2026-12-17 and left the details to the builder ("go with whatever you think is best").

**How A is built (revised after the builder check).** The first draft redirected inside a `BEFORE UPDATE` trigger on the pack row. That trigger would update the single while the sale's own statement was still updating rows, which raises SQLSTATE 27000 for a pack sold alone and for a pack sold together with its single. So:

- The redirect happens **in the two stock functions**, through one shared helper.
- A trigger on pack rows acts only as a **guard**: it refuses any other attempt to change a pack's count.

The result is the same as Jonah approved; only the mechanism changed.

## Design

### Where packs are recorded

Each pack item records its own pack details:

- `items.pack_of_item_id uuid`: null if the item isn't a pack. It references `items(id)`.
- `items.pack_size integer`: null if the item isn't a pack, and at least 1 if it is.

Only the sync (service role) sets or clears these, never client roles. A check constraint keeps the two columns together: both null or both set. The sync writes them only when the pack and its single both belong to the Alywillow consignor and both have sync enabled.

The builder may use a separate table instead. Columns on `items` keep the helper and guard to a single row read.

### Reading packs from Shopify

The `Variants` query in `client.ts` gains two fields:

- `requiresComponents`
- `productVariantComponents(first: 2) { nodes { quantity productVariant { id inventoryItem { id } } } }`

`first: 2` is enough to tell one component from several. `ShopifyVariantRow` gains `pack: { componentInventoryItemId, quantity } | null` and a `multiComponent` flag. The builder should check the query cost at `PAGE_SIZE = 100` with the nested connection and lower the page size if it is too high.

### Bringing packs in line (`shopify_sync_packs`)

A new RPC, `shopify_sync_packs(p_packs jsonb, p_dry_run boolean)`, compares the bundles Shopify reports with RavenPOS and returns the list of pack changes.

Reconcile runs it **right after reading Shopify and before the candidates are computed**:

- A **preview** calls it with `p_dry_run = true`. Candidates are then computed as if the changes had been applied, so the preview already shows the set as a pack and not as `variant_missing`.
- The **preview hash includes the pack changes**, so a confirmed run applies exactly what was previewed.
- A **scheduled or confirmed** run applies the changes first, then computes candidates.

The link preview and enabling items use the same read and the same dry-run listing.

What the RPC does:

- **Becomes a pack.** This applies to a synced Alywillow item whose inventory item is a single-component bundle, where the component's inventory item is linked to a synced Alywillow item. The RPC:
  - sets `pack_of_item_id` and `pack_size`;
  - voids the item's unsent queue rows (`pending`, `failed`, `needs_review`), with the reason "item became a pack";
  - sets its `quantity` to floor(single ÷ size), with the refresh flag set (see Guard);
  - logs the old count, the new count and the voided rows.
- **Pack size changed.** It updates `pack_size`, recomputes the count and logs the change.
- **No longer a bundle** (unlinked in Alywillow Cases). It clears the pack columns and the item is ordinary again. Because this runs before candidates are computed, the same run picks up the item's own Shopify count (usually 0 after an unlink) through the normal correction path. It logs the change.
- **Not supported.** This covers a bundle whose single isn't linked or synced in RavenPOS, and a bundle with several components. The item is not made a pack. Instead:
  - Raise a new alert, `pack_unsupported`, listing the SKUs and the reason.
  - Mark the item so that reconcile skips it, `variant_missing` ignores it, and the outbox queues nothing for it. Shopify ignores a bundle parent's own count, so a queued change would "succeed" and quietly do nothing.
  - RavenPOS sales of it still go through and reduce only its local count. The alert says what to fix.

  The builder chooses the marker: a column, or the existing `sync_enabled` semantics.

`shopify_reconcile_candidates` leaves out pack items and unsupported bundles, since neither has a count to compare.

### Moving stock (the redirect)

A new helper, `public.resolve_stock_target(p_item_id uuid, p_quantity integer)`, returns `(target_item_id, target_quantity)`:

- For a pack whose pack details are set, it returns `(pack_of_item_id, p_quantity × pack_size)`.
- For anything else, it returns the input unchanged.

**Sales.** `create_pos_sale_with_items` changes its stock step:

1. Map every line through the helper.
2. Aggregate by target item. A sale with one single and one set gives the single −(1 + 12).
3. Run its one `UPDATE … FROM` over the targets only.

The `ravenpos.quantity_reason` setting records the source of the movement, for example "Sale (incl. Set of 12 Bars ×1)". Sale lines still record the pack item, its price and its quantity, so receipts, sales history and payouts don't change. The existing below-zero rule applies to the target (the single).

**Refunds and adjustments.** `adjust_synced_item_quantity` maps `(p_item_id, p_delta)` through the helper before its update. The replay check then compares the stored queue row against the **resolved** item and delta (single, delta × size). A retried pack refund is then recognised as a repeat, and not as "Request id reused for a different change". The function returns the pack's new derived count when it was called on a pack.

**Inbound.** `apply_shopify_inventory_level` returns a new outcome, `pack`, without writing when the inventory item belongs to a pack. Packs have no Shopify level, so this only protects against a stray webhook.

`items_shopify_outbox` skips rows that have pack details set, or that are marked unsupported. Nothing is ever queued against a pack's inventory item.

### Keeping the pack's count current

An `AFTER UPDATE OF quantity` row trigger on `items` fires when the changed row is the single for one or more packs. It sets the refresh flag (`ravenpos.pack_refresh = 'on'`, transaction-local) and runs `UPDATE items SET quantity = floor(single ÷ pack_size) WHERE pack_of_item_id = <single>`. The sale and adjust statements never target pack rows, so this never touches a row its firing statement also updates, and 27000 can't occur.

The trigger runs on every change to the single: a redirected pack sale, a sale of singles, an adjustment, an inbound Shopify update, a reconcile correction or a restore.

The refresh uses mathematical floor: `floor(-1 / 12.0) = -1`. A pack shows as negative whenever its single is negative. That flags the counting problem the same way the single does, and the POS treats it as sold out.

### Guard

A `BEFORE UPDATE OF quantity` trigger on rows with pack details set allows a quantity change only when one of these is true:

- the refresh flag is on, or
- the change comes from `shopify_sync_packs`, which sets the same flag.

It raises an error in every other case. A stock path added later that forgets about packs then fails loudly instead of drifting. The existing `items_shopify_quantity_guard` keeps applying, as today.

### Locking

- **Sales** lock the single (the target row) through their one `UPDATE`.
- **The refresh** then locks the single's pack rows, sorted by id.
- **Inbound updates** follow the same order: they lock the single, then refresh its packs.
- **`adjust_synced_item_quantity` on a pack** first reads the pack row without locking it (only to resolve the target), then locks the single, then refreshes.

So every path takes single before pack, and pack rows in id order.

**Builder's job:** confirm this order holds in every path, including `shopify_sync_packs`. That RPC should lock the single before writing the pack. Add a concurrency test: a pack sale and an inbound update to the single, at the same time.

### Stock-value figures

Leave pack items out of every figure that adds up stock on hand, so bars aren't counted twice:

- the Inventory page summary: `src/hooks/useInventory.ts`, around lines 517–531
- `src/pages/ConsignorDetail.tsx:387`
- `src/pages/vendor/VendorInventory.tsx:203`

The builder should look for any other sum of `items.quantity` and treat it the same way. Sales-by-category figures (`src/hooks/useAnalytics.ts`, priced from `sale_items`) must keep packs, because pack sales are real sales.

### Admin page (Shopify sync)

These are small changes on the existing page:

- **Link preview and reconcile/resume preview:** show packs as their own group, for example "Set of 12 Bars: pack of 12 × Individual Bar, shows 2". Show pending pack changes from the dry run, such as "will become a pack; its own count of 5 will be dropped".
- **Unsupported bundles:** list them with their reason.
- **Untracked singles:** warn when a pack's single is untracked in Shopify. Shopify leaves untracked components out of bundle math, so the set never sells out online and takes nothing off.
- **The new `pack_unsupported` alert:** appears with the others.

In the item editor, a pack's quantity is read-only and labelled "Counted from Individual Bar". Adjusting a pack is still allowed, and the editor says what will happen, for example "Adjusting by 1 changes Individual Bar by 12".

### Recovery points (restore)

Snapshots don't record pack details, and the builder doesn't need to add them. Instead:

- The helper redirects only while the pack and its single both have sync enabled. If a restore turns off sync on either one, the helper stops redirecting immediately: the pack is treated as an ordinary unsynced item, and nothing goes to Shopify.
- At the next reconcile, `shopify_sync_packs` clears pack details on any item where either side is no longer synced, and logs it.
- A restore never brings a pack's own old count back into play while the pack's sync is on. Its count stays derived.

### Logging

Pack changes (became a pack, size changed, no longer a pack, details cleared after a restore) go to the existing sync event log, if it fits. Each entry records the SKU, the old count, the new count and the number of voided queue rows. If the log doesn't fit, add a `pack_changed` alert kind that is recorded without sending an email.

### Edge cases

- **A pack and its single in one sale:** they are combined into one movement on the single (see Sales).
- **Several packs sharing one single,** for example a set of 12 and the case-line product, which both draw from Individual Bar on the live store today: the refresh updates all of them. If the case line is linked and synced in RavenPOS, it becomes a pack at the same reconcile. That is correct, because it is a bundle in Shopify, and the dry-run preview shows it before it happens.
- **Enabling sync on a pack before its single:** the pack stays unsupported until the single is linked and enabled.
- **A pack whose bundle drew from a different single before:** treat it as "no longer a pack" followed by "becomes a pack", and log both.

## Rollout

1. Ship the migration and functions while the sync is **paused**, following the existing runbook (`docs/SHOPIFY_SYNC.md` section 4).
2. **Count the bars and turn on tracking.** Jonah turns on tracking for WARRIOR Individual Bar and enters a correct physical count, counting bars sealed in cases as bars. This is a stock change only.
   - The Shopify product page now says "Inventory managed by Alywillow Cases", so do this in Shopify's Products → Inventory page or in the Cases app's Stock panel for the WARRIOR set.
   - Jonah reports that Shopify's inventory editor still works.
3. **Check that Individual Bar is linked and synced in RavenPOS.** If it isn't, link and enable it now. Enabling takes Shopify's count, which is why step 2 comes first.
4. **Run a reconcile preview.** It should show:
   - WARRIOR Set of 12 Bars as a pack of 12 × Individual Bar, with its own count about to be dropped;
   - the case-line variant too, if it is linked;
   - no `variant_missing`.

   Then confirm, to resume the sync.
5. **Pilot.**
   - Sell one set in RavenPOS. Individual Bar should drop by 12 in RavenPOS and in Shopify, and the set's count should update.
   - Refund it. The 12 bars should come back.
   - Sell one set online. RavenPOS should show Individual Bar down by 12 and the set count updated.
6. **Only then is Jonah clear to make more packs** in Alywillow Cases. Each new pack is picked up at the next reconcile, and the preview or alert shows it.

The docs (`docs/SHOPIFY_SYNC.md`) gain a "Packs" section covering how packs work, the rollout check above and the new alert. Names are added to `tests/shopify/docsNames.test.ts`.

## Testing

**pgTAP**
- The helper.
- A pack sale, a pack-plus-single sale and a sale of several packs on one single, none of them raising 27000.
- A pack refund, and a retried pack refund with the same request id treated as a repeat.
- A pack adjustment.
- The derived count after a sale of singles, after an inbound apply and after a reconcile correction.
- Negative floor.
- Nothing ever queued against a pack's or unsupported bundle's inventory item.
- The guard refusing a direct pack-quantity update.
- Every `shopify_sync_packs` transition, including dry run and unsupported.
- Unsent rows voided on conversion.
- Restore turning redirect off.

**Concurrency**
- A pack sale and an inbound update to the single at the same time.

**Vitest**
- Parsing the new variant fields.
- Reconcile order: packs before candidates.
- The preview hash including pack changes.
- `pack_unsupported` being raised.
- Preview grouping.
- The stock-value sums leaving out packs.

**Dev store**
- Run the pilot steps against `alywillow-cart.myshopify.com` using Probe Bar's same-product set.

## Left to the builder

- Final names for the new RPCs, alert kind, settings and the unsupported marker.
- Pack details as columns on `items` (proposed) or as their own table.
- Whether the existing event log fits pack log entries.
- Confirming the lock order across every path (see Locking).
- Variant page size, if the nested read is too costly.
- Exact wording on the admin page and in the item editor.

## Calls made without Jonah (check while reading)

1. **An item that becomes a pack loses its own count and its unsent queued changes, and this is logged.** Shopify's Individual Bar count is the truth, and the rollout includes a recount entered in Shopify.
2. **A pack's count goes negative when its single does,** instead of being clamped at 0.
3. **Multi-component bundles, and packs whose single isn't synced, are reported and left alone.** Their sales reduce only RavenPOS's local count.
4. **Stock-value figures leave packs out,** so bars aren't counted twice. Sales figures keep them.
5. **Every bundle linked in RavenPOS converts at once,** including the case-line variant if it's linked. The preview shows each one before it happens.
6. **Recovery-point restores don't snapshot pack details.** Redirecting stops as soon as either side's sync is off, and the next reconcile clears the details.

## Open questions

- Is Individual Bar stocked at more than one Shopify location? If it is, Shopify's set availability (total across locations) and RavenPOS's (one location) can differ.
