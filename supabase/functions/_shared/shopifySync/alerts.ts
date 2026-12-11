import type { SyncDb } from './types.ts';

export type AlertDeps = { db: SyncDb; sendEmail: (subject: string, text: string) => Promise<void> };

/** A plain first line for e-mails whose kind name alone does not say what to do. */
export const ALERT_EMAIL_INTRO: Record<string, string> = {
    sync_stalled:
        'The Shopify sync may have stopped: changes made in RavenPOS are not reaching Shopify. Open Shopify setup in RavenPOS (Integrations) and tell your developer.',
};

/**
 * Sends the alert email only: no row is inserted, no dedupe lookup. For alerts whose row was already
 * written in SQL (e.g. set_shopify_sync_paused). Never throws.
 */
export async function emailAlert(deps: AlertDeps, kind: string, detail: Record<string, unknown>): Promise<void> {
    try {
        const intro = ALERT_EMAIL_INTRO[kind];
        const body = intro ? `${kind}\n\n${intro}\n\n${JSON.stringify(detail, null, 2)}` : `${kind}\n\n${JSON.stringify(detail, null, 2)}`;
        await deps.sendEmail(`RavenPOS Shopify sync: ${kind}`, body);
    } catch (e) {
        console.error('shopify alert email failed:', e instanceof Error ? e.message : 'unknown error');
    }
}

/**
 * Records an alert, then emails it unless an email for the same kind went out in the last hour
 * (and was not acknowledged) or opts.skipEmail. The row's `emailed` flag is true exactly when this
 * call attempts the email, which is what the hourly dedupe looks at. Email and dedupe failures never
 * throw. If the insert fails the email is still attempted, then the insert error is rethrown.
 * With opts.dedupeInsert, a recent emailed alert of the same kind means nothing is written at all
 * (for conditions that persist across runs). `detail` must be JSON-serialisable and must not contain secrets.
 */
export async function raiseAlert(
    deps: AlertDeps,
    kind: string,
    detail: Record<string, unknown>,
    opts?: { skipEmail?: boolean; dedupeInsert?: boolean },
): Promise<{ inserted: boolean; emailAttempted: boolean }> {
    let recent = false;
    if (!opts?.skipEmail) {
        try {
            recent = (await deps.db.rpc<boolean>('shopify_recent_alert_exists', { p_kind: kind })) === true;
        } catch (e) {
            // Fail open: better a duplicate email than a missing one.
            console.error('shopify alert dedupe check failed:', e instanceof Error ? e.message : 'unknown error');
        }
    }
    if (recent && opts?.dedupeInsert) return { inserted: false, emailAttempted: false };

    const willEmail = !recent && !opts?.skipEmail;

    let insertError: unknown = null;
    let insertFailed = false;
    try {
        await deps.db.insert('shopify_sync_alerts', { kind, detail, emailed: willEmail });
    } catch (e) {
        insertFailed = true;
        insertError = e;
    }

    if (willEmail) await emailAlert(deps, kind, detail);

    if (insertFailed) throw insertError;
    return { inserted: true, emailAttempted: willEmail };
}
