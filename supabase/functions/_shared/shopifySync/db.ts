// Deno-only: service-role implementation of SyncDb. Must never be imported by anything Vitest loads
// (it uses a URL import); only functions/*/index.ts may import it.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { SyncDbError, type SyncDb } from './types.ts'

export function createServiceClient(url: string, serviceKey: string) {
    return createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
}

export function createSyncDb(client: ReturnType<typeof createServiceClient>): SyncDb {
    return {
        async rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
            const { data, error } = await client.rpc(fn, args ?? {})
            if (error) throw new SyncDbError(`${fn} failed: ${error.message}`, error.code)
            return data as T
        },
        async insert(table: string, row: Record<string, unknown>): Promise<void> {
            const { error } = await client.from(table).insert(row)
            if (error) throw new SyncDbError(`insert into ${table} failed: ${error.message}`, error.code)
        },
        async update(table: string, match: Record<string, unknown>, values: Record<string, unknown>): Promise<void> {
            let q = client.from(table).update(values)
            for (const [k, v] of Object.entries(match)) q = q.eq(k, v as string)
            const { error } = await q
            if (error) throw new SyncDbError(`update ${table} failed: ${error.message}`, error.code)
        },
        async selectOne<T>(table: string, match: Record<string, unknown>, columns: string): Promise<T | null> {
            let q = client.from(table).select(columns)
            for (const [k, v] of Object.entries(match)) q = q.eq(k, v as string)
            // limit(1): the first matching row; several matches are not an error.
            const { data, error } = await q.limit(1).maybeSingle()
            if (error) throw new SyncDbError(`select from ${table} failed: ${error.message}`, error.code)
            return (data as T | null) ?? null
        },
        async getConfig() {
            const { data, error } = await client
                .from('shopify_config')
                .select('store_name, location_id, consignor_id, sync_paused, webhook_subscription_id')
                .eq('is_active', true)
                .maybeSingle()
            if (error) throw new SyncDbError(`reading shopify_config failed: ${error.message}`, error.code)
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
