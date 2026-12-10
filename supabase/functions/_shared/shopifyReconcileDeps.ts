// Deno-only: builds the Shopify client and ReconcileDeps the same way for every entry point that
// runs reconcile (shopify-reconcile, shopify-sync-admin). Reads function environment variables.

import { createAlertEmailSender } from './shopifyAlertEmail.ts'
import { createShopifyClient, type ShopifyClient } from './shopifySync/client.ts'
import type { ReconcileDeps } from './shopifySync/reconcile.ts'
import type { SyncConfig, SyncDb } from './shopifySync/types.ts'

/** A client for the named store, with credentials from the function environment only. */
export function createShopifyFromEnv(storeName: string): ShopifyClient {
    return createShopifyClient({
        storeName,
        clientId: Deno.env.get('SHOPIFY_CLIENT_ID') ?? '',
        clientSecret: Deno.env.get('SHOPIFY_CLIENT_SECRET') ?? '',
        fetch: (input, init) => fetch(input, init),
    })
}

/** ReconcileDeps for a config that was read once; the run reuses it instead of re-reading. */
export function createReconcileDeps(baseDb: SyncDb, config: SyncConfig): ReconcileDeps {
    const db = { ...baseDb, getConfig: async () => config }
    return {
        db,
        shopify: createShopifyFromEnv(config.storeName),
        alerts: { db, sendEmail: createAlertEmailSender() },
        now: () => Date.now(),
        webhookCallbackUrl: `${Deno.env.get('SUPABASE_URL')}/functions/v1/shopify-webhook`,
    }
}
