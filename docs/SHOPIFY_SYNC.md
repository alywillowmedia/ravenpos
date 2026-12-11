# Shopify inventory sync (Alywillow)

This document is for the shop owner and for whoever runs the release. It says how the sync works, how to switch it on safely against the real store, how to stop it, and what to do when it complains.

Read sections 3 and 4 completely before you touch production. The names, commands and numbers in this document are checked against the code by an automated test (`tests/shopify/docsNames.test.ts`); the step-by-step descriptions were read against the code by hand. Anything that was **not** run for real is listed in section 9.

Contents:

1. How it works
2. What it can never do
3. Before the real store: a dry run
4. Rollout runbook (release order, release steps 1 to 8, Alywillow's side, stages 1 to 7, pilot checks)
5. Stopping and undoing
6. Handling the queue
7. Troubleshooting
8. Day-to-day rules for staff
9. Known limits and things not yet proven
10. Where things live in the code

Words used in this document:

- **Webhook:** a message Shopify sends to RavenPOS the moment something changes in the shop (here: a stock count).
- **Queue (the outbox):** the list in the database of changes waiting to be sent to Shopify. The page calls it the "Queue".
- **Idempotency key:** a label sent with every change so that if the same change reaches Shopify twice, Shopify applies it once.
- **Edge function:** a small program that runs on Supabase's servers (the worker, the webhook receiver, the check, the page's helper).
- **Supabase Vault:** Supabase's encrypted store for secrets, kept inside the database.
- **pgTAP, Vitest, Deno, GraphQL:** names of testing tools, the runtime the functions run on, and the kind of request Shopify accepts. You do not need to use them; they appear in the lists of where things live.

---

## 1. How it works

Alywillow sells the same physical stock online (Shopify) and in the shop (RavenPOS). One building, one pool of stock. The sync keeps the two counts in step for **Alywillow's items only**.

The model, in one line:

> RavenPOS count = Shopify count + RavenPOS changes that Shopify has not confirmed yet.

- **Shopify owns the count.** RavenPOS records movements (a sale, a refund, a plus or minus adjustment) and sends each one to Shopify as a change of plus or minus N. It never sends an instruction to set the count to a total.
- **RavenPOS keeps a mirror.** When Shopify's count changes (an online order, a restock, a manual edit in Shopify), Shopify tells RavenPOS, and RavenPOS takes Shopify's count and adds any changes of its own that Shopify has not confirmed yet.
- **Nothing depends on a browser.** Every quantity change on a synced item is written to a queue in the database in the same moment (the outbox, called the queue on the page). A background job delivers the queue to Shopify and retries on failure.
- **Drift is caught.** Every 15 minutes a check compares every synced item with Shopify and corrects RavenPOS where it differs.

The parts:

| Part | What it does | How often |
|------|--------------|-----------|
| Database trigger | Writes every quantity change on a synced item into the queue | Instantly, inside the sale or edit |
| `shopify-sync-worker` | Sends queued changes to Shopify, then reads the item's new count back | Every minute, and kicked immediately when a change is queued |
| `shopify-webhook` | Receives inventory-changed messages from Shopify and applies them | Near-immediate (seconds) |
| `shopify-reconcile` | Compares every synced item with Shopify and corrects drift | Every 15 minutes, and on demand from the page |
| `shopify-sync-admin` | Does everything the "Shopify sync" page asks for | When you click |

A change from Shopify and a change from RavenPOS cannot loop. A delivered change is no longer unconfirmed, so when Shopify echoes it back the count is already right.

Who is synced? An item is synced when its `sync_enabled` flag is on **and** it belongs to the Alywillow vendor. Nothing else is ever synced (section 2).

What is not synced: names, prices, pictures, descriptions, categories, orders, customers. Only counts.

Where you work: the sidebar entry "Shopify setup" (Store group) opens the page titled "Shopify sync" at `/admin/shopify-setup`. The Integrations page has a card with a button "Open Shopify sync" that goes to the same place. Only admins can open it.

---

## 2. What it can never do

Two hard limits, enforced in the code and database, not by care:

1. **It never removes or edits anything in Alywillow's Shopify catalog.** It can only change inventory counts.
2. **It never touches any other vendor's items.**

A third rule goes with them: **no RavenPOS item is ever deleted by this feature.** An item that is missing in Shopify is reported and left alone. The sync code contains no delete of items.

### How limit 1 is enforced (Shopify side)

| Point | Where |
|-------|-------|
| The Shopify app is granted only `read_products`, `read_inventory`, `write_inventory`, `read_locations`. These permissions stop product, variant, price, image and collection edits and deletes: Shopify itself refuses them, no matter what RavenPOS does. They do not stop every other kind of inventory operation: `write_inventory` also allows setting a count to a total, switching stock off at a location, and editing an inventory item's fields (tracking, cost). Those are blocked only by RavenPOS's own fixed list of operations (next rows). | Shopify app setup (section 4, Alywillow's side); `ALLOWED_SCOPES` in `supabase/functions/_shared/shopifySync/types.ts` |
| The worker and the scheduled or confirmed check read the app's granted permissions on every run. Any permission beyond the four, or a missing one, pauses the sync. (Nothing runs while sync is paused, and a preview does not check them; the check happens when you confirm a resume.) | `assertScopes` in `supabase/functions/_shared/shopifySync/client.ts`; `checkScopesOrPause` in `supabase/functions/_shared/shopifySync/worker.ts` |
| All Shopify traffic goes through one file. It holds seven fixed GraphQL documents (five reads and two writes) and refuses any other operation name. No function accepts query text from a caller. | `supabase/functions/_shared/shopifySync/client.ts` (`DOCUMENTS`, `ALLOWED_OPERATIONS` in `types.ts`) |
| The only writes are `inventoryAdjustQuantities` (a plus or minus change) and `webhookSubscriptionCreate`. Nothing can delete a webhook subscription; remove one by hand in Shopify if ever needed. The mutation that sets a count to a total is not present anywhere. | same |
| Together with the fixed list above, a test scans every file under `supabase/functions` and fails if a product mutation, an inventory mutation other than the adjust, any other Shopify mutation, or a direct call to a Shopify address appears outside the client. | `tests/shopify/allowList.test.ts` |
| The retired old functions are stubs that call nothing. | `tests/shopify/retiredPaths.test.ts` |
| Outbound changes are deltas only. A RavenPOS bug cannot stamp a wrong total on Shopify's count. | `adjustAvailable` in `client.ts` |

### How limit 2 is enforced (other vendors)

| Point | Where |
|-------|-------|
| The sync configuration is pinned to the Alywillow vendor by a database CHECK. Pointing it at another vendor would need a new migration. | `shopify_config_consignor_is_alywillow` in `supabase/migrations/20261210120000_shopify_sync_foundation.sql` |
| Synced is defined in one SQL function, `public.shopify_sync_consignor_id()`: the flag **and** the Alywillow vendor. Leftover flags on other vendors' items from the retired old sync are inert. | foundation migration; `src/lib/syncedQuantity.ts` (`isSyncedItem`); `tests/shopify/syncedQuantity.test.ts` pins the client constant to the migration |
| A trigger refuses to link, enable or sync any item of another vendor, and refuses to move a linked item to another vendor. | `items_shopify_link_guard` in the foundation migration |
| A trigger refuses client changes to the Shopify fields of items. A second trigger makes the guard cover every sync column for every role on any other vendor's item, including the server's own key; an item moved from Alywillow to another vendor has its sync values cleared. | `items_shopify_sync_fields_guard` in `20261210123000_shopify_sync_rollout_rpcs.sql`; `items_shopify_sync_other_vendor_guard` in `20261210129000_shopify_other_vendor_guard_all_roles.sql` |
| The quantity guard and the queue trigger act only on synced items. For every other item the quantity path is exactly what it was before. | `items_shopify_quantity_guard`, `items_shopify_outbox` in `20261210121000_shopify_sync_quantity_paths.sql` |
| Every sync function that writes `items` filters on the configured vendor in SQL as well. | `20261210122000_shopify_sync_core_rpcs.sql`, `20261210123000_shopify_sync_rollout_rpcs.sql` |
| The unique index on the Shopify inventory item id covers Alywillow's items only, so leftovers elsewhere cannot block or be changed. | foundation migration |
| SQL tests (pgTAP) check other vendors' items are refused, unchanged and unqueued. | `supabase/tests/shopify_sync_guards.sql`, `shopify_sync_quantity_paths.sql`, `shopify_sync_rollout.sql`, `shopify_sync_sell_below_zero.sql` |

---

## 3. Before the real store: a dry run

**Do this first.** Run the whole rollout once against a free Shopify development store (free; made from a Shopify developer account) before Alywillow's real store is connected. A mistake in a dry run costs nothing.

**Before you type any command: point the tools at the test project.** In this repository the Supabase command line is already linked to the **production** project: the link is saved in `supabase/.temp/project-ref`, which is tracked in git, so every checkout starts linked to production. Without the steps below, `supabase db push` and `supabase secrets set` in section 4 would change production.

1. Link the command line to the test project, then check it:

   ```bash
   supabase link --project-ref <TEST-PROJECT-REF>
   supabase projects list
   ```

   In the list, the row with the marker (a filled circle) is the project every command will use. It must be the test project. If it is not, stop.
2. Run the web app against the test project: put the test project's address and key in `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (your own local `.env`), start it with `npm run dev`, and open the admin page there. Never use the production site or a production-connected app for the dry run.
3. Run every SQL editor query in the test project's dashboard, not production's.

When the dry run is finished, point the tools back and check before release step 1:

```bash
supabase link --project-ref <PRODUCTION-REF>
supabase projects list
```

The marker must be on the production project, and the app's `.env` must be back to production.

Rules for the dry run:

- **Never use the development store's credentials on the production Supabase project.** The sync links items by barcode. If a development product carried a barcode equal to a real Alywillow SKU, it would link to real items. Use a separate Supabase project (a throwaway test project with the same migrations and functions deployed) or the local copy described in `docs/local-supabase-clone.md`.
- Shopify can only send inventory-changed messages to an address on the internet. A local copy cannot receive them unless it is tunnelled. A separate hosted test project can. Prefer the hosted test project.
- The test database needs the Alywillow vendor row (the sync is pinned to its id) and some Alywillow items. Give the development store products whose **barcodes equal those items' SKUs** (for example `ALY-...` SKUs). The match is barcode to SKU, not Shopify SKU.

What the dry run exercises:

| Part | Exercised? |
|------|------------|
| Alywillow's side: app, scopes, client id and secret, token exchange | Yes (on a development store) |
| Release steps 3 to 6 (migrations, secrets, deploy, schedule) | Yes, on the test project |
| Stages 1 to 7 on the page, including pilot, resume, enable the rest | Yes |
| Pilot checks (a count change in Shopify, a sale and a refund in RavenPOS, an employee register) | Yes |
| Pause, resume with preview, reversal, restore | Yes |
| The Shopify API field names listed in section 9 | **Yes. This is the main point of the dry run.** |
| Release step 7 (every register on the new version) | No (only the real registers) |
| Restoring the backup from release step 2 | **Yes: rehearse it once here** (section 5, Getting back to exactly how it was) |
| Real barcodes, real counts, real volume (about 569 Alywillow items in the July backup) | No |
| Production-specific settings (the production Vault values in release step 6) | No |

Do not go on to the real store until every item on the pilot checklist in section 9 has been seen working.

---

## 4. Rollout runbook

Nothing advances by itself. Every stage is a button you press. Saving the connection leaves sync **paused**.

Who does what:

- **Alywillow** does the Alywillow side (the Shopify app).
- **The owner or developer** does the release steps (Supabase, terminal).
- **The owner** presses the buttons on the page.

### Release order (who does what)

The release has two halves: the database and functions, and the app (web and desktop). **The database goes first.** Do it in this order:

1. **Release steps 1 to 3 below** (pre-flight, backup, migrations), run from the branch. Who: the owner or the developer.
2. **Merge** the branch into `main`. Who: the developer. Not before step 1: see below.
3. **Web app deploy.** Vercel builds the web app from `main` by itself after the merge. Who: the developer checks the Vercel deploy finished without an error, then opens the public shop page and sees items on it.
4. **Desktop build.** Pushing a tag that starts with `v` (for this release, v3.14.0) builds the Windows installer (`.github/workflows/electron-release.yml`). Who: the developer pushes the tag and checks the build finished.
5. **Release steps 4 to 6 below** (secrets, functions, scheduling). Who: the owner or the developer.
6. **Every register updated** (release step 7). Who: the owner, at every register.
7. **Only then stage 5** ("Enable a pilot"). Who: the owner.

Why the database goes first: the public shop pages of this build ask the database for a column (`shopify_tracked`) that migration 17 adds. Until that migration is applied the database refuses those requests, and the public pages show **no items for any vendor**. The other way round is safe: the previous web app and every register keep working unchanged on the updated database.

Which mixed orderings are safe: with the migrations applied, the functions and the app can be updated in either order. Until an item is enabled (stage 5) nothing is synced, and a register on the old version keeps working (sales, refunds, inventory edits). Once an item is synced, an old register can still sell it, but **its quantity edits and refund restocks on that item are refused** by the database. That is why **no item may be enabled until every register shows 3.14.0** in "What's new" (release step 7).

### Release steps (production)

Do them in this order. Do not skip ahead. Each step says how to confirm it worked.

#### Release step 1. Pre-flight (read-only)

Nothing is changed. First check which project the command line points at (this is read-only). The repository's link points at production by default, and a dry run may have left it on the test project:

```bash
supabase projects list
```

The marker must be on the production project. Then open the Supabase dashboard for the production project, SQL editor, and paste each query **one at a time** (the editor only shows the last result).

**1a. Duplicate Shopify links.** Must return no rows.

```sql
select shopify_inventory_item_id, count(*)
from items
where shopify_inventory_item_id is not null
group by 1
having count(*) > 1;
```

What the migration checks: `public.shopify_assert_no_duplicate_links()` counts Shopify inventory item ids that are shared by several items **of the Alywillow vendor**. If it finds any, the migration stops with a message that says how many inventory item ids are shared and ends "Resolve the duplicates first." and nothing is changed. It only counts; it never modifies or deletes. Duplicates on other vendors' items do not stop the migration and are never touched. To see exactly what the migration sees:

```sql
select shopify_inventory_item_id, count(*)
from items
where shopify_inventory_item_id is not null
  and consignor_id = '3b8c16cc-b807-4c03-a9ed-de7bdb74ead8'
group by 1
having count(*) > 1;
```

If this returns rows, stop and ask your developer to resolve them before going on.

**1b. Items carrying the old Shopify flags, by vendor.** Alywillow must show no row, or `sync_on` and `linked` both 0. Flags on other vendors' items are expected and become inert; nothing is changed on them.

```sql
select c.name as vendor,
       count(*) filter (where i.sync_enabled) as sync_on,
       count(*) filter (where i.shopify_inventory_item_id is not null) as linked,
       count(*) as items_with_any_shopify_flag
from items i
left join consignors c on c.id = i.consignor_id
where i.sync_enabled
   or i.shopify_product_id is not null
   or i.shopify_variant_id is not null
   or i.shopify_inventory_item_id is not null
group by c.name
order by c.name;
```

**If the Alywillow row shows `sync_on` or `linked` above 0, STOP and ask your developer.** The rollout assumes Alywillow starts with no Shopify links and sync off. Left-over flags from the old import would make those items count as synced the moment the migrations run, and the "Rollout" section would mark Preview, Link and Pilot as done without the setup recovery point or the count adoption.

**1c. Old Shopify settings rows.**

```sql
select id, store_name, location_name, is_active from shopify_config;
```

The migration keeps these rows but attributes them to Alywillow, **deactivates** them and tidies the store name (lower case, no `https://`, no `.myshopify.com`). So the old setup stops working, and you will save the connection again on the new page (stage 1). Nothing is deleted. Two old columns (`webhook_secret`, `consignor_name`) are dropped; the backup in step 2 keeps them.

**1d. Existing policies on the two tables the migrations lock down.**

```sql
select tablename, policyname, cmd, roles
from pg_policies
where schemaname = 'public' and tablename in ('sync_log', 'shopify_config')
order by tablename, policyname;
```

Expect the old broad policies (open to any signed-in user). After the migrations only "Admins read sync_log" and "Admins manage shopify_config" remain. The migration makes `sync_log` read-only for admins; any session that wrote to it before (the old code) can no longer.

**1e. Deployed edge functions.** In a terminal in the repository:

```bash
supabase functions list
```

Compare the list with the folders in `supabase/functions`. If a deployed function is **not** in the repository, find out what it does. If it writes `sync_log` with a user login, it will break when the migration makes `sync_log` admin-read-only. The old Shopify functions are expected to be here (`push-to-shopify`, `import-shopify-products`, `force-sync-from-shopify`, `get-shopify-locations`, `shopify-webhook`).

**1f. Employees can read and update items at any count.** On a synced item the count can be 0 or below (an online order can take the last unit). The registers then need to read and update such items as an employee.

```sql
select policyname, cmd, roles
from pg_policies
where schemaname = 'public' and tablename = 'items'
order by policyname;
```

Expect, among others, these three rows (they come from `20260827120000_employee_inventory_access.sql`): "Employees can read inventory" (`SELECT`), "Employees can update inventory" (`UPDATE`) and "Employees can add inventory" (`INSERT`). The read one lets an employee see an item whatever its count.

**STOP unless both "Employees can read inventory" and "Employees can update inventory" are there.** Ask your developer to apply that migration first. Without them the symptom is: an employee register cannot find a synced item whose count is 0 or below (it drops out of search, so it cannot be sold), and a refund's restock of such an item is skipped. Admin logins do not show the problem, so it would only appear at the till.

Confirm: 1a returns no rows; 1f shows both employee policies; you understand every row from 1b to 1e.

#### Release step 2. Backup

```bash
export SUPABASE_DB_URL='postgresql://postgres:<DB-PASSWORD>@db.<PROJECT-REF>.supabase.co:5432/postgres?sslmode=require'
npm run backup:db
unset SUPABASE_DB_URL
```

The `unset` removes the password from this terminal session. If the direct address does not connect (some networks cannot reach it), use the Session pooler connection string from the dashboard's Connect page instead. Do not leave the password in your shell history: clear it afterwards.

`npm run backup:db` runs `scripts/backup-supabase-local.sh`. It needs `SUPABASE_DB_URL` (it stops with an error if unset) and either `pg_dump` or the Supabase command line. It writes a new folder `backups/supabase/<date-time>/` containing `roles.sql`, `schema.sql`, `data.sql` and `backup-meta.txt`, and deletes backup folders older than 14 days. The `backups/` folder is ignored by git. It holds all customer data: keep it private.

Confirm: the folder exists and `data.sql` is not empty (`ls -lh backups/supabase/*/data.sql`).

Restoring a backup is a developer job, and it has not been rehearsed for this project. **The backup holds no permissions** (the script dumps with `--no-privileges`): after loading it, the developer must re-apply the GRANT and REVOKE statements from the migrations, or every function (including `shopify_sync_setting` and the sync's database functions) is callable by anyone. The files are plain SQL (`roles.sql`, `schema.sql`, then `data.sql`) that a developer loads with `psql` into an empty database. Supabase also keeps its own daily backups of a hosted project; ask your developer which are enabled before you rely on either.

#### Release step 3. Migrations (before the functions)

The new functions read columns and call functions that the migrations create. Deploying them first would make them fail.

Run `supabase projects list`. The marker must be on the project you mean (the test project during the dry run, production for the real release). If it is not, stop.

Apply the migrations when the shop is quiet: several of them add triggers to the `items` table, which takes a brief lock and waits behind any long-running transaction.

Then run `supabase migration list` (read-only) and confirm the ONLY files not yet applied are the seventeen listed below. If an older migration shows as not applied, STOP and ask your developer (for example `20260827120000_employee_inventory_access.sql`). In particular `20261115120000_cash_rounding.sql` **must already show as applied**: migration 8 below re-creates the register's sale function from that version (plus one line), so applying it without cash rounding would bring cash rounding in silently.

```bash
supabase db push
```

It applies these files, in this order (all under `supabase/migrations`):

1. `20261210120000_shopify_sync_foundation.sql` : the vendor pin, new columns and tables, the pre-flight check, the link guard
2. `20261210121000_shopify_sync_quantity_paths.sql` : the direct-write guard, the queue trigger, the adjust function
3. `20261210122000_shopify_sync_core_rpcs.sql` : apply, claim, complete, fail, reconcile helpers, status
4. `20261210123000_shopify_sync_rollout_rpcs.sql` : snapshot, link, enable, restore, reversal, pause, retry, resolve, discard
5. `20261210124000_shopify_webhook_event_outcomes.sql`
6. `20261210124500_shopify_alert_kinds.sql` : the `reconcile_failed` alert kind, store-name tidy-up
7. `20261210125000_shopify_sync_cron.sql` : the scheduling function (it will report "skipped" for now, see step 6)
8. `20261210126000_synced_items_sell_below_zero.sql` : synced items can be sold when the count shows zero
9. `20261210127000_shopify_admin_page_support.sql` : recovery point list, stuck-change list, `sync_log` lock-down
10. `20261210128000_shopify_sync_settings_from_vault.sql` : reads the project address and the cron secret from Supabase Vault (release step 6)
11. `20261210129000_shopify_other_vendor_guard_all_roles.sql` : every sync column is guarded for every role on other vendors' items; the adjust function accepts only the four known reasons
12. `20261210130000_shopify_adjust_request_id.sql` : every count adjustment carries a request id, so a retry after a lost answer is never applied twice
13. `20261210131000_shopify_sync_watchdog.sql` : the `sync_stalled` alert, the health read the scheduled check makes first, and housekeeping that reports what it gave up on
14. `20261210132000_shopify_delete_guard.sql` : a synced item cannot be deleted while it has changes that have not reached Shopify
15. `20261210133000_shopify_kick_url_and_vault_notice.sql` : the worker kick trims a trailing slash off the project URL, and a failed Vault read leaves a notice in the database log
16. `20261210134000_shopify_webhook_event_retention.sql` : the webhook log is indexed and keeps 30 days (housekeeping removes older entries; recovery points are never removed)
17. `20261210135000_shopify_tracked_flag.sql` : remembers for each linked item whether Shopify tracks its quantity, and keeps a synced item that Shopify does not track on the public pages when its count is zero or below

`supabase db push` lists the files it is about to apply and asks you to confirm. The list must be exactly these seventeen files and nothing else. If it lists any other file, or fewer than seventeen new ones, answer no and ask your developer.

On a project where the first sixteen were applied before file 17 existed (production, on 2026-12-11), the list is file 17 alone. Apply it **before** the web deploy that goes with it: the public pages of that build filter on the column this file adds, and show no items until it exists.

Confirm: it finishes without an error. In the SQL editor, `select count(*) from shopify_outbox;` returns 0 and `select count(*) from shopify_config where is_active;` returns 0. If it stops with the duplicate-links message, go back to step 1a.

Confirm the public read rules (file 17 changes them). In the SQL editor:

```sql
select policyname, qual
from pg_policies
where schemaname = 'public' and tablename = 'items' and cmd = 'SELECT'
  and qual like '%quantity > 0%';
```

Every row must contain `shopify_tracked IS FALSE`. Keep a copy of the output.

If file 17 stops with an error instead:

- A message starting `Read policy` and ending `in a shape this migration does not know`: nothing was applied and nothing is broken. Send the message to your developer; it names the rule and prints its text.
- A message about a lock timeout: the `items` table was busy for more than five seconds. Nothing was applied. Run `supabase db push` again at a quieter moment.

To undo file 17: set each read rule back with `ALTER POLICY ... USING (...)`, replacing `((quantity > 0) OR ((sync_enabled IS TRUE) AND (shopify_tracked IS FALSE)))` with `(quantity > 0)`. Leave the column in place (unused, it changes nothing); dropping it would take these read rules with it. Do this only after the web app is back on a build that does not ask for the column.

#### Release step 4. Function secrets

Names exactly as the code reads them:

| Secret | Used for | Read in |
|--------|----------|---------|
| `SHOPIFY_CLIENT_ID` | The Shopify app's client id | `shopify-sync-worker`, `_shared/shopifyReconcileDeps.ts` |
| `SHOPIFY_CLIENT_SECRET` | The app's client secret. Also checks the signature on every webhook. | same, and `shopify-webhook` |
| `SHOPIFY_SYNC_CRON_SECRET` | The password the scheduled jobs use to call the worker and the check | `_shared/shopifyRequestAuth.ts` |
| `SHOPIFY_SYNC_ALERT_EMAIL` | Who receives alert e-mails | `_shared/shopifyAlertEmail.ts` |
| `RESEND_API_KEY` | Sends the e-mails. It is already set for the other e-mail functions; check it is. | `_shared/shopifyAlertEmail.ts` |

If `RESEND_API_KEY` or `SHOPIFY_SYNC_ALERT_EMAIL` is missing, alerts still appear on the page, but no e-mail is sent.

Make a long random value for the cron secret (keep it; you need the same value in step 6):

```bash
openssl rand -hex 32
```

Run `supabase projects list`. The marker must be on the project you mean (the test project during the dry run, production for the real release). If it is not, stop.

Then set the secrets. Replace the placeholders. Never paste the real values into this document, a chat or a ticket.

```bash
supabase secrets set SHOPIFY_CLIENT_ID=<CLIENT-ID> SHOPIFY_CLIENT_SECRET=<CLIENT-SECRET> SHOPIFY_SYNC_CRON_SECRET=<RANDOM-VALUE> SHOPIFY_SYNC_ALERT_EMAIL=<ALERT-EMAIL-ADDRESS>
```

The client id and secret come from Alywillow (see the Alywillow side, below). If you do not have them yet, set the other two now and the other two later; nothing runs until a store is connected.

The old secrets (`SHOPIFY_STORE_NAME`, `SHOPIFY_LOCATION_ID`, `SHOPIFY_API_VERSION`, `SHOPIFY_WEBHOOK_SECRET`) are no longer read. Leave them or remove them; they do nothing. The store name and location are now saved on the page.

Confirm: `supabase secrets list` shows the names above (it shows names and fingerprints, never values).

#### Release step 5. Deploy the functions

Eight functions: the four new ones and the four retired stubs. Their `verify_jwt` settings are in `supabase/config.toml`; all eight are `false`. That is deliberate: the worker, the check and the admin function check the caller themselves (cron secret or an admin login), and the webhook is checked by Shopify's signature.

Run `supabase projects list`. The marker must be on the project you mean (the test project during the dry run, production for the real release). If it is not, stop.

```bash
supabase functions deploy shopify-sync-worker
supabase functions deploy shopify-webhook
supabase functions deploy shopify-reconcile
supabase functions deploy shopify-sync-admin
supabase functions deploy push-to-shopify
supabase functions deploy import-shopify-products
supabase functions deploy force-sync-from-shopify
supabase functions deploy get-shopify-locations
```

**Why the stubs must be deployed too.** Registers that have not updated yet still call the old functions. The old functions that are still deployed on the server contain the old working code: one would import products and create duplicate items, and one would push a sale to Shopify a second time on top of the new queue, subtracting twice. Deploying the stubs replaces them. `push-to-shopify` answers success with `skipped: true` so old registers carry on. The other three answer 410 "This endpoint has been retired".

`shopify-webhook` keeps the same address as before: `<SUPABASE-URL>/functions/v1/shopify-webhook`.

Confirm: `supabase functions list` shows all eight as updated just now.

#### Release step 6. Scheduling

The migrations in step 3 created the scheduling function but could not schedule anything yet, because two values were not stored: the project address and the cron secret. The sync finds both through `public.shopify_sync_setting`, which looks first in **Supabase Vault** (the encrypted store for secrets in the dashboard, under Integrations, Vault) and then in the older database settings `app.settings.supabase_url` and `app.settings.shopify_sync_cron_secret`.

Open the **SQL editor of the project you mean** (the test project during the dry run, production for the real release) before running any SQL in this step.

Use Vault. The older route, `alter database postgres set "app.settings...."`, is very likely refused for the database role you get in the hosted project's SQL editor (it has not been tried there; the local copy, on the same Postgres version, answers permission denied to set parameter). It is mentioned here only in case your project already has those settings.

The two Vault secrets:

| Vault secret name | Value |
|-------------------|-------|
| `shopify_sync_supabase_url` | The project's address, `https://<PROJECT-REF>.supabase.co`, **without** a trailing slash |
| `shopify_sync_cron_secret` | The same value as the `SHOPIFY_SYNC_CRON_SECRET` secret from step 4. If the two differ the jobs are refused with an unauthorized error. |

1. Check first whether the values are already stored (this shows only true or false, never the values). Run it in the SQL editor:

   ```sql
   select public.shopify_sync_setting('supabase_url') is not null as url_set,
          public.shopify_sync_setting('shopify_sync_cron_secret') is not null as secret_set;
   ```

   `url_set` may already be true (the weekly schedule e-mail job uses the same address as an older setting). Store whichever value is false.
2. Store the missing values, one statement at a time. Replace the placeholders:

   ```sql
   select vault.create_secret('https://<PROJECT-REF>.supabase.co', 'shopify_sync_supabase_url');
   ```

   ```sql
   select vault.create_secret('<RANDOM-VALUE>', 'shopify_sync_cron_secret');
   ```

   Each returns an id. If it answers that the name already exists, the value is stored: to replace it, run the following (the second value is the new one) and, for the cron secret, set `SHOPIFY_SYNC_CRON_SECRET` to the same new value:

   ```sql
   select vault.update_secret(id, '<NEW-VALUE>') from vault.secrets where name = 'shopify_sync_cron_secret';
   ```

   To replace the project address instead, change the name in the `where` to `shopify_sync_supabase_url`.

   Never run `select * from vault.decrypted_secrets`: it shows the values on screen. If the `vault` schema does not exist, enable Supabase Vault in Database, Extensions, then try again.
3. Run the check in step 1 again. Both must now be true. If it errors or still shows false, do not go on.
4. Schedule the jobs:

   ```sql
   select public.shopify_sync_schedule_jobs();
   ```

   It returns `scheduled`, or `skipped: <why>`. The reasons are "pg_cron extension not installed", "pg_net extension not installed", or "missing the project URL or the cron secret". If it says skipped, fix the cause (enable the extension in Database, Extensions; or store the missing value) and run it again. It is safe to run again; it unschedules then schedules.
5. Confirm both jobs exist:

   ```sql
   select jobname, schedule from cron.job order by jobname;
   ```

   You must see two new rows: `shopify-sync-worker` with `* * * * *` (every minute) and `shopify-reconcile` with `*/15 * * * *` (every 15 minutes). Other rows (such as the weekly schedule e-mail) are normal.

**STOP.** If step 4 did not answer `scheduled`, or step 5 does not show both jobs, do not connect the store (stage 1). Without the jobs, nothing retries a failed change and the 15-minute check never runs, yet the page can still show sync as running.

6. Prove the jobs run. Within about 2 minutes of scheduling:

   ```sql
   select j.jobname, d.status, d.return_message, d.start_time
   from cron.job_run_details d
   join cron.job j on j.jobid = d.jobid
   where j.jobname like 'shopify-%'
   order by d.start_time desc
   limit 6;
   ```

   The worker row (`shopify-sync-worker`) must show `succeeded`. That proves the database sent the call. It does not prove the function accepted it: the function's answer is here (not yet run on the hosted project; see section 9):

   ```sql
   select status_code, created from net._http_response order by created desc limit 6;
   ```

   Look only at the newest rows after the worker's start time: the table also holds answers to other calls (the kick on each queued change, other jobs). Status code 200 is good. 401 means the cron secret stored in Vault and the function secret differ. With no store connected yet the worker answers 200 and does nothing. The check (`shopify-reconcile`) only runs every 15 minutes, so its row may take that long to appear.

The secret is not copied into the job. The job reads the stored value each time it runs, so replacing the Vault secret takes effect without scheduling again.

#### Release step 7. Every register on the new version

**Every register and desktop app must be on the new version before any item is enabled** (stage 5). Old registers write quantities directly. For a synced item the database refuses that, so an old register's refund restock or inventory edit would fail (the old desktop builds log it instead of showing it). Old registers' Shopify calls are answered by the stubs from step 5.

How to check each register:

- **Desktop app (installed build):** it updates itself. In the app menu choose File, "Check for Updates" (shortcut Ctrl+Shift+U, Cmd+Shift+U on a Mac). It says "You are running the latest version of RavenPOS." or offers the new version and asks you to restart. After restarting, see the version number below.
- **Desktop app (portable build):** it does **not** update itself. Replace the program by hand.
- **Browser register:** reload the page (hold Shift while reloading).
- **The version number a register is running:** in the sidebar open "What's new". The heading shows "Version" and the number of the **newest release note** in that build. This release adds its note, so a register running it shows **3.14.0** (What's new shows 3.14.0, with the note "Alywillow counts stay in step with Shopify" for admins). A register that still shows 3.13.0 or older has not updated.

(There is no Help or About menu in the desktop app. The "What's new" panel is the only place the number is shown.)

Confirm: write down each register, its version and the time you checked. Do not go on to stage 5 until every register shows 3.14.0 or newer.

#### Release step 8. Confirm the page is empty

Sign in as an admin and open "Shopify setup" in the sidebar. The "Status" section must say "Shopify is not connected yet", and in "Rollout" only the first stage, "Connect your store", is open ("Next"); the rest are "Locked". Nothing is sending or receiving.

---

### Alywillow's side (do this with Alywillow, before stage 1)

Alywillow, not Ravenlia, must own the Shopify app. The sync uses a login method that only works when the app and the store belong to the same Shopify organisation, and Shopify no longer lets store admins create the old kind of custom app (per the design notes; check against what Shopify shows you).

**Done on 2026-12-11 (steps 1 and 2, and the development store):** the app **RavenPOS Inventory Sync** exists in the Alywillow organisation, its released version has exactly the four scopes, and it is installed on the development store **alywillow-cart** only. Its settings file is `shopify/ravenpos-inventory-sync/shopify.app.toml`. It is **not** installed on the real store **alywillow**; do step 3 for the real store only after the dry run.

1. In **Alywillow's** Shopify Dev Dashboard, create a new app.
2. Give it exactly these four Admin API access scopes, and no others: `read_products`, `read_inventory`, `write_inventory`, `read_locations`.
3. Release that version of the app and install it on Alywillow's store (Dev Dashboard, the app's page, Install, choose the store).
4. Hand over the **client id** and **client secret** from the app's settings. Send them privately; they never go in this document.

What those scopes **cannot** do: they cannot create, edit or delete products, variants, prices, images or collections (that needs a product-write permission, which is not granted). What the scopes alone **do not** stop: `write_inventory` also allows setting a count to a total, switching stock off at a location and editing an inventory item's fields (tracking, cost). Only RavenPOS's own fixed list of operations (`client.ts` and its test `tests/shopify/allowList.test.ts`) keeps the sync from doing those. Together they are hard limit 1.

The code refuses to run with the wrong scopes. On every run the worker and the check read the app's permissions. If there is any permission beyond the four, or one of the four is missing, nothing is sent or applied, sync is paused with the reason "Unexpected Shopify permissions", an alert "Shopify access needs attention" appears on the page and an e-mail is sent. In stage 1 the same problem shows as a notice "Shopify has not given RavenPOS the access it needs".

Note the store name (the part before `.myshopify.com`) and which Shopify location holds the stock. Only one store and one location are supported.

---

### Stage 1. "Connect your store"

What it does: asks Shopify (read only) for the app's permissions and the store's locations, and saves the store name and the chosen location.

Buttons: type the store name in "Store name" (a name such as `my-shop`, or paste the address from the browser), press "Look up locations", pick the "Location", press "Save connection".

What changes: one row in `shopify_config`. The sync is left **paused**. If a sync was running, saving pauses it first and asks you to confirm ("Save and pause sync").

What does not change: no item, no count, nothing in Shopify.

Check before moving on: "Status" shows "Paused" with the store and location you expect. Items linked and Items with sync on are 0.

If it fails: "Look up locations" answering "Internal error" usually means a wrong client id or secret, a store name typo, or an app that is not installed on that store. The reason is in Supabase, Edge Functions, `shopify-sync-admin`, Logs.

Undo: before stage 4, save again with other values. Once any item has sync on, changing the store or location is refused ("Pause and roll back item sync before changing the store or location"). **After stage 4, restore the setup recovery point (section 5) before changing the store or location.** The page would let you save a new store or location while items are linked but have sync off, yet those links would still point at the old store and the page offers no way to link again. There is no disconnect button.

### Stage 2. "Preview the link"

What it does: reads every Shopify product variant and every Alywillow item and compares them. Press "Run the preview" ("Run the preview again" later). "Download CSV" saves the full lists.

How it matches: the Shopify **barcode** is compared with the RavenPOS **SKU** (trimmed, upper or lower case does not matter). It is not the Shopify SKU. A match must be exactly one-to-one.

The groups it shows:

| Group | Meaning | What happens later |
|-------|---------|--------------------|
| Matched | One RavenPOS item and one Shopify variant that has a count at the chosen location. Whether Shopify tracks the quantity does not matter: Shopify stores a count either way. | These get linked in stage 4 and take Shopify's count in stage 5 |
| Only in RavenPOS | No Shopify variant found, or the SKU is blank or a placeholder, or the same SKU is on two RavenPOS items | Left alone, unsynced, keep their current count |
| Only in Shopify | No RavenPOS item found, including `REMOVE` and variants with neither a barcode nor a usable SKU | Ignored. This feature creates no items. |
| Duplicate barcodes | Several Shopify variants share a barcode, or a RavenPOS item's code is the Shopify SKU of a blank-barcode variant and of at least one other variant | Never linked automatically |
| No count in Shopify | Shopify holds no count for the variant at the chosen location | Not linked |

How a variant is found: by its barcode. A variant whose barcode is blank is found by its Shopify SKU instead, but only when no other variant in the store carries that SKU. A barcode always wins: a code that any variant carries as its barcode is never matched through a SKU.

A match made through the Shopify SKU is weaker evidence than a barcode, because Shopify lets any number of products share a SKU. Each one is marked "matched by Shopify SKU" with the Shopify product name beside the RavenPOS name, and the Matched heading says how many there are. The CSV has the Shopify name in `shopify_name` and "barcode" or "Shopify SKU" in `matched_by`. **Read every SKU match and check the two names are the same product before stage 4.** If one is wrong, give the right Shopify variant a barcode equal to the RavenPOS SKU, or change the wrong variant's SKU, and run the preview again.

Matched items that Shopify does not track are counted in the Matched heading and marked "(not tracked in Shopify)" in the list and in the CSV. They take the count Shopify has stored, which Shopify does not lower for online orders while tracking is off, so after the start only RavenPOS sales and edits move it (and are sent to Shopify like any other change). That stored count is often zero or below. Such an item stays on the public pages anyway, because Shopify keeps selling it; the 15-minute check re-reads the tracking switch, and an item goes back to the ordinary "count above zero" rule once Shopify tracks it.

Known examples of duplicate barcodes from the July data are `ALY-SAL-PEL`, `ALY-SAL-PEL-BAG` and `ALY-LPU-001`. Read this report carefully. It is your first look at how well the two systems agree, including the RavenPOS and Shopify counts side by side for every match.

What changes: nothing. Nothing is written anywhere.

Check before moving on: the Matched number is plausible (the July backup had about 569 Alywillow items). Skim "Only in RavenPOS" and the duplicates.

Undo: nothing to undo.

### Stage 3. "Save a recovery point"

What it does: press "Save a recovery point". It saves every Alywillow item's current record (count, links, sync flag) and, for matched items, Shopify's count at that moment.

What changes: only the recovery point list. No item changes. Safe to do more than once.

Check: the page says "Saved a recovery point for" and the number of items, with the id and time. Note the id.

Undo: nothing to undo. This is what every later undo goes back to.

### Stage 4. "Link items"

What it does: press the "Link" button (it reads Link, the number, then "matched items") and confirm in the dialog "Link items". It saves, for each matched item, the three Shopify ids (product, variant, inventory item). Linking does not turn sync on and does not change a count.

It needs a recovery point (stage 3) and a preview loaded **in this browser tab** (stage 2). If you reloaded the page, run the preview again. When you press it, the page reads Shopify again and compares. If anything changed since your preview you get "Preview is out of date" and nothing is linked: run the preview again.

What changes: three id columns on the matched Alywillow items.

What does not change: counts, sync flag, other vendors' items, Shopify.

Check: "Items linked" in "Status" equals the matched number.

Undo: restore the **setup** recovery point from stage 3 (section 5). It clears the ids.

### Stage 5. "Enable a pilot"

What it does: tick up to **5** linked items (use "Find an item" to search), press the enable button (it reads "Enable", the number, then "selected"), confirm in "Enable pilot items". For each item it makes **Shopify's count the RavenPOS count** and turns sync on.

Before it does anything it makes sure Shopify has the inventory-changed notification set up (this is the first write to Shopify, a notification subscription, not a product or a count; if it fails, nothing is enabled and you see "Could not set up the Shopify webhook, so nothing was enabled."). Then it saves a fresh recovery point labelled "Saved automatically before enabling items". **Each enable takes its own recovery point.** Then it enables the items one at a time.

**What it means that Shopify's count becomes the starting RavenPOS count.** The count RavenPOS held before is overwritten. An item that RavenPOS shows as 100 and Shopify shows as 7 becomes 7. The old number survives only in the recovery point. That is the point of the sync, but check it: stage 2's report showed both counts side by side. Choose pilot items whose Shopify count you trust, that are physically in the shop, and that are cheap to sell once for the test.

**Enable with the shop closed or quiet**, with no sale of those items at the register and no online order coming in. A sale rung up between the moment the page reads Shopify's count and the moment the item is enabled is never sent to Shopify.

The first enable creates the notification subscription, so expect one alert "The Shopify notification connection was set up again" and one e-mail about it. That is normal, once.

Because sync is still paused, nothing is sent or received yet.

Items that are skipped appear under "Not enabled" with a reason:

| Reason shown | What it means |
|--------------|---------------|
| "Not one of the synced vendor’s items" | The item is not Alywillow's |
| "Not linked to a Shopify product" | Do stage 4 first |
| "Shopify holds no count for this product at the chosen location" | Stock the product at the chosen location in Shopify, then enable it again |
| "Sync was already on" | Nothing to do |
| "Not found in Shopify at the chosen location" | The variant or its stock at this location is gone |
| "Not tried yet: the call ran out of time" | Press "Continue enabling" |
| "Waiting for an earlier change to finish" | A change is being sent; try again in a minute |
| "Shopify’s count was older than RavenPOS’s record" | Try again |
| "Item has open Shopify sync changes" | The item has queued changes; resolve them in the "Queue" first |

When a call runs out of time (it has about 100 seconds), the rest are listed as "Not tried yet: the call ran out of time" and a button "Continue enabling" with the number left appears. Press it.

What changes: those items' count, `sync_enabled`, and the link bookkeeping.

Check: the result says "Sync turned on for" followed by how many of how many items, and shows the recovery point id. "Items with sync on" in "Status" shows N. "Rollout" tells you to resume next.

Undo: pause and restore the recovery point this enable made (section 5). Write down the "Recovery point" id the result shows. If you pressed "Continue enabling", or enabled more than once, **each press made its own recovery point with the same label** (they differ only by time), and each point covers all of Alywillow's items. To undo the whole pilot, restore the **oldest** one: the one shown after your first press. There is no per-item off switch.

### Stage 6. "Resume sync"

Sync does nothing while paused. This stage starts it. Do it with the shop closed or quiet (next paragraph after the steps).

1. In "Status" press "Resume sync" (it scrolls to the "Resume sync" section), or use the "Go to Resume sync" button in "Rollout".
2. Press "Preview corrections". It reads Shopify and lists every synced item that would change, for example RavenPOS 7, Shopify 9. Nothing is applied. It says how many items it lists, how many "would be brought in line with Shopify", and how many differ from the RavenPOS count today. (The first number is the length of the list below it, not a count of everything checked. With nothing to correct the page says "No items with sync on were found." That is normal.)
3. Read the list. After enabling a pilot there should be few or none. **A long list, or large differences (for example RavenPOS 100, Shopify 3 on many items), is a reason to stop, not to press Apply.** It usually means the wrong location or store, or a mass edit in Shopify. Pause, look in Shopify, and ask your developer.
4. Press "Apply and resume" and confirm "Apply corrections and resume".
5. The result reads like: 5 corrections applied, 0 skipped, 0 failed. "Sync is running again." Sync only resumes when none failed. If any failed, sync stays paused; press "Preview corrections" again.

If anything changed since your preview (a sale at the register, an online order, anything), the apply is refused with "Preview is out of date" and **nothing is applied and sync stays paused**. Simply press "Preview corrections" again, then apply. This is on purpose: you confirm exactly what you saw. In a busy shop this can happen again and again, which is why the resume is best done with the shop closed or quiet.

Resuming is also how you restart after any pause (a breaker, an alert, your own pause). This run is not subject to the 25-item circuit breaker, because you looked at the list.

What changes: RavenPOS counts of synced items are set to match Shopify (plus unconfirmed RavenPOS changes), and the pause is lifted.

Check: "Status" shows "Running". "Last check against Shopify" gets a time within a minute or two.

Undo: "Pause sync" (section 5).

### Pilot checks (watch for several days)

Do these on a pilot item with sync running. They are the real proof. Run each, and look at the screen named.

| Check | How long | Where to see it |
|-------|----------|-----------------|
| **1. Shopify to RavenPOS.** In Shopify, add 1 to the item's Available count (Inventory, at the chosen location). The RavenPOS count goes up by 1. | Seconds (the webhook). The 15-minute check corrects it at the latest. | The item's count in Inventory. "Recent activity" shows the item with "Received from Shopify" and the old and new count (for example 7 to 8). "Last change received from Shopify" in "Status" updates. |
| **2. RavenPOS to Shopify.** Ring up a test sale of 1 of the item at the register. RavenPOS drops by 1 at once. Shopify's Available drops by 1. | Within about a minute (the worker runs every minute and is kicked when the sale is saved). | Shopify's Available for the item, and the item's inventory history in Shopify (the adjustment names a reference starting `gid://ravenpos/ShopifyOutbox/`). In RavenPOS, "Last change sent to Shopify" in "Status" updates and "Delivered" in "Queue" goes up by 1. |
| **3. A refund of that sale.** Refund with restock. | same | RavenPOS plus 1 now, Shopify plus 1 within a minute |
| **4. A sale on a zero count.** (Only if you have a safe item.) | | The register warns with "selling anyway" and the sale completes; the count goes below zero on both sides |
| **5. The same on an EMPLOYEE register.** Signed in as an employee (not an admin), find a synced item whose count is 0, sell 1 (the count goes to -1), then refund it with restock. | Within about a minute | The employee can find the item at 0 and at -1, the sale completes, and the refund puts the unit back on both sides. If the employee cannot find the item, see release step 1f. |

Note on "Recent activity": it lists count changes the sync **made to RavenPOS**: received from Shopify, corrected by a check, sync turned on, restored. A normal register sale that goes out to Shopify and comes back with the count unchanged writes **no** line there. Check 2's proof is Shopify's inventory history and the Status and Queue numbers, not a line in "Recent activity".

Also while watching: "Changes that need attention" in "Status" stays 0, "Open alerts" stays 0, and "Checks against Shopify may have stopped" never shows.

Only after several clean days, go on.

### Stage 7. "Enable the rest"

What it does: turns sync on for all the other linked items, the same way as stage 5, in rounds (up to 600 items per call). It is only available **while sync is running** (the page will not widen the rollout during an unresolved pause). The button reads "Enable the rest" followed by the number of items; confirm in "Enable the rest". A recovery point is saved first; skipped items and "Continue enabling" work as in stage 5.

What changes: those items' counts become Shopify's, and sync turns on. This can be hundreds of items at once, so every one of them has its RavenPOS count replaced by Shopify's. Look at stage 2's report again before pressing. **Do it with the shop closed or quiet**, as in stage 5: a sale rung up between Shopify's count being read and the item being enabled is never sent to Shopify.

Check: "Items with sync on" equals "Items linked". Watch "Status", "Alerts" and "Queue" for a day. If a scheduled check finds more than 25 items to correct, sync pauses itself (section 7).

Undo: pause and restore the **oldest** recovery point made during this stage: the one shown after your first press of "Enable the rest". Every round (and every "Continue enabling") makes its own point with the same label "Saved automatically before enabling items", differing only by time. Each point covers all of Alywillow's items, so restoring a later one only undoes the later rounds. Write the first id down when you see it.

Items that never matched (Only in RavenPOS, duplicates, no count in Shopify) stay unsynced, with their old counts. Fix them in Shopify and run stages 2 to 5 for them again.

---

## 5. Stopping and undoing

All of this is on the "Shopify sync" page unless it says otherwise.

### Pause

Press "Pause sync" in "Status". It asks "Why are you pausing?" (required) and confirms.

| Stops | Continues |
|-------|-----------|
| Sending queued changes to Shopify | Register sales of synced items still work |
| Applying Shopify's changes to RavenPOS (the webhook only records them as paused) | Their changes keep queuing and are sent when you resume |
| The scheduled 15-minute check | "Adjust by" edits still work and queue |
| | Direct count typing on synced items stays refused |
| | You can still run a preview, a resume, a reversal, a restore, retry and discard |

Pausing writes an alert "Sync was paused" and sends an e-mail.

Changes made in Shopify while paused are not lost. After resume, the preview lists them as corrections.

### Resume with preview

Exactly stage 6 above. Use it after any pause.

### Reverse changes already sent to Shopify (by date range)

Use this to take back a batch of what the sync sent. Section "Undo", part "Reverse changes already sent to Shopify".

1. Choose "From" and "To" (up to 31 days apart).
2. Press "Preview changes". It lists every change **sent** in that range, with a summary.
3. Read the two summary lines:
   - **Items with sync on:** the reversal changes Shopify, and RavenPOS follows Shopify's new count, so **both** counts move.
   - **Items with sync off:** only Shopify changes. The RavenPOS count is kept.
4. Press the button that reads Reverse, the number of changes, then changes, and confirm "Reverse changes". Each one is queued as the opposite change.
5. The reversals are sent like any change, so sync must be running. If it is paused they wait and go on resume.
6. The page says how many reversals were queued. If some could not be queued, things changed since your preview; preview again.

Only the changes in your preview are reversed (each at most once). Nothing is deleted. A list is cut at 500 changes with a warning: choose a shorter range.

### Restore a recovery point

Goes back to a saved state: counts, Shopify links and the sync flag of Alywillow's items. Use it to undo stage 4, 5 or 7. Section "Undo", part "Restore a recovery point". **Read What a restore changes below before you press it: it is not a gentle undo.**

The kinds of recovery point, as the list calls them:

| Kind | Label | Made by |
|------|-------|---------|
| setup | "Saved from the setup steps" | Stage 3 |
| before enabling | "Saved automatically before enabling items" | Every press of an enable button (stages 5 and 7), one point each |
| before a restore | "Saved automatically before a restore" | Every restore |

Which one to restore:

| To undo | Restore |
|---------|---------|
| Stage 4 (links) | The setup point from stage 3 |
| Stage 5 (the pilot) | The point made by your first enable. If there are several, the oldest of them |
| Stage 7 | The oldest point made during stage 7 (see stage 7). A later point only undoes the later rounds |
| A restore you regret | The point "Saved automatically before a restore" that the restore result named |

Steps:

1. Press "Pause sync".
2. **Wait at least 2 minutes** so a change in the middle of being sent can finish. The restore button stays disabled until then.
3. Choose the "Recovery point".
4. Decide about the tick box "Also discard changes that have not reached Shopify yet (made since the recovery point)":
   - **Not ticked (default):** a change made since the point that Shopify has not received, and that the point did not list, is kept. What happens to it depends on the item (see the table below).
   - **Ticked:** those unsent changes are discarded.
   - Either way, a change that the point listed and that was discarded **since** is **brought back**, in the state the point recorded (a change that was being sent at the time comes back as waiting).
5. Press "Restore this recovery point". Type the word RESTORE in capital letters and press "Restore".
6. The result says how many items were restored and says "To undo this restore" and gives an id. That id is the point saved just before the restore; restoring it undoes the restore. **Sync stays paused.** Before you resume, run "Preview corrections" and read the list: after a restore, counts often differ from Shopify's.

#### What a restore changes

- It changes only Alywillow's items and never another vendor's. It **never writes to Shopify**: Shopify keeps its current counts.
- It compares every Alywillow item with the point and touches an item **only** if its Shopify links or sync flag differ from the point, or a change the point listed has since been discarded, or the item has an unsent change that the point did not list. Every other item is left exactly as it is, count included.
- A touched item gets its Shopify links, sync flag and remembered Shopify count back as in the point.
- A touched item's **count**: if its sync flag is off now and was off in the point, the count is left alone. Otherwise the count becomes the count in the point **plus** the unsent changes that were kept. Changes that were already delivered to Shopify after the point are **not** added back. So an item that had sync on, with months of sales since the point, goes back to its old count. After restoring a setup point, items that had sync on go back to their pre-rollout numbers (many were placeholders at 100). Items that never had sync on keep their count.

What happens to the changes that were kept or brought back:

| The item, in the recovery point | Waiting changes | Failed or needs-review changes |
|---------------------------------|-----------------|--------------------------------|
| Sync on | Sent when you resume | Back in the "Queue" for you to decide |
| Sync off (every item in a setup point; items not yet enabled in a before-enabling point) | **Never sent.** They show as "Stuck" (section 6) | Never sent (they stay in the queue) |

For an item that goes back to sync off, the kept changes are still **added to its restored count**, but Shopify never learns of them. If they were real sales, change Shopify's count by hand. (A change made with "Reverse changes already sent to Shopify" is the exception: it is still sent.)

**Important, after "Resend".** If you used "Resend" on a change (section 6), the original is discarded and a new copy is queued. Restoring a point taken **before** the Resend brings the original back, in the state the point recorded. The tick box does **not** prevent this: it only discards unsent changes the point did not list, so it cannot discard the returned original (the point listed it), and it cannot touch the copy once that has been delivered (a copy is normally delivered within a minute). If the original comes back as waiting and the item has sync on, it is sent when you resume: the same sale reaches Shopify twice. A waiting change is not shown in the "Queue", so the page cannot discard it.

So after such a restore, **do not resume** until the original is dealt with. In the SQL editor, list the unsent changes, then discard the original by its id (only a waiting, failed or needs-review change can be discarded this way):

```sql
select o.id, i.sku, o.delta, o.status, o.reason, o.created_at,
       exists (select 1 from public.shopify_outbox c
               where c.item_id = o.item_id and c.reason = 'resend'
                 and c.delta = o.delta and c.status = 'sent') as resent_copy_delivered
from public.shopify_outbox o
join public.items i on i.id = o.item_id
where o.status in ('pending', 'failed', 'needs_review')
order by o.created_at;
```

```sql
select public.void_shopify_outbox('<ORIGINAL-CHANGE-ID>'::uuid);
```

If you resumed before noticing, the change reached Shopify twice, so Shopify and (because RavenPOS follows Shopify's count) RavenPOS are each too low by the change's amount. Two safe ways to fix it, and one unsafe one:

- **Recommended: add the amount back in Shopify by hand** (Inventory, the item, raise Available by the change's amount: for a sale of 2 the change was -2, so add 2). It needs no tools or developer, touches only that item, and RavenPOS then follows Shopify's new count within seconds.
- **Exact alternative, by a developer:** queue the opposite change for just the duplicate: `select public.queue_shopify_reversal(array['<DUPLICATE-ID>'::uuid]);` (the id of the delivered Resend copy: its `reason` is `resend` and `status` is `sent`; find it with `select id, delta, status, reason, created_at from public.shopify_outbox where item_id = '<ITEM-ID>'::uuid order by created_at desc;`, where `<ITEM-ID>` is the item's id from `select id, sku, name from public.items where sku = '<SKU>';` with the item's SKU; it only queues a reversal for a change that was delivered, once). It is sent by the worker like any change, and RavenPOS again follows Shopify. The result is the same as the hand edit, plus a record in the queue.
- **Do not use "Reverse changes already sent to Shopify" for this.** The page reverses **every** change sent in the date range you choose, and on resume every waiting change goes out at the same moment as the duplicate, so a range that covers the duplicate would also reverse real sales. Only use it if its preview lists nothing but that one change (the same SKU and amount); if it lists anything else, do not confirm.

### If the page is not available: SQL in the Supabase SQL editor

Use these only if the "Shopify sync" page cannot be used ("Could not reach the sync service", section 7). Run them in the production project's SQL editor. The editor runs as the database owner, which is allowed to call these functions. If you get a permission-denied error for the function, run `set role service_role;` first (not tried on the hosted project). Afterwards open a new SQL editor tab (or run `reset role;`) before running anything that schedules jobs, because the scheduling function is for the database owner only.

**Emergency stop: pause.** This is what actually stops sending, applying and the scheduled check.

```sql
select public.set_shopify_sync_paused(true, 'Emergency stop from the SQL editor');
```

Confirm it:

```sql
select sync_paused, paused_reason, paused_at from public.shopify_config where is_active;
```

`sync_paused` must be `true`. If the function call errors, the same effect by hand:

```sql
update public.shopify_config
set sync_paused = true, paused_reason = 'Emergency stop from the SQL editor', paused_at = coalesce(paused_at, now())
where is_active;
```

**Unschedule the jobs (optional).** Pausing is enough. This only stops the calls themselves.

```sql
select cron.unschedule('shopify-sync-worker');
select cron.unschedule('shopify-reconcile');
```

To put them back later: `select public.shopify_sync_schedule_jobs();`. Note: a queued change still tries to kick the worker once, which answers that sync is paused and does nothing.

**List recovery points** (the page's list function needs an admin login, so read the table):

```sql
select batch_id, min(created_at) as saved_at, min(note) as note, count(*) as items
from public.shopify_sync_snapshots
group by batch_id
order by saved_at desc;
```

An empty note is a setup point, `pre-enable` is the point before enabling, and `pre-restore of <id>` is the point before a restore.

**Restore** (pause first, wait 2 minutes). The first value is the recovery point id; `false` keeps unsent changes, `true` discards them (the same as the tick box):

```sql
select public.restore_shopify_sync_snapshot('<RECOVERY-POINT-ID>'::uuid, false);
```

It returns `restored`, `unvoided`, `voided` and `pre_restore_batch_id` (restore that id to undo the restore). It pauses sync and refuses (with a message) if a change younger than 2 minutes is being sent. It sends no e-mail.

### Getting back to exactly how it was

Be honest with yourself about what each undo does. There is no single button that puts everything back.

- **After `supabase db push`, before connecting a store (stage 1).** Nothing syncs: no store is connected and no item has sync on. But the migrations are not reversed by anything on the page, and they did change three things: the old `shopify_config` rows were attributed to Alywillow and **deactivated**, its two old columns `webhook_secret` and `consignor_name` were **dropped**, and `sync_log` became **read-only for admins**. The only way back to exactly the old database is the backup from release step 2. Restoring it is a developer job (release step 2 says what it involves, including re-applying the permissions).
- **After linking (stage 4).** Restore the **setup** recovery point from stage 3 (above). It clears the Shopify links. Counts are unchanged, because nothing was enabled.
- **After the pilot or later (stage 5 onwards).** Pause and restore the **setup** recovery point. Items go back to unsynced with no links, and every item that had sync on goes back to its **count at setup**: sales made while it was synced are not re-applied, so expect to recount those items. Shopify keeps its own counts.

**Rehearse the backup restore once on the test project during the dry run** (section 3): take a backup there, restore it into an empty database, re-apply the permissions, and check the app works against it. It has never been done for this project, and the first time should not be in an emergency.

### What removing the integration does not do

Nothing in this system deletes or edits a Shopify product, now or ever. That includes deleting an item in RavenPOS: **the Shopify product stays**, with its count. A synced item with changes that have not reached Shopify yet cannot be deleted at all; the page says "This item has changes that have not reached Shopify yet. Resolve them on the Shopify setup page before deleting." A deleted item is gone from RavenPOS for good: **restoring a recovery point cannot bring it back.** Pausing, discarding a change, deleting the secrets, unscheduling the jobs and uninstalling the app in Shopify change nothing in Alywillow's catalog and nothing in any RavenPOS item. Shopify keeps its counts. RavenPOS keeps its records (the queue and the recovery points are never deleted). A **restore** is different: it changes RavenPOS counts, links and sync flags of Alywillow's items (as described above), though it never changes anything in Shopify.

### Stopping syncing for good: decide, do not rush

There are two ways, and they have different costs. Decide with your developer.

1. **Leave sync paused.** Counts stay as they are today. But the items stay marked as synced: you still cannot type a total for them (only "Adjust by"), and every change keeps queuing for a Shopify that never receives it. Fine for a few days, not a way of life.
2. **Restore the setup recovery point.** Items go back to unsynced, with no Shopify links. But every item that had sync on goes back to its **pre-rollout count** (months old; many were placeholders at 100), and the sales since then are not re-applied. Stuck changes remain in the queue (section 6). Expect to recount.

After either, uninstall the app in Shopify and check there that the notification subscription went with it.

---

## 6. Handling the queue

"Queue" lists only changes that need you. The counters above it: "Waiting", "Sending", "Delivered", "Failed", "Need review", "Discarded".

| Badge | What it is | Buttons |
|-------|------------|---------|
| "Failed" | Shopify refused the change, or retries ran out (12 hours). Nothing reached Shopify. | "Retry" or "Discard this change" |
| "Failed, may have gone through" | It failed but Shopify may have received it | "Mark delivered", "Resend" or "Discard this change". "Retry" is switched off. |
| "Needs review" | The outcome is unknown after 12 hours, or Shopify reported a key problem | "Mark delivered", "Resend" or "Discard this change" |
| "Stuck" | Waiting for an item that will never be sent (below) | "Discard this change" |

### Failed: Retry or Discard

"Retry" puts it back in the line with a fresh 12-hour window. Use it after you fixed the cause (for instance Shopify was down). "Discard this change" gives up on it (below).

### "Failed, may have gone through" and "Needs review": check Shopify first

1. Note the **reference** shown on the row. It looks like `gid://ravenpos/ShopifyOutbox/<id>`.
2. Open the item's page in Shopify ("Open this product in Shopify") and look at its **inventory history** for an adjustment carrying that reference, and the right amount, at about that time.
3. If it is there: press "Mark delivered". RavenPOS stops waiting for it.
4. If it is not there: press "Resend". It makes a new change with a new id and sends it. The old one is discarded.
5. Never press "Resend" without checking: if the change did reach Shopify, resending applies it twice.

### Discard

"Discard this change" stops RavenPOS sending the change. It does **not** change the RavenPOS count right away. At the next check against Shopify, RavenPOS is set to Shopify's count, so the discarded change disappears from RavenPOS too. For example, a sale that Shopify never received shows as in stock again. If the change really happened (the item really left the shop), adjust the count afterwards with "Adjust by". While sync is paused the next check is the one you run when you resume. A "Stuck" change is discarded without touching the count.

### "Stuck" changes

A "Stuck" change is a queued change the server will never send. The row says why:

| Cause | Meaning |
|-------|---------|
| The item no longer exists | It was deleted |
| The item has sync turned off | Common after a restore |
| The item is now linked to a different Shopify item than this change was made for | |
| The item belongs to another vendor | |
| Shopify is not connected | |

"Changes stuck" in "Status" counts them. Discard them when you have decided they are not needed.

---

## 7. Troubleshooting

Alerts appear in "Alerts" (newest first). "Acknowledge" only marks one as seen; it does not fix anything or resume sync. "Acknowledge all" does the same for all. An e-mail goes to `SHOPIFY_SYNC_ALERT_EMAIL` with the subject `RavenPOS Shopify sync: <kind>`, at most one per kind per hour while the last one is unacknowledged. The exception is "Sync was paused": its e-mail is sent every time, except for a pause or restore run directly in the SQL editor, which sends no e-mail. (An e-mail that the mail service does not answer within 8 seconds is given up, so a slow mail service cannot stop the sync; the alert is still on the page.)

| Alert (page text) | Kind | What raises it | What to do |
|-------------------|------|----------------|------------|
| "Sync was paused" | `sync_paused` | Someone pressed Pause; a restore ran; the connection was saved while running; the circuit breaker tripped; or Shopify's permissions were wrong. The reason is shown. | Read the reason, fix the cause, then resume with a preview (stage 6). |
| "A change could not be delivered to Shopify" | `outbox_failed` | A run of the worker found a change Shopify refused five times, or a run hit errors; a change whose 12 hours ran out was moved to Failed (the alert says how many); or a scheduled check found Failed changes and no open alert about them. | Open "Queue". Retry or discard. If it repeats, read the reason shown. |
| "A change needs your review" | `outbox_needs_review` | Shopify reported a key problem, or Shopify received a change RavenPOS had since cancelled; a change whose outcome is still unknown after 12 hours was moved to Needs review (the alert says how many); or a scheduled check found such changes and no open alert about them. | Section 6: check the item's inventory history in Shopify, then "Mark delivered" or "Resend". |
| "The Shopify notification connection was set up again" | `webhook_recreated` | The check or an enable found the subscription missing and created it. **The first pilot enable always raises this once, with an e-mail: that is normal.** Shopify removes a subscription after repeated failures to deliver. | Check "Last change received from Shopify" moves again. Shopify changes made while it was missing are corrected by the 15-minute check. Work out why Shopify could not deliver (was `shopify-webhook` down?). |
| "Shopify access needs attention" | `scope_check_failed` | The app's permissions are not exactly the four allowed ones. Sync pauses with the reason "Unexpected Shopify permissions". | In Alywillow's Dev Dashboard set the scopes to exactly the four, release the version, and reinstall or approve it. Then resume. The alert's message lists the unexpected and the missing scopes. |
| "Linked products were not found in Shopify" | `variant_missing` | A check found linked items that Shopify has no count for: the variant was deleted, is no longer tracked, or is not stocked at the chosen location. The page shows how many. | Nothing is unlinked or deleted and these items are left uncorrected. Look at them in Shopify and fix there. |
| "Checking counts against Shopify failed" | `reconcile_failed` | A check could not do its job: Shopify returned no products although items are linked; every linked item looked missing ("Check the configured Shopify location", usually the wrong location or store); a correction failed; the notification check failed; or the check stopped with an error (Shopify unreachable, a retired API version, a crash; the alert gives a short reason) | Read the detail. For the wrong location, check the store and location in "Status". Then "Refresh" and try a preview. If the reason is an error, check the `shopify-reconcile` function logs and tell your developer. |
| "Changes are not reaching Shopify" | `sync_stalled` | Sync is running, items have sync on, and a change has been waiting to be sent for more than 30 minutes (found by the scheduled check, every 15 minutes); or the worker stopped with an error (the alert gives a short reason). The e-mail starts with a plain sentence saying the sync may have stopped. | Section 7, "Changes are not reaching Shopify". |

**Look at "Changes that need attention" in "Status" every day.** Failed and Needs-review changes raise an alert when they appear (at the latest at the next scheduled check), and a check that cannot read Shopify raises "Checking counts against Shopify failed". What no alert can report is the scheduled jobs not running at all, because then nothing runs to send it: for that there is the 45-minute warning below, also shown at the top of every admin page.

### The circuit breaker

If a **scheduled** check would correct more than 25 items, it corrects **none**, pauses sync with a reason that starts "Reconcile found" and gives the number of mismatched items (the page shows it as "A check against Shopify found" that number of mismatched items) and raises "Sync was paused". A lot of mismatches at once means something is wrong (a wrong location, a Shopify outage, a mass edit) and a person should look first. To go on: "Preview corrections" (stage 6) shows every item, then "Apply and resume". That run is not stopped by the limit.

### "Changes are not reaching Shopify"

The e-mail (and alert) `sync_stalled`. Sales and count changes made in RavenPOS are waiting and Shopify does not hear about them, so the online shop may sell stock the shop no longer has.

1. Open Shopify setup. Look at "Status": is sync "Running"? How many are "Waiting" in "Queue"?
2. If the alert gives an error reason, read it. Check the `shopify-sync-worker` function logs in Supabase (Edge Functions).
3. Check the jobs are running (the SQL in the next part).
4. Tell your developer. If the online shop is at risk of overselling, pause sync and take the affected items offline in Shopify by hand until it is fixed.

### "Checks against Shopify may have stopped"

Shown in "Status" while sync is running and no check against Shopify has completed for 45 minutes (or ever). The 15-minute job is not running or cannot read Shopify. When at least one item has sync on, every admin page also shows a line at the top: "Shopify sync may have stopped." with a link "Open Shopify setup." (the page reads the status once when it opens and then every 5 minutes). If the jobs are not running at all, no e-mail can be sent, so this line is all you get.

1. Press "Refresh".
2. In the SQL editor: `select jobname, schedule from cron.job;` shows both jobs, and `select status, return_message from cron.job_run_details order by start_time desc limit 6;` shows them running.
3. Check the `shopify-reconcile` function logs in Supabase.
4. Tell your developer. Meanwhile, "Pause sync", then "Resume sync" runs a check by hand.

### "Could not reach the sync service"

The page cannot reach `shopify-sync-admin`: it is not deployed (release step 5), the internet connection dropped, or the function crashed. Press "Refresh" and look at "Status" before trying again: if the connection dropped in the middle of an action, the action may have gone through. If the page stays unreachable, use the SQL in section 5.

### Other messages

- "Preview is out of date": things changed since your preview. Nothing was applied. Preview again.
- The page says "Status is not available." The login is not an admin, or the status function is not reachable.
- The "Resume sync" button at the top of "Status" is greyed out with "Turn sync on for at least one item first: Rollout, "Enable a pilot"." next to it: nothing has sync on yet; go to stage 5.
- A change shows in the sync's counts but not on screen: press "Refresh".
- Items that look wrong in "Recent activity" as "Item": rows written by the old, retired sync, for items that no longer exist. Ignore them.

---

## 8. Day-to-day rules for staff

1. **Do stock counts and receiving for Alywillow items in Shopify.** Shopify's count leaves out units already promised to online orders. A shelf count typed into RavenPOS would put those back on sale. In RavenPOS you cannot type a total for a synced item: the form shows "Adjust by" and you enter a plus or minus amount. Use it for a one-off fix such as one damaged item.
2. **A synced item can be sold when the count shows zero.** The register warns ("selling anyway") and completes the sale. The count goes below zero on both sides until someone corrects it in Shopify. Other vendors' items still cannot be sold at zero.
3. **Do not change the vendor (the Consignor field) of a synced item**, least of all one with changes still waiting. The database refuses it for a linked item; if it ever went through, the waiting changes could never be sent.
4. **Never change Alywillow counts with SQL** (for example in the Supabase SQL editor). Use "Adjust by" in the app, or change the count in Shopify.
5. **Pause sync before any bulk quantity edit of Alywillow items.** A bulk edit sends one change per item to Shopify within minutes. Pause first ("Pause sync"), make the edit, check the "Waiting" number in "Queue" is the number of items you meant to change, then resume with a preview. To take back a bulk edit that already reached Shopify, use "Reverse changes already sent to Shopify" for that time range.
6. **Other vendors' items are not affected at all.** They never queue, never sync and cannot be linked. This is enforced in the database (section 2).
7. If you see an alert, a failed change, a "Paused" badge or the line "Shopify sync may have stopped." at the top of the page, tell the owner. Do not press "Restore this recovery point".
8. **Deleting an item in RavenPOS does not remove it from Shopify**, and a deleted item cannot be brought back by a restore. A synced item with changes still waiting cannot be deleted until they are resolved in "Queue".
9. A desktop register that is offline can still make cash sales. They are sent to the database when the register is back online, and only then reach Shopify (section 9).

---

## 9. Known limits and things not yet proven

This section is here to protect you. Read it.

### Never run for real

- **The four Shopify functions (`shopify-sync-worker`, `shopify-webhook`, `shopify-reconcile`, `shopify-sync-admin`) were only type-checked.** Their logic (in `_shared/shopifySync`) is tested under Vitest with a pretend Shopify, and the database functions are tested with pgTAP on a local copy. The Deno entry points themselves were never run, and not on the hosted project.
- **The scheduled jobs were never run on the hosted project.** The scheduling function was tested only on a database without pg_cron.
- **The Vault route in release step 6 was never run on the hosted project.** The helper that reads Vault was tested with pgTAP on the local copy (which has Vault). On the hosted project, `vault.create_secret`, the check query and the `cron.job_run_details` and `net._http_response` queries have not been run.
- **E-mail delivery was never run.** Nor were the stall alert, the run-failure e-mails and the admin-page warning line, except in Vitest and pgTAP tests.
- **No end-to-end run against a real Shopify store has happened.** Not Alywillow's, not a development store. That is why section 3 comes first.

### Checked against the development store on 2026-12-11

The sync's own requests (the exact text in `client.ts`) were sent by hand, through the Shopify command line, to the development store **alywillow-cart** on API version 2026-10. RavenPOS itself was not involved, so this proves Shopify's side of each request and nothing about the functions, the queue or the page.

- The app's login works for a store in the Alywillow organisation, and the permission check returns exactly the four scopes.
- Locations, the product list (79 variants, one page, no cost error), one item's count, and the notification list all answer with the field names the code reads.
- The adjust: a change of +1 sent twice with the same key moved the count once (10 to 11, still 11 after the repeat). A change of -1 with a new key put it back to 10.
- **A real fault was found and fixed.** The request that sets up the notification declared its address as the wrong type, and Shopify refused it. With the fix Shopify accepts the request's shape. Setting up a notification with a real address has still not been seen, because the test used an address that does not exist.

Still unproven after this: everything listed under Never run for real above, the notification being created and delivered, more than one page of products, and how often Shopify allows a new login.

### Pilot checklist: Shopify's replies to confirm

The code was written against the documented 2026-10 Shopify GraphQL schema (`client.ts`). Each of these must be seen working in the dry run and again in the real pilot. They are ordered by risk, riskiest first:

1. [ ] **The token.** The client-credentials login works ("Look up locations" succeeds). Then watch the worker logs during a busy hour: every worker run asks Shopify for a new token, plus one per kick, and a sale of N different synced items kicks the worker N times. Confirm that a new token does not stop the previous one working mid-run, and that Shopify does not refuse token requests for coming too often.
2. [ ] **The product list (Variants).** Stage 2 lists every variant with the right `barcode`, `tracked` and count at the chosen location, the count of variants matches what Shopify's admin shows (so every page of results was read), and Shopify does not answer with a cost or throttling error for the whole catalogue.
3. [ ] **The adjust with its idempotency key.** A sale lowers Shopify by exactly the amount sold. **On the development store only** (never the real one), have your developer send the same change twice with the same key, for example by putting a delivered change back to waiting in the test database, and confirm Shopify moved once.
4. [ ] **The webhook.** A count changed in Shopify reaches RavenPOS within seconds ("Last change received from Shopify" updates), which proves the signature check with the client secret and the message's field names. Note how long delivery takes. Then, on the development store, remove the subscription in Shopify and confirm the next check puts it back ("The Shopify notification connection was set up again").
5. [ ] **The scheduled jobs.** Release step 6, part 6: both jobs fire, and the function answers are 200 (`net._http_response`), on the hosted project, with the values from Vault.
6. [ ] **Time limits.** In the function logs, note how long a full scheduled check takes and how long one "Enable the rest" round takes, against the real catalogue size. Both must finish well inside their limits (about 100 seconds for an enable call, 140 seconds for the scheduled check's call).
7. [ ] **An alert e-mail arrives.** Trigger one on purpose: press "Pause sync" (any reason), and the "Sync was paused" e-mail must reach `SHOPIFY_SYNC_ALERT_EMAIL` within a minute or two. Check the spam folder. Then resume with a preview.
8. [ ] **The registers.** On an employee register (pilot check 5): sell a synced item at 0 and at -1, refund with restock, park and recall a saved cart holding a synced item, and on a desktop register make a cash sale while offline and confirm it reaches Shopify after reconnecting.
9. [ ] **Refusals reach the person.** Typing a total for a synced item is refused with a message (use "Adjust by"), and deleting a synced item with a waiting change shows "This item has changes that have not reached Shopify yet. Resolve them on the Shopify setup page before deleting."
10. [ ] **The backup restore** rehearsed on the test project (section 5, Getting back to exactly how it was).
11. [ ] **The check against Shopify.** Change a count in Shopify while sync is paused, resume with a preview, and see the correction listed and applied; then let a scheduled check run and see "Last check against Shopify" update. (The automated whole-feature test never drives this path.)
12. [ ] Locations list, reading one item's count (the read-back after a send), and the permission check on every run.

If any of these fails the page shows an error and the sync stops; nothing is applied by guess.

### Items Shopify does not track: when the "stays on the public pages" rule is refreshed

RavenPOS remembers Shopify's "Track quantity" switch per linked item. It is read when an item is enabled and again by every 15-minute check that completes. So:

- Turning tracking on or off in Shopify takes up to 15 minutes to show on the public pages, and is not picked up while sync is paused.
- If an untracked product is **deleted, archived or set to draft in Shopify**, RavenPOS still shows its item on the public pages at zero or below (a deleted one also raises "Linked products were not found in Shopify"). To take it off the public pages, set the item's Status to Inactive in RavenPOS.

### The Shopify API version

The code is pinned to Shopify's API version `2026-10` (`SHOPIFY_API_VERSION` in `supabase/functions/_shared/shopifySync/types.ts`). Shopify retires each version some time after the next ones are released. **Put a reminder in your calendar for 1 July 2027:** check Shopify's release schedule for when `2026-10` is retired, and have your developer move to a newer version (and run the dry run again on a development store) well before that date.

If it is missed, Shopify stops answering the sync's requests. What you would see: e-mails "Changes are not reaching Shopify" (`sync_stalled`) and "Checking counts against Shopify failed" (`reconcile_failed`), and the line "Shopify sync may have stopped." at the top of every admin page.

### Behaviours to know

- **Timestamp ties.** A Shopify message that was created before one of RavenPOS's own sends but arrives after it carries an older time than the count read back after the send, so it is ignored. If Shopify's times tie at one-second resolution, a count can be off by the sent amount until the next message or the 15-minute check. The check is the backstop.
- **A timeout after the server applied a change.** Every "Adjust by" change carries its own request id, and a retry of the same change reuses it, so the server applies it once however often it is sent. If the connection drops before the answer arrives, the register says the count may already have changed and that trying again is safe. A refund restock that loses its answer is retried once by itself.
- **A Shopify call that times out may or may not have applied.** Retries use an idempotency key, which Shopify remembers for 24 hours; automatic retries stop after 12 hours. After that the change becomes "Needs review" and a person decides (section 6).
- **Offline desktop registers.** An offline cash sale of a synced item is recorded when the register reconnects. Until then Shopify still shows the old count, so an online order can take the last unit. It then goes negative, as above.
- **Old registers.** A register that has not updated writes counts directly and is refused for synced items (release step 7). Never enable items before every register is updated.
- **Recent activity** shows rows from the retired old sync as "Item".
- **Reverse and Restore** only act on what is in the preview or the recovery point.
- **Only one store and one location.** Other vendors and other stores are out of scope on purpose.
- **Not built:** creating RavenPOS items for Shopify products that have no match (design stage 7). The page never creates, hides or deletes items.
- **Release:** 3.14.0; its "What's new" note is in `src/lib/whatsNew.ts`.

---

## 10. Where things live in the code

| What | Where |
|------|-------|
| Design | `docs/superpowers/specs/2026-12-10-alywillow-shopify-sync-design.md` (where it differs, this document describes the code) |
| Shopify client, allow-list, scope check | `supabase/functions/_shared/shopifySync/client.ts`, `types.ts` |
| Worker | `supabase/functions/shopify-sync-worker/index.ts`, `_shared/shopifySync/worker.ts` |
| Webhook | `supabase/functions/shopify-webhook/index.ts`, `_shared/shopifySync/webhook.ts` |
| Check against Shopify (reconcile, circuit breaker `BREAKER_LIMIT`) | `supabase/functions/shopify-reconcile/index.ts`, `_shared/shopifySync/reconcile.ts` |
| Admin actions for the page | `supabase/functions/shopify-sync-admin/index.ts`, `_shared/shopifySync/admin.ts` |
| Request authorisation, alert e-mail | `supabase/functions/_shared/shopifyRequestAuth.ts`, `shopifyAlertEmail.ts`, `shopifyReconcileDeps.ts`, `_shared/shopifySync/alertEmail.ts` |
| Stall and failure alerts (`shopify_sync_health()`, run before every scheduled check) | `_shared/shopifySync/watchdog.ts`, `20261210131000_shopify_sync_watchdog.sql` |
| Admin-page warning line | `src/components/layout/ShopifySyncBanner.tsx` |
| Retired stubs | `supabase/functions/push-to-shopify`, `import-shopify-products`, `force-sync-from-shopify`, `get-shopify-locations` |
| Function settings | `supabase/config.toml` |
| Migrations | `supabase/migrations/20261210*.sql` |
| SQL tests | `supabase/tests/shopify_sync_*.sql` |
| Unit tests | `tests/shopify/` (and `tests/shopify/docsNames.test.ts` checks this document's names against the code) |
| The page | `src/pages/ShopifySetup.tsx`, `src/components/integrations/shopify/`, `src/lib/shopifySyncView.ts`, `src/lib/shopifySyncAdmin.ts` |
| Register quantity rules | `src/lib/syncedQuantity.ts` |
| Backup script | `scripts/backup-supabase-local.sh` (`npm run backup:db`) |
