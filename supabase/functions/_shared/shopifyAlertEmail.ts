// Deno-only: the alert email sender shared by the Shopify sync entry points (Resend).
// Lives outside _shared/shopifySync because it reads Deno.env; the sender itself (with its timeout)
// is shopifySync/alertEmail.ts.

import { createResendSender } from './shopifySync/alertEmail.ts'

/** Returns a sender that logs and skips when RESEND_API_KEY / SHOPIFY_SYNC_ALERT_EMAIL are unset. */
export function createAlertEmailSender(): (subject: string, text: string) => Promise<void> {
    return createResendSender({
        apiKey: Deno.env.get('RESEND_API_KEY'),
        to: Deno.env.get('SHOPIFY_SYNC_ALERT_EMAIL'),
        fetch: (input, init) => fetch(input, init),
    })
}

/** Every secret value the sync functions hold, so a failure reason can be scrubbed of them before it is stored or e-mailed. */
export function syncSecretValues(): Array<string | undefined> {
    return [
        Deno.env.get('SHOPIFY_CLIENT_SECRET'),
        Deno.env.get('SHOPIFY_CLIENT_ID'),
        Deno.env.get('SHOPIFY_SYNC_CRON_SECRET'),
        Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
        Deno.env.get('SUPABASE_ANON_KEY'),
        Deno.env.get('RESEND_API_KEY'),
    ]
}
