import { raiseAlert, type AlertDeps } from './alerts.ts';
import type { ShopifyClient } from './client.ts';
import {
    ShopifyDefinitiveError,
    ShopifyRetryableError,
    ShopifyScopeError,
    type OutboxRow,
    type SyncDb,
} from './types.ts';

export type WorkerDeps = { db: SyncDb; shopify: ShopifyClient; alerts: AlertDeps; now: () => number };

export type WorkerResult = {
    sent: number;
    retried: number;
    failed: number;
    needsReview: number;
    skipped: 'paused' | 'no_config' | 'scope' | null;
};

const BATCH_SIZE = 20;
const BUDGET_MS = 45_000;
const STALE_CLAIM_MS = 90_000;
const MAX_ERROR_CHARS = 500;

type FailKind = 'retryable' | 'definitive' | 'unknown';

function classify(e: unknown): FailKind {
    if (e instanceof ShopifyRetryableError) return 'retryable';
    if (e instanceof ShopifyDefinitiveError) return 'definitive';
    // Unknown-outcome, idempotency and anything unrecognised go to manual review.
    return 'unknown';
}

function describeError(e: unknown): string {
    const message = e instanceof Error ? e.message : 'Unrecognised error';
    const code = e && typeof e === 'object' && 'code' in e ? (e as { code?: unknown }).code : undefined;
    const text = typeof code === 'string' && code ? `[${code}] ${message}` : message;
    return text.slice(0, MAX_ERROR_CHARS);
}

function logError(what: string, e: unknown): void {
    console.error(`shopify worker: ${what}:`, e instanceof Error ? e.message : 'unknown error');
}

async function safeAlert(deps: WorkerDeps, kind: string, detail: Record<string, unknown>): Promise<void> {
    try {
        await raiseAlert(deps.alerts, kind, detail);
    } catch (e) {
        logError(`could not raise ${kind} alert`, e);
    }
}

export async function runWorker(deps: WorkerDeps): Promise<WorkerResult> {
    const result: WorkerResult = { sent: 0, retried: 0, failed: 0, needsReview: 0, skipped: null };

    const config = await deps.db.getConfig();
    if (!config) return { ...result, skipped: 'no_config' };
    if (config.syncPaused) return { ...result, skipped: 'paused' };

    try {
        await deps.shopify.assertScopes();
    } catch (e) {
        if (!(e instanceof ShopifyScopeError)) throw e;
        await safeAlert(deps, 'scope_check_failed', { message: describeError(e) });
        try {
            await deps.db.rpc('set_shopify_sync_paused', { p_paused: true, p_reason: 'Unexpected Shopify permissions' });
        } catch (pauseErr) {
            logError('could not pause sync', pauseErr);
        }
        return { ...result, skipped: 'scope' };
    }

    const started = deps.now();
    let firstClaim = true;

    while (deps.now() - started < BUDGET_MS) {
        let rows: OutboxRow[];
        try {
            rows = (await deps.db.rpc<OutboxRow[] | null>('claim_shopify_outbox', { p_limit: BATCH_SIZE })) ?? [];
        } catch (e) {
            // With nothing done yet, surface the failure; otherwise keep the counts we have.
            if (firstClaim) throw e;
            logError('claim failed, stopping', e);
            break;
        }
        firstClaim = false;
        if (rows.length === 0) break;

        let allRetryable = true;

        // Sequential on purpose: Shopify's rate limit and per-item ordering both prefer it.
        for (const row of rows) {
            const claimedAt = row.claimed_at ? Date.parse(row.claimed_at) : NaN;
            if (Number.isFinite(claimedAt) && deps.now() - claimedAt > STALE_CLAIM_MS) {
                // The database requeues stale rows; another run may already hold this one.
                allRetryable = false;
                continue;
            }

            let sendError: unknown;
            let sendFailed = false;
            try {
                await deps.shopify.adjustAvailable({
                    inventoryItemId: row.shopify_inventory_item_id,
                    locationId: config.locationId,
                    delta: row.delta,
                    idempotencyKey: row.id,
                });
            } catch (e) {
                sendFailed = true;
                sendError = e;
            }

            if (sendFailed) {
                const kind = classify(sendError);
                if (kind !== 'retryable') allRetryable = false;
                const error = describeError(sendError);
                try {
                    const status = await deps.db.rpc<string>('fail_shopify_outbox', {
                        p_id: row.id,
                        p_error: error,
                        p_kind: kind,
                    });
                    if (status === 'failed') {
                        result.failed++;
                        await safeAlert(deps, 'outbox_failed', { outboxId: row.id, delta: row.delta, attempts: row.attempts, error });
                    } else if (status === 'needs_review') {
                        result.needsReview++;
                        await safeAlert(deps, 'outbox_needs_review', { outboxId: row.id, delta: row.delta, attempts: row.attempts, error });
                    } else if (status === 'pending') {
                        result.retried++;
                    }
                } catch (e) {
                    logError(`could not record failure for outbox row ${row.id}`, e);
                }
                continue;
            }

            allRetryable = false;

            // The send succeeded. A failed level read must not turn it into a failure.
            let available: number | null = null;
            let updatedAt: string | null = null;
            try {
                const level = await deps.shopify.getInventoryLevel(row.shopify_inventory_item_id, config.locationId);
                if (level && level.available != null && level.updatedAt) {
                    available = level.available;
                    updatedAt = level.updatedAt;
                }
            } catch (e) {
                logError(`level read failed for outbox row ${row.id}`, e);
            }

            try {
                await deps.db.rpc('complete_shopify_outbox', {
                    p_id: row.id,
                    p_available: available,
                    p_shopify_updated_at: updatedAt,
                });
                result.sent++;
            } catch (e) {
                if (/voided/i.test(e instanceof Error ? e.message : '')) {
                    result.needsReview++;
                    await safeAlert(deps, 'outbox_needs_review', {
                        outboxId: row.id,
                        delta: row.delta,
                        message: 'Shopify received a change RavenPOS has since cancelled',
                    });
                } else {
                    logError(`could not complete outbox row ${row.id}`, e);
                }
            }
        }

        // Every row failed retryably: stop rather than hammer Shopify; the next cron run continues.
        if (allRetryable) break;
    }

    return result;
}
