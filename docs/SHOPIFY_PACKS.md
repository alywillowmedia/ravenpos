# Packs: Shopify bundles in RavenPOS

This document is for the shop owner and for whoever runs the release. It explains packs, how to bring them live safely, and what to do when one misbehaves. It is a companion to `docs/SHOPIFY_SYNC.md` and is meant to become section 1a of it once the December 12 edits to that file are merged.

Words used here:

- **Pack:** a Shopify bundle variant that is a fixed number of another item. Example: WARRIOR Nutrient Bar Cleanser "Set of 12 Bars" (SKU `ALY-WAB-DZN`) is 12 of "Individual Bar".
- **Single:** the item a pack is made of (here, Individual Bar).
- **Pack size:** how many singles one pack holds (here, 12).

---

## 1. How packs work

A pack has no stock of its own. Its count is always the single's count divided by the pack size, rounded down.

- 30 bars on the shelf: the set of 12 shows 2.
- 11 bars: it shows 0.
- If the single goes below zero, the pack shows below zero too (-1 bar shows -1 set). That is the same rounding rule: always round down.

Every stock movement on a pack lands on the single, multiplied by the pack size:

- Sell 2 sets: the single drops by 24, in RavenPOS and in Shopify. The sale line on the receipt still says "2 x Set of 12 Bars".
- Refund 2 sets: the single goes up by 24.
- Adjust a set by +1: the single goes up by 12.

Sales are never blocked for lack of stock. A pack can be sold when the single is at zero or below, the same as any other synced item. Consignment payouts are unchanged: a pack sale pays out on the pack's price, like any other sale.

Packs are made in Shopify only, with the vendor's "Alywillow Cases" app. RavenPOS never creates packs. It notices them at the next check against Shopify (within 15 minutes) and shows them on the Shopify sync page, in the Packs section.

In the item editor, a pack's synced quantity shows "Counted from" and the single's name. You cannot type a count into it.

---

## 2. Individual Bar must be tracked in Shopify

The pack's count in Shopify is worked out from the single's count in Shopify. If Shopify is not tracking the single (Track quantity is off), the count in Shopify cannot follow.

Shopify may show "Inventory managed by Alywillow Cases" on the product page. That does not stop you changing counts: use Products, then Inventory in Shopify, or the Stock panel in the Cases app.

Before packs go live, turn on tracking for the single and enter a real physical count. Count bars sealed in cases as bars.

---

## 3. Release and rollout steps

### Release steps (for whoever runs the release)

Ship with sync **paused**, following `docs/SHOPIFY_SYNC.md`, section 4, for pointing the tools at the right project, pausing and the checks after each step. In this order:

1. **Database: apply the five new migration files, in this order, before deploying any function.** The functions below call database functions these files create, so the database goes first.
   1. `supabase/migrations/20261219120000_shopify_packs_core.sql`
   2. `supabase/migrations/20261219121000_shopify_packs_stock_paths.sql`
   3. `supabase/migrations/20261219122000_shopify_sync_packs_rpc.sql`
   4. `supabase/migrations/20261219123000_shopify_linked_count_packs.sql`
   5. `supabase/migrations/20261219124000_shopify_adjust_requests.sql`

   ```
   supabase db push
   ```

   The list it shows before asking you to confirm must be exactly these five files. If it shows any other file, answer no and ask your developer. A message about a lock timeout means the `items` table was busy for more than five seconds and nothing was applied from that file: run it again at a quieter moment.
2. **Edge functions: redeploy the four Shopify sync functions.** Each one imports shared code that changed for packs (`supabase/functions/_shared/shopifySync/client.ts`, `supabase/functions/_shared/shopifySync/reconcile.ts` or `supabase/functions/_shared/shopifySync/admin.ts`, directly or through `supabase/functions/_shared/shopifyReconcileDeps.ts` and `supabase/functions/_shared/shopifySync/webhook.ts`):

   ```
   supabase functions deploy shopify-sync-admin
   supabase functions deploy shopify-reconcile
   supabase functions deploy shopify-sync-worker
   supabase functions deploy shopify-webhook
   ```

   No other function imports these files.
3. **Frontend: merge to `main`.** Vercel builds the web app from `main` by itself. Check that the deploy finished without an error.

Then do the rollout below.

### Rollout steps

Do these in order, with sync **paused** (see `docs/SHOPIFY_SYNC.md`, section 4, for how to ship and pause).

1. **Count the bars and turn on tracking.** In Shopify, turn on Track quantity for Individual Bar and enter the real count. This changes stock only. Do this first: enabling the single in RavenPOS copies Shopify's count, so a wrong count here becomes the count everywhere.
2. **Check that Individual Bar is linked and synced in RavenPOS.** If it is not, link it, then turn sync on for it. Enabling takes Shopify's count, which is why step 1 comes first.
3. **Run the preview.** On the Shopify sync page, press "Check pending pack changes" in the Packs section. It should show:
   - WARRIOR Set of 12 Bars as a pack of 12 from Individual Bar, with its own old count about to be dropped;
   - the case-line variant too, if it is linked;
   - no new `variant_missing` alert.

   An older `variant_missing` alert for the set (raised before this release, when RavenPOS still expected the set to have its own count in Shopify) stays listed until someone acknowledges it. That is expected: acknowledge it once the preview shows the set as a pack.

   If the preview says unsent changes for the set will be dropped (for example "and 2 unsent changes for it will be dropped"), those are changes to the set's own count that RavenPOS has not sent to Shopify yet, usually set sales or adjustments made at the register while paused. They are dropped, not moved onto Individual Bar.
4. **Recount Individual Bar right before you confirm.** Count the bars again and enter the count in Shopify the same way as in step 1, then confirm straight away, with no set sold at the register between the recount and the confirm. Why: until you confirm, the set is still an ordinary item. A set sold at the register before the confirm is queued as a change to the set's own count, and when the set becomes a pack that queued change is dropped. The 12 bars it took never come off Individual Bar. A recount just before the confirm already reflects those bars leaving the shelf; a set sold after the recount does not.

   Then confirm, to resume the sync. Resuming also applies the pending pack changes.
5. **Pilot.**
   - Sell one set in RavenPOS. Individual Bar should drop by 12 in RavenPOS and in Shopify, and the set's count should follow.
   - Refund it. The 12 bars should come back.
   - Sell one set online. RavenPOS should show Individual Bar down by 12 and the set's count updated.
6. **Only then make more packs** in Alywillow Cases. Each new pack is picked up at the next check, and the Packs section or an alert shows it.

### The order for linking and enabling

Always: **link, then enable the single, then enable the pack.**

1. Link both items to their Shopify variants.
2. Turn sync on for the single. It takes Shopify's count.
3. Turn sync on for the pack. Its starting count is the single's Shopify count divided by the pack size, rounded down.

If you try to enable the pack first, it is skipped with "This is a pack; turn sync on for its single first". Enable the single, then try the pack again.

---

## 4. The `pack_unsupported` alert

RavenPOS raises a `pack_unsupported` alert ("A Shopify bundle could not be set up as a pack") when it finds a Shopify bundle it cannot use. The item is left as an ordinary item with its own count, and it is not counted from anything. The Packs section lists it under "Shopify bundles RavenPOS can't use as packs" with one of these reasons.

**Its sales and adjustments change RavenPOS only. They never reach Shopify**, and Shopify's count is never copied back to it. That is true even though the item editor still says "Synced with Shopify" for it. Shopify ignores a bundle's own count, so sending changes for it would do nothing. When the bundle is marked unsupported, any of its changes still waiting to be sent are dropped. Keep its RavenPOS count right by hand until the cause below is fixed.

| Reason | What it means | What to do |
| --- | --- | --- |
| `single_not_synced` | The bundle's single is not linked in RavenPOS, or sync is off for it. | Link the single, turn sync on for it, and the next check sets the pack up. If Shopify is not tracking the single, do the first rollout step of section 3 first. |
| `multi_component` | The bundle holds several different items (for example a gift set of three products). RavenPOS only supports one item times a number. | Nothing to fix in RavenPOS. It is left alone on purpose. If you need it as a pack, rebuild it in Alywillow Cases as one item times a number. |
| `invalid_component` | The bundle's size is missing or less than 1, or it is made of itself or of another bundle. | Fix the bundle in Alywillow Cases so it is a plain number of one ordinary item. |

Once the cause is fixed, the next check (every 15 minutes) sets the pack up and the alert can be acknowledged.

---

## 5. When something looks wrong

**The pack's single is not tracked in Shopify.** The Packs section warns "Shopify is not tracking this pack's single". Turn on Track quantity for the single in Shopify, and recount Individual Bar there first. This is the first real rollout step. Until then the pack's count in Shopify will not follow.

**The pack's count looks wrong.** The pack has no count to fix: it is derived. Fix the single instead.
- If the physical bar count is wrong, adjust the single (use "Adjust by" on Individual Bar), or fix it in Shopify.
- If a set was really sold or refunded and not recorded, sell or refund the pack. The single moves by the right amount.

Do not try to edit the pack's count directly. RavenPOS refuses it.

**A pack's count differs between RavenPOS and Shopify.** Check the single's count in both places first. The pack follows the single.

**A pack stops being a pack in Shopify.** The next check turns it back into an ordinary item. Nothing queued is dropped: a pack never has queued changes of its own, because its movements are queued on the single. It gets its own count from Shopify at the next check after that.

**Something else.** Pause the sync (`docs/SHOPIFY_SYNC.md`, section 5) and ask a developer.

---

## 6. Where things live in the code

- `shopify_sync_packs`: the database function that makes, resizes and unmakes packs from what Shopify reports.
- `resolve_stock_target`: the database function that redirects a pack movement to its single, times the pack size.
- `pack_active_single`: the helper that says whether a pack's single is in a state to take its movements.
- The `items` columns `pack_of_item_id`, `pack_size` and `pack_unsupported_reason`.
- Reconcile runs the pack sync first, then works out corrections. Packs are left out of stock totals and of reconcile corrections.
- `shopify_adjust_requests`: the table that remembers each adjustment's request id, so a retried adjustment is applied once even for items whose changes are never sent to Shopify (unsupported bundles, packs whose single is not synced).
- Tests: `supabase/tests/shopify_sync_packs_core.sql`, `supabase/tests/shopify_sync_packs_rpc.sql`, `supabase/tests/shopify_sync_packs_stock_paths.sql`, `supabase/tests/shopify_sync_adjust_replay.sql` and the whole-feature case (phase 13h) in `supabase/tests/shopify_sync_whole_feature.sql`.
