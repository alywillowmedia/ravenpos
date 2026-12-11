// Supabase Edge Function: shopify-reconcile
// Compares every linked item with Shopify and corrects drift. Called every 15 minutes by cron
// (cron secret: always mode `scheduled`), or by an admin user from the browser
// (JSON body {"mode": "scheduled" | "preview" | "confirmed"}).

import { corsHeaders } from '../_shared/cors.ts'
import { createAlertEmailSender, syncSecretValues } from '../_shared/shopifyAlertEmail.ts'
import { createReconcileDeps } from '../_shared/shopifyReconcileDeps.ts'
import { authoriseSyncRequest } from '../_shared/shopifyRequestAuth.ts'
import { createServiceClient, createSyncDb } from '../_shared/shopifySync/db.ts'
import { PreviewOutOfDateError, previewHashFromBody, resolveReconcileMode, runReconcile } from '../_shared/shopifySync/reconcile.ts'
import { alertRunFailure } from '../_shared/shopifySync/watchdog.ts'
import type { AlertDeps } from '../_shared/shopifySync/alerts.ts'

const headers = { ...corsHeaders, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Content-Type': 'application/json' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers })

Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers })
    }
    if (req.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405)
    }

    // Set once the caller is authorised, so a check that then fails outright can raise an alert.
    let alertDeps: AlertDeps | null = null
    try {
        const adminClient = createServiceClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
        const caller = await authoriseSyncRequest(req, adminClient)
        if (!caller) return json({ error: 'Unauthorized' }, 401)
        alertDeps = { db: createSyncDb(adminClient), sendEmail: createAlertEmailSender() }

        // The cron secret may only ever run the scheduled mode, whatever the body says.
        const bodyText = caller === 'admin' ? await req.text() : ''
        const resolved = resolveReconcileMode(caller, bodyText)
        if ('error' in resolved) return json({ error: resolved.error }, 400)
        const mode = resolved.mode

        // Read the config once; the run reuses it.
        const baseDb = createSyncDb(adminClient)
        const config = await baseDb.getConfig()
        if (!config) {
            return json({ corrections: [], applied: 0, skipped: 0, errors: 0, breakerTripped: false, webhookRecreated: false, stopped: 'no_config' })
        }

        // A confirmed run must name the preview it confirms (the fingerprint the preview returned).
        let result
        try {
            result = await runReconcile(createReconcileDeps(baseDb, config), mode, { previewHash: previewHashFromBody(bodyText) })
        } catch (error) {
            if (error instanceof PreviewOutOfDateError) return json({ error: 'Preview is out of date \u2014 preview again' }, 400)
            throw error
        }

        // Item names and SKUs go to an admin only; cron gets counts.
        if (caller !== 'admin') {
            const { corrections, ...counts } = result
            return json({ ...counts, mismatched: corrections.length })
        }
        return json(result)
    } catch (error) {
        console.error('shopify-reconcile error:', error instanceof Error ? error.message : 'unknown error')
        // Best effort, deduped, secret-free; never throws and never holds the 500 back for long.
        if (alertDeps) await alertRunFailure(alertDeps, 'reconcile_failed', 'reconcile', error, syncSecretValues())
        return json({ error: 'Internal error' }, 500)
    }
})
