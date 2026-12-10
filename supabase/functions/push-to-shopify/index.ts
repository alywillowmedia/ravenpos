// Supabase Edge Function: push-to-shopify
// Retired. Shopify inventory sync now runs server-side (shopify-sync-* functions).
// Kept so old desktop clients that still call it after a sale get a success response
// and carry on; nothing is sent anywhere.

import { corsHeaders } from '../_shared/cors.ts'

Deno.serve((req) => {
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers: corsHeaders })
    }

    return new Response(
        JSON.stringify({ success: true, skipped: true, message: 'Shopify sync is handled server-side' }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
})
