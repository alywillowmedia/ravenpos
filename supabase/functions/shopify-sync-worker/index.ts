// Supabase Edge Function: shopify-sync-worker
// Delivers queued quantity changes to Shopify. Called every minute by cron and
// kicked by kick_shopify_sync_worker() (POST with `Authorization: Bearer <secret>`),
// or by an admin user.

import { corsHeaders } from '../_shared/cors.ts'
import { createServiceClient, createSyncDb } from '../_shared/shopifySync/db.ts'
import { createShopifyClient } from '../_shared/shopifySync/client.ts'
import { runWorker } from '../_shared/shopifySync/worker.ts'

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

// Compares without early exit on content. An empty expected secret never matches.
function secretMatches(provided: string, expected: string): boolean {
    if (!expected) return false
    const enc = new TextEncoder()
    const a = enc.encode(provided)
    const b = enc.encode(expected)
    let diff = a.length ^ b.length
    const len = Math.max(a.length, b.length)
    for (let i = 0; i < len; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
    return diff === 0
}

Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers: corsHeaders })
    }

    try {
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!
        const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
        const cronSecret = Deno.env.get('SHOPIFY_SYNC_CRON_SECRET') ?? ''

        const authHeader = req.headers.get('Authorization')
        if (!authHeader) return json({ error: 'Unauthorized' }, 401)
        const token = authHeader.replace('Bearer ', '')

        const adminClient = createServiceClient(supabaseUrl, serviceKey)

        let authorised = secretMatches(token, cronSecret)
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

        const db = createSyncDb(adminClient)
        const config = await db.getConfig()
        if (!config) {
            return json({ sent: 0, retried: 0, failed: 0, needsReview: 0, skipped: 'no_config' })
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
