// Supabase Edge Function: shopify-sync-worker
// Delivers queued quantity changes to Shopify. Called every minute by cron and
// kicked by kick_shopify_sync_worker() (POST with `Authorization: Bearer <secret>`),
// or by an admin user from the browser.

import { corsHeaders } from '../_shared/cors.ts'
import { parseBearer, secretMatches } from '../_shared/shopifySync/auth.ts'
import { createServiceClient, createSyncDb } from '../_shared/shopifySync/db.ts'
import { createShopifyClient } from '../_shared/shopifySync/client.ts'
import { runWorker } from '../_shared/shopifySync/worker.ts'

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
        // Reject a missing or empty token before touching Supabase.
        const token = parseBearer(req.headers.get('Authorization'))
        if (!token) return json({ error: 'Unauthorized' }, 401)

        const adminClient = createServiceClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

        // An unset or empty secret never matches.
        let authorised = secretMatches(token, Deno.env.get('SHOPIFY_SYNC_CRON_SECRET'))
        if (!authorised) {
            // Admin user JWT, same check as manage-vendor.
            const { data: { user }, error: authError } = await adminClient.auth.getUser(token)
            if (!authError && user) {
                const { data: userData, error: userError } = await adminClient
                    .from('users')
                    .select('role')
                    .eq('id', user.id)
                    .single()
                authorised = !userError && userData?.role === 'admin'
            }
        }
        if (!authorised) return json({ error: 'Unauthorized' }, 401)

        // Read the config once; the worker reuses it.
        const baseDb = createSyncDb(adminClient)
        const config = await baseDb.getConfig()
        const db = { ...baseDb, getConfig: async () => config }
        if (!config) {
            return json({ sent: 0, retried: 0, failed: 0, needsReview: 0, released: 0, errors: 0, skipped: 'no_config' })
        }

        const shopify = createShopifyClient({
            storeName: config.storeName,
            clientId: Deno.env.get('SHOPIFY_CLIENT_ID') ?? '',
            clientSecret: Deno.env.get('SHOPIFY_CLIENT_SECRET') ?? '',
            fetch: (input, init) => fetch(input, init),
        })

        const resendApiKey = Deno.env.get('RESEND_API_KEY')
        const alertEmail = Deno.env.get('SHOPIFY_SYNC_ALERT_EMAIL')
        const sendEmail = async (subject: string, text: string): Promise<void> => {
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

        const result = await runWorker({
            db,
            shopify,
            alerts: { db, sendEmail },
            now: () => Date.now(),
        })
        return json(result)
    } catch (error) {
        console.error('shopify-sync-worker error:', error instanceof Error ? error.message : 'unknown error')
        return json({ error: 'Internal error' }, 500)
    }
})
