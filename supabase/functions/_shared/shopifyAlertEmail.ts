// Deno-only: the alert email sender shared by the Shopify sync entry points (Resend).
// Lives outside _shared/shopifySync because it reads Deno.env.

/** Returns a sender that logs and skips when RESEND_API_KEY / SHOPIFY_SYNC_ALERT_EMAIL are unset. */
export function createAlertEmailSender(): (subject: string, text: string) => Promise<void> {
    const resendApiKey = Deno.env.get('RESEND_API_KEY')
    const alertEmail = Deno.env.get('SHOPIFY_SYNC_ALERT_EMAIL')
    return async (subject, text) => {
        if (!resendApiKey || !alertEmail) {
            console.error('Alert email not configured; skipping email')
            return
        }
        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${resendApiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: 'RavenPOS <email@ravenlia.com>',
                to: [alertEmail],
                subject,
                text,
            }),
        })
        if (!res.ok) throw new Error(`Resend responded ${res.status}`)
    }
}
