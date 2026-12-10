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

export type ReconcileResult = {
    corrections: ReconcileRow[];
    applied: number;
    /** apply_shopify_inventory_level answered deferred, stale, unknown_item or not_enabled. */
    skipped: number;
    /** Applies that threw, plus a failed webhook check. */
    errors: number;
    breakerTripped: boolean;
    webhookRecreated: boolean;
    /** Why the run stopped before reading Shopify, when it did. */
    stopped: 'paused' | 'no_config' | 'scope' | null;
};

const WEBHOOK_TOPIC = 'INVENTORY_LEVELS_UPDATE';
const MAX_SKUS_IN_ALERT = 50;
const MAX_ERROR_CHARS = 500;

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
 * topic and exact URL, ignoring a trailing slash). Creates at most one. Does nothing when no item is
 * sync-enabled. Never throws: a failure is logged, alerted and reported through `hooks.onError`.
 */
export async function ensureInventoryWebhook(
    deps: ReconcileDeps,
    hooks?: { onError?: (e: unknown) => void; alert?: Alerter },
): Promise<{ recreated: boolean }> {
    const alert = hooks?.alert ?? makeAlerter(deps);
    let recreated = false;
    let stage = 'checking webhook subscriptions';
    try {
        const config = await deps.db.getConfig();
        if (!config) return { recreated };
        const enabled = await deps.db.selectOne<{ id: string }>(
            'items',
            { consignor_id: config.consignorId, sync_enabled: true },
            'id',
        );
        if (!enabled) return { recreated };

        const wanted = trimSlash(deps.webhookCallbackUrl);
        const subs = await deps.shopify.listWebhookSubscriptions();
        if (subs.some((s) => s.topic === WEBHOOK_TOPIC && trimSlash(s.callbackUrl) === wanted)) return { recreated };

        stage = 'creating the webhook subscription';
        const id = await deps.shopify.createInventoryWebhook(deps.webhookCallbackUrl);
        recreated = true;
        stage = 'saving the webhook subscription id';
        await deps.db.update('shopify_config', { is_active: true }, { webhook_subscription_id: id });
        await alert('webhook_recreated', { webhookId: id, callbackUrl: deps.webhookCallbackUrl });
    } catch (e) {
        logError(`webhook check failed while ${stage}`, e);
        hooks?.onError?.(e);
        await alert('outbox_failed', {
            source: 'webhook_check',
            stage,
            error: errorMessage(e).slice(0, MAX_ERROR_CHARS),
            recreated,
        });
    }
    return { recreated };
}

export async function runReconcile(deps: ReconcileDeps, mode: ReconcileMode): Promise<ReconcileResult> {
    const result: ReconcileResult = {
        corrections: [],
        applied: 0,
        skipped: 0,
        errors: 0,
        breakerTripped: false,
        webhookRecreated: false,
        stopped: null,
    };

    const config = await deps.db.getConfig();
    if (!config) return { ...result, stopped: 'no_config' };
    // (1) Scheduled runs do nothing while paused; admin previews and confirmations still run.
    if (mode === 'scheduled' && config.syncPaused) return { ...result, stopped: 'paused' };

    const alert = makeAlerter(deps);

    // (2) Same scope check as the worker.
    if (mode !== 'preview' && !(await checkScopesOrPause(deps, alert))) return { ...result, stopped: 'scope' };

    // (3) Bookkeeping, so a dead worker's in-flight row does not defer every apply.
    if (mode !== 'preview') await deps.db.rpc('shopify_outbox_housekeeping');

    // (4) Read Shopify. Any failure here propagates: nothing is applied, nothing alerted, pause untouched.
    const variants = await deps.shopify.listVariants(config.locationId);
    const levels: { inventory_item_id: string; available: number }[] = [];
    const updatedAtByInventoryItem = new Map<string, string | null>();
    for (const v of variants) {
        updatedAtByInventoryItem.set(v.inventoryItemId, v.levelUpdatedAt);
        if (v.tracked && v.available != null) levels.push({ inventory_item_id: v.inventoryItemId, available: v.available });
    }

    // (5) Candidates.
    const candidates = (await deps.db.rpc<CandidateRow[] | null>('shopify_reconcile_candidates', { p_levels: levels })) ?? [];

    // No variants at all while items are linked is a broken read, not "everything vanished".
    if (variants.length === 0 && candidates.length > 0) {
        await alert('outbox_failed', {
            source: 'reconcile',
            error: 'Shopify returned no variants although items are linked; nothing was changed',
            linkedItemsChecked: candidates.length,
        });
        throw new Error('Shopify returned no variants while linked items exist');
    }

    const rows: ReconcileRow[] = candidates.map((c) => ({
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

    // Missing variants are reported, never unlinked.
    const missing = rows.filter((r) => r.missingInShopify);
    if (missing.length > 0) {
        await alert('variant_missing', {
            total: missing.length,
            skus: missing.slice(0, MAX_SKUS_IN_ALERT).map((r) => r.sku),
        });
    }

    if (mode === 'preview') return result;

    // (6) Decide.
    const correctable = rows.filter((r) => !r.missingInShopify && r.shopifyAvailable != null);
    const toApply = mode === 'confirmed' ? correctable : correctable.filter((r) => !r.busy);

    if (mode === 'scheduled' && toApply.length > BREAKER_LIMIT) {
        // set_shopify_sync_paused raises the sync_paused alert itself.
        await deps.db.rpc('set_shopify_sync_paused', {
            p_paused: true,
            p_reason: `Reconcile found ${toApply.length} mismatched items`,
        });
        result.breakerTripped = true;
    } else {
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
            await alert('outbox_failed', { source: 'reconcile', errors: applyErrors, firstError });
        }
        // Confirmation lifts the pause only when every correction went through.
        if (mode === 'confirmed' && applyErrors === 0) {
            await deps.db.rpc('set_shopify_sync_paused', { p_paused: false, p_reason: null });
        }
    }

    // Webhook health never blocks corrections (they are already done).
    const hook = await ensureInventoryWebhook(deps, { onError: () => { result.errors++; }, alert });
    result.webhookRecreated = hook.recreated;

    return result;
}
