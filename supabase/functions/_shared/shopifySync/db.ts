// Deno-only: service-role implementation of SyncDb. Not imported by Vitest.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import type { SyncDb } from './types.ts'

export function createServiceClient(url: string, serviceKey: string) {
    return createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
}

export function createSyncDb(client: ReturnType<typeof createServiceClient>): SyncDb {
    return {
        async rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
            const { data, error } = await client.rpc(fn, args ?? {})
            if (error) throw new Error(`${fn} failed: ${error.message}`)
            return data as T
        },
        async insert(table: string, row: Record<string, unknown>): Promise<void> {
            const { error } = await client.from(table).insert(row)
            if (error) throw new Error(`insert into ${table} failed: ${error.message}`)
        },
        async getConfig() {
            const { data, error } = await client
                .from('shopify_config')
                .select('store_name, location_id, consignor_id, sync_paused, webhook_subscription_id')
                .eq('is_active', true)
                .maybeSingle()
            if (error) throw new Error(`reading shopify_config failed: ${error.message}`)
            if (!data) return null
            return {
                storeName: data.store_name as string,
                locationId: data.location_id as string,
                consignorId: data.consignor_id as string,
                syncPaused: data.sync_paused !== false,
                webhookSubscriptionId: (data.webhook_subscription_id as string | null) ?? null,
            }
        },
    }
}
