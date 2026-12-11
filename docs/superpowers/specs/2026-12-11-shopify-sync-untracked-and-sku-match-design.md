# Shopify sync: untracked items and SKU matching (short design)

Date: 2026-12-11. Follows `2026-12-10-alywillow-shopify-sync-design.md`. Status: approved by Jonah 2026-12-11.

## Why

The first link preview against Alywillow's live store linked only 97 items. 438 more matched by code but were skipped because Shopify does not track their quantity, and 14 were missed because the code sits in Shopify's SKU field while the barcode is blank.

Jonah's decision (2026-12-11): Shopify is the source of truth for the starting counts across the board, tracked or not. Items may go below zero, with a small warning at the register.

## Goals

- Every Alywillow item that matches links and takes Shopify's count, whether or not Shopify tracks it.
- Variants with a blank barcode match on their Shopify SKU.
- Items that Shopify sells without counting do not vanish from the Ravenlia public pages because their count is zero or below.

## Not goals

- No change for other vendors. No new Shopify permissions. No new kinds of Shopify writes (still only the quantity change and the notification subscription).
- No turning "Track quantity" on or off in Shopify. No editing of Shopify products.
- No fix for codes that differ between the two systems, or for barcodes used twice in Shopify. Those need a person.

## Approaches considered

1. **Follow Shopify's tracking switch**: link untracked items but leave RavenPOS's count alone. Safest for the public pages, but the count never comes from Shopify. Rejected by Jonah.
2. **Shopify's number for everything, plus keep untracked items visible** (chosen). Literal source of truth. Needs one extra rule so about 330 items at zero or below stay on the public pages.
3. Shopify's number for everything with no visibility rule. Smallest patch; rejected because those items would disappear from the public pages.

## Facts checked

- Shopify stores a quantity for untracked items and accepts our quantity change on them (dev store, 2026-12-11: 0, +1, same key again, -1; ended at 0).
- Shopify does not lower that number for online orders while tracking is off, so after the starting count only RavenPOS moves it.
- Shopify's notification for an untracked item carries no number. The receiver already ignores those (`untracked` outcome); that stays.
- The register already sells synced items below zero and shows "Count shows N — selling anyway" when the cart asks for more than the count. Nothing to build there.
- Public pages filter on count above zero (`usePublicInventory`, `CategoryPage`, `VendorPage`).

## Design

1. **Matching key.** A variant's key is its barcode; when the barcode is blank, its Shopify SKU. A variant with a barcode never matches by SKU. The existing rules apply to the key unchanged: trim and upper-case, `REMOVE` and blank never match, two variants with the same key go to the duplicates group.
2. **Untracked items with a number are ordinary matches.** They appear under Matched in the preview, link, take Shopify's number at enable, queue RavenPOS changes to Shopify, and are compared by the 15-minute check. The `tracked` condition is removed from the preview, the enable step, the recovery point and the check.
3. **No number at the chosen location** (44 today): still skipped, because Shopify refuses changes for an item not stocked at the location. The group is renamed "No count at this location in Shopify".
4. **Public visibility.** New item column `shopify_tracked` (boolean, null for everything not linked). Set at enable, refreshed by the 15-minute check. Public pages show an item when its count is above zero, or when it is a synced item with `shopify_tracked = false`. If Alywillow later turns tracking on, the item follows the normal above-zero rule again within 15 minutes. The other-vendor guard covers the new column.
5. **Register.** No change (see facts).

## Left to the builder

- Whether the visibility rule lives in the three queries or in one shared helper.
- How the check passes the tracked flag to the database (extend the existing levels payload or a second call).
- Preview wording for matched items that Shopify does not track (a count or a small label).

## Release

One migration (applied before the web deploy: the public pages of the new build filter on the column it adds), redeploy `shopify-sync-admin` and `shopify-reconcile`, then the web deploy. The version stays 3.14.0: the desktop build for 3.14.0 was never tagged, so no register runs it yet, and a new version number would need its own release notes for every account type. Run the preview again afterwards; the preview hash changes, so the earlier preview cannot be linked by mistake.

## Found while building

- The "count above zero" rule is also in the database's public read rules on `items` (three policies, two of them created outside the migration history). The migration rewrites each one only when it reads exactly as known and warns otherwise.
- A plain SKU fallback would have broken one live match (a product whose SKU equals another product's barcode). Hence "a barcode always wins".

## Changed after an independent review of the build

- A Shopify SKU is trusted only when one variant in the whole store carries it. If another variant (with or without a barcode) has the same SKU, the item goes to the duplicates group and is not linked.
- SKU matches are marked in the preview and the CSV, with the Shopify product name beside the RavenPOS name, so each can be checked before linking.
- The migration rewrites every public read rule that tests both the count and "listed", whatever else it says, and stops with nothing applied if a rule filters on the count in any other shape. It gives up after five seconds rather than wait on a busy table.
- The tracked flags are written only after a check's read has been judged sound, and before the recovery point when enabling.
- Release order: the migration goes to the database before the web app is deployed. The other order empties the public pages for every vendor until the migration lands.
- Known limit, not fixed: an untracked product that is later deleted, archived or set to draft in Shopify stays on the RavenPOS public pages at zero or below until its item is set to Inactive.
