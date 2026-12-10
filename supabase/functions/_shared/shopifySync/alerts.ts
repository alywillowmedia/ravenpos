import type { SyncDb } from './types.ts';

export type AlertDeps = { db: SyncDb; sendEmail: (subject: string, text: string) => Promise<void> };

/**
 * Records an alert, then emails it unless an unacknowledged alert of the same kind
 * was created in the last hour. Never throws for email or dedupe failures.
 * `detail` must be JSON-serialisable and must not contain secrets.
 */
export async function raiseAlert(deps: AlertDeps, kind: string, detail: Record<string, unknown>): Promise<void> {
    let recent = false;
    try {
        recent = (await deps.db.rpc<boolean>('shopify_recent_alert_exists', { p_kind: kind })) === true;
    } catch (e) {
        // Fail open: better a duplicate email than a missing one.
        console.error('shopify alert dedupe check failed:', e instanceof Error ? e.message : 'unknown error');
    }

    await deps.db.insert('shopify_sync_alerts', { kind, detail });

    if (recent) return;
    try {
        await deps.sendEmail(`RavenPOS Shopify sync: ${kind}`, `${kind}\n\n${JSON.stringify(detail, null, 2)}`);
    } catch (e) {
        console.error('shopify alert email failed:', e instanceof Error ? e.message : 'unknown error');
    }
}
