// Supabase Edge Function: shopify-reconcile
// Compares every linked item with Shopify and corrects drift. Called every 15 minutes by cron
// (cron secret: always mode `scheduled`), or by an admin user from the browser
// (JSON body {"mode": "scheduled" | "preview" | "confirmed"}).

import { corsHeaders } from '../_shared/cors.ts'
import { createAlertEmailSender } from '../_shared/shopifyAlertEmail.ts'
import { authoriseSyncRequest } from '../_shared/shopifyRequestAuth.ts'
import { createServiceClient, createSyncDb } from '../_shared/shopifySync/db.ts'
import { createShopifyClient } from '../_shared/shopifySync/client.ts'
import { resolveReconcileMode, runReconcile } from '../_shared/shopifySync/reconcile.ts'

const headers = { ...corsHeaders, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Content-Type': 'application/json' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers })

Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers })
    }
    if (req.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405)
    }

    try {
        const adminClient = createServiceClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
        const caller = await authoriseSyncRequest(req, adminClient)
        if (!caller) return json({ error: 'Unauthorized' }, 401)

        // The cron secret may only ever run the scheduled mode, whatever the body says.
        const resolved = resolveReconcileMode(caller, caller === 'admin' ? await req.text() : '')
        if ('error' in resolved) return json({ error: resolved.error }, 400)
        const mode = resolved.mode

        // Read the config once; the run reuses it.
        const baseDb = createSyncDb(adminClient)
        const config = await baseDb.getConfig()
        const db = { ...baseDb, getConfig: async () => config }
        if (!config) {
            return json({ corrections: [], applied: 0, skipped: 0, errors: 0, breakerTripped: false, webhookRecreated: false, stopped: 'no_config' })
        }

        const shopify = createShopifyClient({
            storeName: config.storeName,
            clientId: Deno.env.get('SHOPIFY_CLIENT_ID') ?? '',
            clientSecret: Deno.env.get('SHOPIFY_CLIENT_SECRET') ?? '',
            fetch: (input, init) => fetch(input, init),
        })

        const sendEmail = createAlertEmailSender()

        const result = await runReconcile(
            {
                db,
                shopify,
                alerts: { db, sendEmail },
                now: () => Date.now(),
                webhookCallbackUrl: `${Deno.env.get('SUPABASE_URL')}/functions/v1/shopify-webhook`,
            },
            mode,
        )

        // Item names and SKUs go to an admin only; cron gets counts.
        if (caller !== 'admin') {
            const { corrections, ...counts } = result
            return json({ ...counts, mismatched: corrections.length })
        }
        return json(result)
    } catch (error) {
        console.error('shopify-reconcile error:', error instanceof Error ? error.message : 'unknown error')
        return json({ error: 'Internal error' }, 500)
    }
})
