// Supabase Edge Function: shopify-webhook
// Receives Shopify inventory_levels/update webhooks. Public (verify_jwt = false): the HMAC
// signature check in handleInventoryWebhook is the only gate. Shopify is not a browser, so no CORS.

import { createServiceClient, createSyncDb } from '../_shared/shopifySync/db.ts'
import { handleInventoryWebhook } from '../_shared/shopifySync/webhook.ts'

const MAX_BODY_BYTES = 256 * 1024

const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

Deno.serve(async (req) => {
    if (req.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405)
    }

    try {
        const declared = Number(req.headers.get('content-length') ?? 0)
        if (declared > MAX_BODY_BYTES) {
            return json({ error: 'Payload too large' }, 413)
        }

        // Raw body first: the signature covers the exact bytes.
        const rawBody = await req.text()
        if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
            return json({ error: 'Payload too large' }, 413)
        }

        const headers: Record<string, string | undefined> = {}
        req.headers.forEach((value, name) => {
            headers[name.toLowerCase()] = value
        })

        const db = createSyncDb(createServiceClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!))
        const result = await handleInventoryWebhook(
            { db, clientSecret: Deno.env.get('SHOPIFY_CLIENT_SECRET') ?? '', now: () => Date.now() },
            { rawBody, headers },
        )
        // Unauthenticated callers control the id header: log it only once the signature has passed.
        if (result.status === 401) console.log(`shopify-webhook: ${result.outcome}`)
        else console.log(`shopify-webhook: ${result.outcome} (${(headers['x-shopify-webhook-id'] ?? 'no id').slice(0, 64)})`)
        return json({ outcome: result.outcome }, result.status)
    } catch (error) {
        console.error('shopify-webhook error:', error instanceof Error ? error.message : 'unknown error')
        return json({ error: 'Internal error' }, 500)
    }
})
