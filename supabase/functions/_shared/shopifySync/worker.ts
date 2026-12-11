import { emailAlert, raiseAlert, type AlertDeps } from './alerts.ts';
import { alertExpiredChanges } from './watchdog.ts';
import type { ShopifyClient } from './client.ts';
import {
    ShopifyDefinitiveError,
    ShopifyIdempotencyError,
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
    released: number;
    errors: number;
    skipped: 'paused' | 'no_config' | 'scope' | null;
};

const BATCH_SIZE = 5;
const BUDGET_MS = 45_000;
const STALE_CLAIM_MS = 90_000;
const MAX_ERROR_CHARS = 500;
const VOIDED_SQLSTATE = 'SHV01';

type FailKind = 'retryable' | 'definitive' | 'unknown' | 'review';

function classify(e: unknown): FailKind {
    if (e instanceof ShopifyRetryableError) return 'retryable';
    if (e instanceof ShopifyDefinitiveError) return 'definitive';
    // A key problem cannot fix itself by retrying: straight to manual review.
    if (e instanceof ShopifyIdempotencyError) return 'review';
    // Unknown-outcome and anything unrecognised: the change may have applied.
    return 'unknown';
}

export function errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : 'unknown error';
}

export function describeError(e: unknown): string {
    const message = e instanceof Error ? e.message : 'Unrecognised error';
    const code = e && typeof e === 'object' && 'code' in e ? (e as { code?: unknown }).code : undefined;
    const text = typeof code === 'string' && code ? `[${code}] ${message}` : message;
    return text.slice(0, MAX_ERROR_CHARS);
}

function isVoidedError(e: unknown): boolean {
    const code = e && typeof e === 'object' && 'code' in e ? (e as { code?: unknown }).code : undefined;
    if (code === VOIDED_SQLSTATE) return true;
    // Fallback for callers that lose the code.
    return /voided/i.test(errorMessage(e));
}

export function logError(what: string, e: unknown): void {
    console.error(`shopify worker: ${what}:`, errorMessage(e));
}

export type Alerter = (
    kind: string,
    detail: Record<string, unknown>,
    opts?: { dedupeInsert?: boolean; skipEmail?: boolean },
) => Promise<void>;

/** One email per alert kind per run; later alerts of that kind are still recorded. Never throws. */
export function makeAlerter(deps: WorkerDeps): Alerter {
    const emailed = new Set<string>();
    return async (kind, detail, opts) => {
        const skipEmail = opts?.skipEmail === true || emailed.has(kind);
        try {
            const r = await raiseAlert(deps.alerts, kind, detail, { skipEmail, dedupeInsert: opts?.dedupeInsert });
            // Only an attempted email counts; a deduped first alert must not silence the next one.
            if (r.emailAttempted) emailed.add(kind);
        } catch (e) {
            if (!skipEmail) emailed.add(kind);
            logError(`could not raise ${kind} alert`, e);
        }
    };
}

/**
 * Verifies the granted scopes. Returns true when they are exactly the allowed ones.
 * On unexpected scopes: raises scope_check_failed, pauses the sync and returns false.
 * Any other error is rethrown.
 */
export async function checkScopesOrPause(deps: WorkerDeps, alert: Alerter): Promise<boolean> {
    try {
        await deps.shopify.assertScopes();
        return true;
    } catch (e) {
        if (!(e instanceof ShopifyScopeError)) throw e;
        const cause = describeError(e);
        // The row records the cause; the email belongs to the pause, so it never depends on the hourly dedupe.
        await alert('scope_check_failed', { message: cause }, { skipEmail: true });
        const reason = 'Unexpected Shopify permissions';
        try {
            await deps.db.rpc('set_shopify_sync_paused', { p_paused: true, p_reason: reason });
            await emailAlert(deps.alerts, 'sync_paused', { reason, cause });
        } catch (pauseErr) {
            logError('could not pause sync', pauseErr);
        }
        return false;
    }
}

export async function runWorker(deps: WorkerDeps): Promise<WorkerResult> {
    const result: WorkerResult = { sent: 0, retried: 0, failed: 0, needsReview: 0, released: 0, errors: 0, skipped: null };

    const config = await deps.db.getConfig();
    if (!config) return { ...result, skipped: 'no_config' };
    if (config.syncPaused) return { ...result, skipped: 'paused' };

    const alert = makeAlerter(deps);

    let firstError: string | null = null;
    function recordError(what: string, e: unknown): void {
        result.errors++;
        firstError ??= errorMessage(e);
        logError(what, e);
    }

    if (!(await checkScopesOrPause(deps, alert))) return { ...result, skipped: 'scope' };

    // Housekeeping (claim runs it too) here first, so rows it moves past the 12 hour retry window are
    // announced instead of expiring quietly. A failure only costs the announcement: claim still runs it.
    try {
        await alertExpiredChanges(await deps.db.rpc('shopify_outbox_housekeeping'), alert);
    } catch (e) {
        logError('housekeeping before the first claim failed', e);
    }

    // Hands an unsent claim back so it is not stranded as `sending` (which the database
    // would later requeue with the unknown-outcome flag although nothing was sent).
    async function release(row: OutboxRow): Promise<void> {
        try {
            const status = await deps.db.rpc<string>('release_shopify_outbox', { p_id: row.id, p_claimed_at: row.claimed_at });
            if (status === 'pending') result.released++;
        } catch (e) {
            recordError(`could not release outbox row ${row.id}`, e);
        }
    }

    const voidedAlert = (row: OutboxRow) =>
        alert('outbox_needs_review', {
            outboxId: row.id,
            delta: row.delta,
            message: 'Shopify received a change RavenPOS has since cancelled',
        });

    const started = deps.now();
    let firstClaim = true;
    let outOfTime = false;

    while (!outOfTime && deps.now() - started < BUDGET_MS) {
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
        const claimReturnedAt = deps.now();

        let allRetryable = true;

        // Sequential on purpose: Shopify's rate limit and per-item ordering both prefer it.
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];

            if (deps.now() - started >= BUDGET_MS) {
                outOfTime = true;
                for (const rest of rows.slice(i)) await release(rest);
                break;
            }

            const claimedAt = row.claimed_at ? Date.parse(row.claimed_at) : NaN;
            const staleByDb = Number.isFinite(claimedAt) && deps.now() - claimedAt > STALE_CLAIM_MS;
            const staleLocally = deps.now() - claimReturnedAt > STALE_CLAIM_MS;
            if (staleByDb || staleLocally) {
                // Another run may already hold this row, or soon will: do not send it.
                allRetryable = false;
                await release(row);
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
                    const status = await deps.db.rpc<string>('fail_shopify_outbox', { p_id: row.id, p_error: error, p_kind: kind });
                    if (status === 'failed') {
                        result.failed++;
                        await alert('outbox_failed', { outboxId: row.id, delta: row.delta, attempts: row.attempts, error });
                    } else if (status === 'needs_review') {
                        result.needsReview++;
                        await alert('outbox_needs_review', { outboxId: row.id, delta: row.delta, attempts: row.attempts, error });
                    } else if (status === 'voided' && (kind === 'unknown' || kind === 'review')) {
                        // The change may have reached Shopify although RavenPOS cancelled it.
                        result.needsReview++;
                        await voidedAlert(row);
                    } else if (status === 'pending') {
                        result.retried++;
                    }
                } catch (e) {
                    recordError(`could not record failure for outbox row ${row.id}`, e);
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
                if (isVoidedError(e)) {
                    result.needsReview++;
                    await voidedAlert(row);
                } else {
                    recordError(`could not complete outbox row ${row.id}`, e);
                }
            }
        }

        // Every row failed retryably: stop rather than hammer Shopify; the next cron run continues.
        if (allRetryable) break;
    }

    if (result.errors > 0) {
        await alert('outbox_failed', { errors: result.errors, firstError });
    }

    return result;
}
