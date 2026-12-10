// Supabase Edge Function: shopify-sync-admin
// The one admin-only endpoint behind the Shopify sync setup / rollout screen. POST {"action": "...", ...params}.
// Admin JWT only: the cron secret is refused. Shopify credentials come from function environment variables.

import { corsHeaders } from '../_shared/cors.ts'
import { createAlertEmailSender } from '../_shared/shopifyAlertEmail.ts'
import { createReconcileDeps, createShopifyFromEnv } from '../_shared/shopifyReconcileDeps.ts'
import { authoriseAdminRequest } from '../_shared/shopifyRequestAuth.ts'
import { AdminActionError, adminLogLine, handleAdminAction, MAX_BODY_BYTES, parseAdminBody, readBodyLimited, validateAdminRequest } from '../_shared/shopifySync/admin.ts'
import { createServiceClient, createSyncDb, createUserClient } from '../_shared/shopifySync/db.ts'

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
        const url = Deno.env.get('SUPABASE_URL')!
        const serviceClient = createServiceClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
        const admin = await authoriseAdminRequest(req, serviceClient)
        if (!admin) return json({ error: 'Unauthorized' }, 401)

        const declared = Number(req.headers.get('content-length') ?? '0')
        if (declared > MAX_BODY_BYTES) return json({ error: 'Request body too large' }, 413)
        const text = await readBodyLimited(req.body)
        if (text === null) return json({ error: 'Request body too large' }, 413)
        const { action, params } = parseAdminBody(text)

        // Who did what: logged only after validation, and only the validated action, user id and (pause / void_outbox) reason.
        console.log(adminLogLine(validateAdminRequest(action, params), admin.userId))

        const db = createSyncDb(serviceClient)
        const result = await handleAdminAction(
            {
                db,
                // Built only when asked for (status): a missing anon key must not break every other action.
                getUserDb: () => {
                    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
                    if (!anonKey) throw new AdminActionError('Status is not available on this server', 500)
                    return createSyncDb(createUserClient(url, anonKey, admin.token))
                },
                createShopify: createShopifyFromEnv,
                reconcileDeps: (config) => createReconcileDeps(db, config),
                alerts: { db, sendEmail: createAlertEmailSender() },
                now: () => Date.now(),
            },
            action,
            params,
        )
        return json(result ?? {})
    } catch (error) {
        if (error instanceof AdminActionError) return json({ error: error.message }, error.status)
        console.error('shopify-sync-admin error:', error instanceof Error ? error.message : 'unknown error')
        return json({ error: 'Internal error' }, 500)
    }
})
