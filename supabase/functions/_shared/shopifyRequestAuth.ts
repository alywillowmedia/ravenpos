// Deno-only: request authorisation shared by the Shopify sync entry points.
// Lives outside _shared/shopifySync so Vitest never loads it (it imports db.ts).

import { isAdminCaller, parseBearer, secretMatches } from './shopifySync/auth.ts'
import type { createServiceClient } from './shopifySync/db.ts'

export type CallerKind = 'cron' | 'admin'

type Caller = { kind: CallerKind; userId: string | null; token: string }

async function identify(
    req: Request,
    adminClient: ReturnType<typeof createServiceClient>,
): Promise<Caller | null> {
    const token = parseBearer(req.headers.get('Authorization'))
    if (!token) return null

    if (secretMatches(token, Deno.env.get('SHOPIFY_SYNC_CRON_SECRET'))) return { kind: 'cron', userId: null, token }

    const { data: { user }, error: authError } = await adminClient.auth.getUser(token)
    if (authError || !user) return null
    const { data: userData, error: userError } = await adminClient
        .from('users')
        .select('role')
        .eq('id', user.id)
        .single()
    return !userError && userData?.role === 'admin' ? { kind: 'admin', userId: user.id, token } : null
}

/**
 * Authorises a request by cron secret (SHOPIFY_SYNC_CRON_SECRET) or by an admin user's JWT
 * (same check as manage-vendor). Returns which of the two matched, or null when neither did.
 * A missing or empty token is rejected before Supabase is touched; an unset secret never matches.
 */
export async function authoriseSyncRequest(
    req: Request,
    adminClient: ReturnType<typeof createServiceClient>,
): Promise<CallerKind | null> {
    return (await identify(req, adminClient))?.kind ?? null
}

/** Admin JWT only: the cron secret is refused. Returns the admin's user id and token, or null. */
export async function authoriseAdminRequest(
    req: Request,
    adminClient: ReturnType<typeof createServiceClient>,
): Promise<{ userId: string; token: string } | null> {
    const caller = await identify(req, adminClient)
    if (!caller || !isAdminCaller(caller.kind) || !caller.userId) return null
    return { userId: caller.userId, token: caller.token }
}
