import { emailAlert } from './alerts.ts';
import { alertExpiredChanges, runWatchdog } from './watchdog.ts';
import type { ShopifyVariantRow } from './types.ts';
import { checkScopesOrPause, errorMessage, logError, makeAlerter, type Alerter, type WorkerDeps } from './worker.ts';

export const BREAKER_LIMIT = 25;

export type ReconcileMode = 'scheduled' | 'preview' | 'confirmed';

export type ReconcileRow = {
    itemId: string;
    inventoryItemId: string;
    sku: string;
    name: string;
    ravenposQuantity: number;
    shopifyAvailable: number | null;
    undelivered: number;
    expected: number | null;
    busy: boolean;
    missingInShopify: boolean;
    /** Shopify's own timestamp for the level; passed through to the apply call. */
    levelUpdatedAt: string | null;
};

export type ReconcileDeps = WorkerDeps & { webhookCallbackUrl: string };

/** One change the pack sync made (or, in a preview, would make) to an item's pack setting. */
export type PackChange = {
    itemId: string;
    sku: string;
    name: string;
    change: string;
    oldQuantity: number | null;
    newQuantity: number | null;
    packSize: number | null;
    singleItemId: string | null;
    voidedRows: number;
    reason: string | null;
};

type PackChangeRow = {
    item_id: string;
    sku: string;
    name: string;
    change: string;
    old_quantity: number | null;
    new_quantity: number | null;
    pack_size: number | null;
    single_item_id: string | null;
    voided_rows: number;
    reason: string | null;
};

export type BundleInput = {
    inventory_item_id: string;
    component_inventory_item_id: string | null;
    pack_size: number | null;
    multi_component: boolean;
};

/** Every Shopify bundle parent, malformed ones included (the database answers those as unsupported). */
export function bundlesFromVariants(variants: ShopifyVariantRow[]): BundleInput[] {
    return variants
        .filter((v) => v.isBundle === true)
        .map((v) => ({
            inventory_item_id: v.inventoryItemId,
            component_inventory_item_id: v.pack?.componentInventoryItemId ?? null,
            pack_size: v.pack?.quantity ?? null,
            multi_component: v.multiComponent,
        }));
}

export type ReconcileResult = {
    corrections: ReconcileRow[];
    /** What the pack sync did (preview: would do). Empty when the pack sync did not run. */
    packChanges: PackChange[];
    applied: number;
    /** apply_shopify_inventory_level answered deferred, stale, unknown_item or not_enabled, or the level had no timestamp. */
    skipped: number;
    /** Applies that threw, plus a failed webhook check. */
    errors: number;
    breakerTripped: boolean;
    webhookRecreated: boolean;
    /** Why the run stopped before changing anything, when it did. */
    stopped: 'paused' | 'no_config' | 'scope' | 'all_missing' | null;
    /** Preview only: the fingerprint of these corrections. A confirmed run must send it back (see hashCorrections). */
    previewHash: string | null;
};

/** The confirmed run found different corrections than the preview the admin saw: nothing was applied. */
export class PreviewOutOfDateError extends Error {
    constructor() {
        super('Preview is out of date');
        this.name = 'PreviewOutOfDateError';
    }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The fingerprint an admin body carries for a confirmed run; undefined when absent or malformed. */
export function previewHashFromBody(bodyText: string): string | undefined {
    try {
        const hash = (JSON.parse(bodyText) as { previewHash?: unknown } | null)?.previewHash;
        return typeof hash === 'string' && SHA256_HEX.test(hash) ? hash : undefined;
    } catch {
        return undefined;
    }
}

export type FingerprintRow = Pick<ReconcileRow, 'itemId' | 'ravenposQuantity' | 'shopifyAvailable' | 'expected' | 'missingInShopify' | 'levelUpdatedAt'>;

/**
 * SHA-256 hex over the corrections a confirmed run would apply (item, RavenPOS count now, Shopify count and the count
 * RavenPOS should end at) and the ids of the rows it cannot correct, each list sorted, so the order of the rows does not
 * matter. An empty set has a defined hash. Busy rows are included (a confirmed run applies them) and the busy flag itself is not.
 */
export async function hashCorrections(
    rows: FingerprintRow[],
    packChanges: Pick<PackChange, 'itemId' | 'change' | 'packSize'>[] = [],
): Promise<string> {
    const apply: string[] = [];
    const skipped: string[] = [];
    for (const r of rows) {
        if (!r.missingInShopify && r.shopifyAvailable != null && r.levelUpdatedAt != null) {
            apply.push(`apply ${r.itemId} ${r.ravenposQuantity} ${r.shopifyAvailable} ${r.expected ?? 'none'}`);
        } else {
            skipped.push(`skip ${r.itemId}`);
        }
    }
    const packs = packChanges.map((p) => `pack ${p.itemId} ${p.change} ${p.packSize ?? 'none'}`);
    const text = ['reconcile-corrections-v2', ...apply.sort(), ...skipped.sort(), ...packs.sort()].join('\n');
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const WEBHOOK_TOPIC = 'INVENTORY_LEVELS_UPDATE';
const MAX_SKUS_IN_ALERT = 50;
const MAX_ERROR_CHARS = 500;
const MODES: readonly string[] = ['scheduled', 'preview', 'confirmed'];

// Conditions that persist across runs write at most one row and one email per hour.
const REPEATING = { dedupeInsert: true } as const;

/**
 * The mode for a request. The cron secret may only ever run `scheduled`, whatever the body says;
 * an admin names the mode in a JSON body `{"mode": "scheduled" | "preview" | "confirmed"}`.
 */
export function resolveReconcileMode(
    authKind: 'cron' | 'admin',
    bodyText: string,
): { mode: ReconcileMode } | { error: string } {
    if (authKind === 'cron') return { mode: 'scheduled' };
    let body: unknown;
    try {
        body = JSON.parse(bodyText);
    } catch {
        return { error: 'Invalid JSON body' };
    }
    const mode = body && typeof body === 'object' ? (body as { mode?: unknown }).mode : undefined;
    if (typeof mode !== 'string' || !MODES.includes(mode)) {
        return { error: 'mode must be one of scheduled, preview, confirmed' };
    }
    return { mode: mode as ReconcileMode };
}

type CandidateRow = {
    item_id: string;
    sku: string;
    name: string;
    shopify_inventory_item_id: string;
    ravenpos_quantity: number;
    shopify_available: number | null;
    undelivered: number;
    expected: number | null;
    busy: boolean;
    missing_in_shopify: boolean;
};

const trimSlash = (u: string) => u.trim().replace(/\/+$/, '');

/**
 * Makes sure Shopify has an INVENTORY_LEVELS_UPDATE subscription for our callback URL (matched by
 * topic and exact URL, ignoring a trailing slash) and that its id is the one stored on the config.
 * Creates at most one subscription. Does nothing when no item is sync-enabled (unless `hooks.force`). Never throws: a failure
 * is logged, alerted and reported through `hooks.onError`.
 */
export async function ensureInventoryWebhook(
    deps: ReconcileDeps,
    hooks?: { onError?: (e: unknown) => void; alert?: Alerter; force?: boolean },
): Promise<{ recreated: boolean }> {
    const alert = hooks?.alert ?? makeAlerter(deps);
    let recreated = false;

    async function fail(stage: string, e: unknown): Promise<void> {
        logError(`webhook check failed while ${stage}`, e);
        hooks?.onError?.(e);
        await alert(
            'reconcile_failed',
            { source: 'webhook_check', stage, error: errorMessage(e).slice(0, MAX_ERROR_CHARS), recreated },
            REPEATING,
        );
    }

    let stage = 'checking webhook subscriptions';
    try {
        const config = await deps.db.getConfig();
        if (!config) return { recreated };
        // `force` (the admin enabling the first items) makes sure the subscription exists before any item is enabled.
        if (!hooks?.force) {
            const enabled = await deps.db.selectOne<{ id: string }>(
                'items',
                { consignor_id: config.consignorId, sync_enabled: true },
                'id',
            );
            if (!enabled) return { recreated };
        }

        const wanted = trimSlash(deps.webhookCallbackUrl);
        const subs = await deps.shopify.listWebhookSubscriptions();
        const matching = subs.filter((s) => s.topic === WEBHOOK_TOPIC && trimSlash(s.callbackUrl) === wanted);

        if (matching.length > 0) {
            // Repair a stored id that does not point at a live matching subscription.
            if (!matching.some((s) => s.id === config.webhookSubscriptionId)) {
                stage = 'saving the webhook subscription id';
                await deps.db.update('shopify_config', { is_active: true }, { webhook_subscription_id: matching[0].id });
            }
            return { recreated };
        }

        stage = 'creating the webhook subscription';
        const id = await deps.shopify.createInventoryWebhook(deps.webhookCallbackUrl);
        recreated = true;
        try {
            await deps.db.update('shopify_config', { is_active: true }, { webhook_subscription_id: id });
        } catch (e) {
            // The subscription exists; the next run finds it and repairs the stored id.
            await fail('saving the webhook subscription id', e);
        }
        // A discrete event: always recorded; only the email is limited by the hourly dedupe.
        await alert('webhook_recreated', { webhookId: id, callbackUrl: deps.webhookCallbackUrl });
    } catch (e) {
        await fail(stage, e);
    }
    return { recreated };
}

export async function runReconcile(deps: ReconcileDeps, mode: ReconcileMode, opts: { previewHash?: string } = {}): Promise<ReconcileResult> {
    const result: ReconcileResult = {
        corrections: [],
        packChanges: [],
        applied: 0,
        skipped: 0,
        errors: 0,
        breakerTripped: false,
        webhookRecreated: false,
        stopped: null,
        previewHash: null,
    };

    const config = await deps.db.getConfig();
    if (!config) return { ...result, stopped: 'no_config' };

    const alert = makeAlerter(deps);

    // (0) The watchdog, first and before any Shopify call (so it works even when Shopify cannot be read):
    // changes waiting too long raise sync_stalled; changes that gave up without an open alert are announced.
    if (mode === 'scheduled') await runWatchdog(deps, alert);

    // (1) Scheduled runs do nothing while paused; admin previews and confirmations still run.
    if (mode === 'scheduled' && config.syncPaused) return { ...result, stopped: 'paused' };

    const preview = mode === 'preview';

    // (2) Same scope check as the worker.
    if (!preview && !(await checkScopesOrPause(deps, alert))) return { ...result, stopped: 'scope' };

    // (3) Bookkeeping, so a dead worker's in-flight row does not defer every apply. It runs in a preview too, so a
    // preview and the confirmation right after it read the same state (it only does what every worker claim does
    // anyway: requeue rows abandoned mid-send, and expire rows past the 12 hour retry window).
    // Rows it moves past the 12 hour retry window are announced (they used to expire quietly).
    await alertExpiredChanges(await deps.db.rpc('shopify_outbox_housekeeping'), alert);

    // (4) Read Shopify. Any failure here propagates: nothing is applied and the pause is untouched; the entry point
    // raises reconcile_failed for it, and the watchdog above has already raised sync_stalled if changes are stuck.
    const variants = await deps.shopify.listVariants(config.locationId);
    const levels: { inventory_item_id: string; available: number }[] = [];
    const updatedAtByInventoryItem = new Map<string, string | null>();
    for (const v of variants) {
        updatedAtByInventoryItem.set(v.inventoryItemId, v.levelUpdatedAt);
        // Tracked in Shopify or not: Shopify stores a count either way, and it is the source of truth for both.
        if (v.available != null) levels.push({ inventory_item_id: v.inventoryItemId, available: v.available });
    }

    // (4b) Packs, before candidates, so a bundle parent is never treated as an ordinary item. With no variants the
    // read is suspect and there are no bundles to report: skip (the guard below stops the run if items are linked).
    const bundles = bundlesFromVariants(variants);
    const bundleParents = new Set(bundles.map((b) => b.inventory_item_id));
    const syncPacks = async (dryRun: boolean): Promise<PackChange[]> => {
        const out = (await deps.db.rpc<PackChangeRow[] | null>('shopify_sync_packs', { p_bundles: bundles, p_dry_run: dryRun })) ?? [];
        return out.map((c) => ({
            itemId: c.item_id,
            sku: c.sku,
            name: c.name,
            change: c.change,
            oldQuantity: c.old_quantity,
            newQuantity: c.new_quantity,
            packSize: c.pack_size,
            singleItemId: c.single_item_id,
            voidedRows: c.voided_rows,
            reason: c.reason,
        }));
    };
    const alertUnsupported = async (changes: PackChange[]): Promise<void> => {
        const bad = changes.filter((c) => c.change === 'unsupported');
        if (bad.length === 0) return;
        await alert(
            'pack_unsupported',
            { total: bad.length, items: bad.slice(0, MAX_SKUS_IN_ALERT).map((c) => ({ sku: c.sku, reason: c.reason })) },
            REPEATING,
        );
    };
    let packChanges: PackChange[] = [];
    if (variants.length > 0) {
        if (mode === 'scheduled') {
            try {
                packChanges = await syncPacks(false);
                await alertUnsupported(packChanges);
            } catch (e) {
                result.errors++;
                logError('could not sync packs', e);
                await alert('reconcile_failed', { source: 'packs', error: errorMessage(e).slice(0, MAX_ERROR_CHARS) }, REPEATING);
            }
        } else {
            packChanges = await syncPacks(true);
        }
    }

    // (5) Candidates.
    const candidates = (await deps.db.rpc<CandidateRow[] | null>('shopify_reconcile_candidates', { p_levels: levels })) ?? [];

    // No variants at all while items are linked is a broken read, not "everything vanished".
    if (variants.length === 0 && candidates.length > 0) {
        if (!preview) {
            await alert(
                'reconcile_failed',
                {
                    source: 'reconcile',
                    reason: 'no_variants',
                    error: 'Shopify returned no variants although items are linked; nothing was changed',
                    linkedItemsChecked: candidates.length,
                },
                REPEATING,
            );
        }
        throw new Error('Shopify returned no variants while linked items exist');
    }

    const rows: ReconcileRow[] = candidates.filter((c) => !bundleParents.has(c.shopify_inventory_item_id)).map((c) => ({
        itemId: c.item_id,
        inventoryItemId: c.shopify_inventory_item_id,
        sku: c.sku,
        name: c.name,
        ravenposQuantity: c.ravenpos_quantity,
        shopifyAvailable: c.shopify_available,
        undelivered: c.undelivered,
        expected: c.expected,
        busy: c.busy,
        missingInShopify: c.missing_in_shopify,
        levelUpdatedAt: updatedAtByInventoryItem.get(c.shopify_inventory_item_id) ?? null,
    }));
    result.corrections = rows;
    result.packChanges = packChanges;

    // A confirmed run applies exactly what the admin previewed: the corrections are worked out again here, before
    // anything is applied or alerted, and a difference of any kind stops the run with sync still paused.
    if (mode === 'confirmed' && (typeof opts.previewHash !== 'string' || (await hashCorrections(rows, packChanges)) !== opts.previewHash)) {
        throw new PreviewOutOfDateError();
    }

    // The hash matched: now the pack changes the admin previewed are really made.
    if (mode === 'confirmed' && variants.length > 0) {
        packChanges = await syncPacks(false);
        result.packChanges = packChanges;
        await alertUnsupported(packChanges);
    }

    // Preview is read-only: the missing rows are already in the returned list.
    if (preview) {
        result.previewHash = await hashCorrections(rows, packChanges);
        return result;
    }

    const missing = rows.filter((r) => r.missingInShopify);

    // Every linked item missing although Shopify returned variants: most likely the wrong
    // location or store, not a mass deletion. Report it as a failed read and change nothing.
    if (missing.length >= 2) {
        const linked = await deps.db.rpc<number | null>('shopify_linked_item_count');
        if (typeof linked === 'number' && linked >= 2 && missing.length === linked) {
            await alert(
                'reconcile_failed',
                {
                    source: 'reconcile',
                    reason: 'all_linked_items_missing',
                    linked,
                    hint: 'Check the configured Shopify location',
                },
                REPEATING,
            );
            return { ...result, stopped: 'all_missing' };
        }
    }

    // (5b) Remember whether Shopify tracks each item (the public pages keep untracked items visible at zero or below).
    // Only here: the read has been judged sound (not a preview, not an out-of-date confirmation, not the wrong
    // location). Before any correction, so an item is never left hidden by a count that arrives first.
    // A failure is alerted and never blocks corrections.
    if (variants.length > 0) {
        try {
            await deps.db.rpc('shopify_set_tracked_flags', {
                p_flags: variants.map((v) => ({ inventory_item_id: v.inventoryItemId, tracked: v.tracked })),
            });
        } catch (e) {
            result.errors++;
            logError('could not record which items Shopify tracks', e);
            await alert('reconcile_failed', { source: 'tracked_flags', error: errorMessage(e).slice(0, MAX_ERROR_CHARS) }, REPEATING);
        }
    }

    // Missing variants are reported, never unlinked.
    if (missing.length > 0) {
        await alert(
            'variant_missing',
            { total: missing.length, skus: missing.slice(0, MAX_SKUS_IN_ALERT).map((r) => r.sku) },
            REPEATING,
        );
    }

    // (6) Decide.
    const correctable = rows.filter((r) => !r.missingInShopify && r.shopifyAvailable != null);
    const candidatesToApply = mode === 'confirmed' ? correctable : correctable.filter((r) => !r.busy);
    // A level without Shopify's timestamp cannot be ordered against newer data: never applied.
    const toApply = candidatesToApply.filter((r) => r.levelUpdatedAt != null);

    if (mode === 'scheduled' && toApply.length > BREAKER_LIMIT) {
        const reason = `Reconcile found ${toApply.length} mismatched items`;
        // set_shopify_sync_paused writes the sync_paused alert row itself; only the email is ours.
        await deps.db.rpc('set_shopify_sync_paused', { p_paused: true, p_reason: reason });
        await emailAlert(deps.alerts, 'sync_paused', { reason, mismatched: toApply.length });
        result.breakerTripped = true;
    } else {
        result.skipped += candidatesToApply.length - toApply.length;
        let applyErrors = 0;
        let firstError: string | null = null;
        for (const r of toApply) {
            try {
                const res = await deps.db.rpc<{ outcome?: string } | null>('apply_shopify_inventory_level', {
                    p_inventory_item_id: r.inventoryItemId,
                    p_available: r.shopifyAvailable,
                    p_shopify_updated_at: r.levelUpdatedAt,
                    p_source: 'reconcile',
                });
                if (res?.outcome === 'applied') result.applied++;
                else result.skipped++;
            } catch (e) {
                applyErrors++;
                firstError ??= errorMessage(e);
                logError(`could not apply level for item ${r.itemId}`, e);
            }
        }
        result.errors += applyErrors;
        if (applyErrors > 0) {
            await alert('reconcile_failed', { source: 'reconcile', errors: applyErrors, firstError }, REPEATING);
        }
        // Confirmation lifts the pause only when every correction went through.
        if (mode === 'confirmed' && applyErrors === 0) {
            await deps.db.rpc('set_shopify_sync_paused', { p_paused: false, p_reason: null });
        }
    }

    // Webhook health never blocks corrections (they are already done).
    const hook = await ensureInventoryWebhook(deps, { onError: () => { result.errors++; }, alert });
    result.webhookRecreated = hook.recreated;

    // A completed check (not a preview, not a run that stopped or could not read Shopify): when the checks last ran.
    try {
        await deps.db.rpc('shopify_mark_reconcile_run');
    } catch (e) {
        logError('could not record the completed check', e);
    }

    return result;
}
