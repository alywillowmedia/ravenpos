// Deno-only: request authorisation shared by the Shopify sync entry points.
// Lives outside _shared/shopifySync so Vitest never loads it (it imports db.ts).

import { parseBearer, secretMatches } from './shopifySync/auth.ts'
import type { createServiceClient } from './shopifySync/db.ts'

export type CallerKind = 'cron' | 'admin'

/**
 * Authorises a request by cron secret (SHOPIFY_SYNC_CRON_SECRET) or by an admin user's JWT
 * (same check as manage-vendor). Returns which of the two matched, or null when neither did.
 * A missing or empty token is rejected before Supabase is touched; an unset secret never matches.
 */
export async function authoriseSyncRequest(
    req: Request,
    adminClient: ReturnType<typeof createServiceClient>,
): Promise<CallerKind | null> {
    const token = parseBearer(req.headers.get('Authorization'))
    if (!token) return null

    if (secretMatches(token, Deno.env.get('SHOPIFY_SYNC_CRON_SECRET'))) return 'cron'

    const { data: { user }, error: authError } = await adminClient.auth.getUser(token)
    if (authError || !user) return null
    const { data: userData, error: userError } = await adminClient
        .from('users')
        .select('role')
        .eq('id', user.id)
        .single()
    return !userError && userData?.role === 'admin' ? 'admin' : null
}
