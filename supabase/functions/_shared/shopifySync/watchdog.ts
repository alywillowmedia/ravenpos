// The sync must never stop silently. Three pieces, all plain TypeScript with injected database access:
//  - runWatchdog: at the start of every scheduled check (before any Shopify call, so it works even when Shopify
//    cannot be read), read shopify_sync_health() and raise sync_stalled when changes have been waiting too long,
//    and outbox_failed / outbox_needs_review when changes gave up and no open alert of that kind says so yet.
//  - alertExpiredChanges: housekeeping moved rows past the 12 hour retry window; raise the matching alert.
//  - alertRunFailure: an entry point failed outright (it answers 500); raise an alert with a short reason
//    that never contains a secret. It never throws and gives up waiting after a few seconds.

import { raiseAlert, type AlertDeps } from './alerts.ts';
import type { Alerter } from './worker.ts';
import type { SyncDb } from './types.ts';

/** A deliverable change older than this, with sync running and items synced, means the sync has stalled (SQL decides; this is for the text). */
export const STALLED_AFTER_MINUTES = 30;

/** How long an entry point waits for its failure alert before answering 500 anyway. */
export const RUN_FAILURE_ALERT_TIMEOUT_MS = 9000;

const MAX_REASON_CHARS = 200;

// Conditions that persist across runs write at most one row and one email per hour.
const REPEATING = { dedupeInsert: true } as const;

/** The answer of public.shopify_sync_health(). */
export type SyncHealth = {
    paused: boolean;
    synced_items: number;
    oldest_pending_age_seconds: number | null;
    failed: number;
    needs_review: number;
    unacknowledged_alerts: number;
    unacknowledged_by_kind: Record<string, number>;
    last_reconcile_run_at: string | null;
    stalled: boolean;
};

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

function logError(what: string, e: unknown): void {
    console.error(`shopify watchdog: ${what}:`, e instanceof Error ? e.message : 'unknown error');
}

/** Reads the health and raises what it calls for. Never throws: a failed read is logged and the check carries on. */
export async function runWatchdog(deps: { db: SyncDb }, alert: Alerter): Promise<SyncHealth | null> {
    let health: SyncHealth | null;
    try {
        health = await deps.db.rpc<SyncHealth | null>('shopify_sync_health');
    } catch (e) {
        logError('could not read the sync health', e);
        return null;
    }
    if (!health || typeof health !== 'object') return null;

    if (health.stalled === true) {
        const minutes = Math.floor(count(health.oldest_pending_age_seconds) / 60);
        await alert(
            'sync_stalled',
            {
                reason: `Changes have been waiting to be sent to Shopify for ${minutes} minutes. Shopify is not hearing about sales and count changes made in RavenPOS.`,
                oldestWaitingMinutes: minutes,
                itemsWithSyncOn: count(health.synced_items),
            },
            REPEATING,
        );
    }

    const open = health.unacknowledged_by_kind ?? {};
    const failed = count(health.failed);
    const review = count(health.needs_review);
    if (failed > 0 && !(count(open.outbox_failed) > 0)) {
        await alert(
            'outbox_failed',
            { reason: `${failed} changes could not be delivered to Shopify. Review them under Queue on the Shopify setup page.`, failed },
            REPEATING,
        );
    }
    if (review > 0 && !(count(open.outbox_needs_review) > 0)) {
        await alert(
            'outbox_needs_review',
            { reason: `${review} changes need your review under Queue on the Shopify setup page.`, needsReview: review },
            REPEATING,
        );
    }
    return health;
}

/** Raises the alerts for rows housekeeping moved past the 12 hour retry window. Never throws (the alerter does not). */
export async function alertExpiredChanges(result: unknown, alert: Alerter): Promise<void> {
    if (!result || typeof result !== 'object') return;
    const r = result as Record<string, unknown>;
    const failed = count(r.expired_failed);
    const review = count(r.expired_needs_review);
    if (failed > 0) {
        await alert('outbox_failed', {
            reason: `${failed} changes were not delivered within 12 hours and will not be retried automatically. Review them under Queue.`,
            expired: failed,
        });
    }
    if (review > 0) {
        await alert('outbox_needs_review', {
            reason: `${review} changes were not confirmed within 12 hours and need your review under Queue.`,
            expired: review,
        });
    }
}

/**
 * A short, secret-free reason for an alert: "<error class>: <message>", with the given secret values, bearer
 * tokens, key=value credentials, Shopify tokens, credentials in URLs and URL query strings removed, cut to 200 characters.
 */
export function safeFailureReason(e: unknown, secrets: Array<string | undefined>): string {
    let text: string;
    if (e instanceof Error) {
        const name = e.name && e.name !== 'Error' ? e.name : (e.constructor?.name || 'Error');
        text = `${name}: ${e.message}`;
    } else if (typeof e === 'string' && e !== '') {
        text = e;
    } else {
        return 'Unknown error';
    }
    for (const secret of secrets) {
        if (secret && secret.length >= 4) text = text.split(secret).join('[redacted]');
    }
    text = text
        .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
        .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1')
        .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/\b(access_token|client_secret|client_id|token|secret|password|api_?key|key)=([^&\s]+)/gi, '$1=[redacted]')
        .replace(/\bshp(at|ss|ca|pa)_[A-Za-z0-9]+/g, '[redacted]');
    return text.slice(0, MAX_REASON_CHARS);
}

/**
 * Raises a deduped, e-mailed alert for an entry point that failed outright. Never throws, and stops waiting after
 * RUN_FAILURE_ALERT_TIMEOUT_MS, so it can never mask or delay the original 500 for long.
 */
export async function alertRunFailure(
    deps: AlertDeps,
    kind: 'sync_stalled' | 'reconcile_failed',
    source: 'worker' | 'reconcile',
    error: unknown,
    secrets: Array<string | undefined>,
): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const detail = {
            source,
            reason: safeFailureReason(error, secrets),
            message: source === 'worker'
                ? 'The job that sends changes to Shopify failed. Changes are waiting and are not reaching Shopify.'
                : 'The check against Shopify failed.',
        };
        const attempt = raiseAlert(deps, kind, detail, { dedupeInsert: true }).then(
            () => undefined,
            (e) => logError(`could not raise ${kind}`, e),
        );
        const timeout = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
                console.error(`shopify watchdog: gave up waiting for the ${kind} alert`);
                resolve();
            }, RUN_FAILURE_ALERT_TIMEOUT_MS);
        });
        await Promise.race([attempt, timeout]);
    } catch (e) {
        logError(`could not raise ${kind}`, e);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
