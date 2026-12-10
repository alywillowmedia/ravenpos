// Supabase Edge Function: import-shopify-products
// Retired. Shopify inventory sync now runs server-side (shopify-sync-* functions).
// Kept so old desktop clients that still call this endpoint get a clear answer.

import { corsHeaders } from '../_shared/cors.ts'

Deno.serve((req) => {
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers: corsHeaders })
    }

    return new Response(
        JSON.stringify({ error: 'This endpoint has been retired' }),
        { status: 410, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
})
