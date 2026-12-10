// Handler for Shopify inventory_levels/update webhooks. Plain TypeScript (Web Crypto only) so it runs
// in Deno and under Vitest. The HMAC check is the only gate: the endpoint has no JWT.

import { shopDomain } from './client.ts'
import { STORE_NAME_PATTERN } from './types.ts'
import { SyncDbError, type SyncDb } from './types.ts'

export type WebhookDeps = { db: SyncDb; clientSecret: string; now: () => number }
export type WebhookResult = { status: 200 | 401 | 500; outcome: string }

const TOPIC = 'inventory_levels/update'
const EVENTS_TABLE = 'shopify_webhook_events'
// A 'received' row older than this was abandoned (function killed, or the final update failed).
const STALE_RECEIVED_MS = 2 * 60 * 1000
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
const INT32_MIN = -2147483648
const INT32_MAX = 2147483647

function decodeBase64(value: string): Uint8Array | null {
    // atob tolerates whitespace and missing padding; Shopify's header has neither.
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null
    try {
        const bin = atob(value)
        const out = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
        return out
    } catch {
        return null
    }
}

/** Base64 HMAC-SHA256 of the exact raw body, compared in constant time. Never throws; an empty secret never verifies. */
export async function verifyHmac(rawBody: string, headerValue: string | null, secret: string): Promise<boolean> {
    if (!secret || !secret.trim() || !headerValue) return false
    // No trimming: a padded or doubled header is not Shopify's header.
    const provided = decodeBase64(headerValue)
    if (!provided || provided.length === 0) return false
    const enc = new TextEncoder()
    const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(rawBody)))
    if (provided.length !== expected.length) return false
    let diff = 0
    for (let i = 0; i < expected.length; i++) diff |= provided[i] ^ expected[i]
    return diff === 0
}

/** Shopify sends ids as JSON numbers; accept safe integers (or digit strings) and return the exact digits. */
function idToString(v: unknown): string | null {
    if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? String(v) : null
    if (typeof v === 'string' && /^\d+$/.test(v)) return v
    return null
}

type Parsed = {
    inventoryItemId: string
    locationId: string | null
    available: number | null
    updatedAt: string
}

function parsePayload(rawBody: string): Parsed | null {
    let data: unknown
    try {
        data = JSON.parse(rawBody)
    } catch {
        return null
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    const d = data as Record<string, unknown>
    const inventoryItemId = idToString(d.inventory_item_id)
    if (!inventoryItemId) return null
    if (typeof d.updated_at !== 'string' || !ISO_DATE_TIME.test(d.updated_at) || Number.isNaN(Date.parse(d.updated_at))) return null
    let available: number | null
    if (d.available === null) available = null
    else if (typeof d.available === 'number' && Number.isInteger(d.available) && d.available >= INT32_MIN && d.available <= INT32_MAX) available = d.available
    else return null
    return {
        inventoryItemId,
        locationId: idToString(d.location_id),
        available,
        updatedAt: d.updated_at,
    }
}

export async function handleInventoryWebhook(
    deps: WebhookDeps,
    req: { rawBody: string; headers: Record<string, string | undefined> },
): Promise<WebhookResult> {
    const { db } = deps
    const h = req.headers

    if (!(await verifyHmac(req.rawBody, h['x-shopify-hmac-sha256'] ?? null, deps.clientSecret))) {
        return { status: 401, outcome: 'bad_signature' }
    }

    const config = await db.getConfig()
    // A stored name that is not a plain handle is not a usable config (a 500 would make Shopify retry forever).
    if (!config || !STORE_NAME_PATTERN.test(config.storeName)) return { status: 200, outcome: 'no_config' }

    const shop = (h['x-shopify-shop-domain'] ?? '').trim().toLowerCase()
    if (shop !== shopDomain(config.storeName)) return { status: 401, outcome: 'wrong_shop' }

    const webhookId = (h['x-shopify-webhook-id'] ?? '').trim()
    if (!webhookId) return { status: 401, outcome: 'missing_webhook_id' }

    const topic = h['x-shopify-topic'] ?? null
    const match = { webhook_id: webhookId }

    try {
        try {
            await db.insert(EVENTS_TABLE, { webhook_id: webhookId, topic, shop_domain: shop, outcome: 'received' })
        } catch (e) {
            if (!(e instanceof SyncDbError) || e.code !== '23505') throw e
            const existing = await db.selectOne<{ outcome: string; received_at: string | null }>(EVENTS_TABLE, match, 'outcome, received_at')
            // Reprocess a delivery that failed earlier, or one abandoned mid-processing. A fresh 'received'
            // row is a concurrent delivery. The 15-minute reconcile is the backstop for anything dropped.
            const receivedAt = existing?.received_at ? Date.parse(existing.received_at) : Number.NaN
            const abandoned = existing?.outcome === 'received' && !(deps.now() - receivedAt <= STALE_RECEIVED_MS)
            if (!existing || (existing.outcome !== 'error' && !abandoned)) return { status: 200, outcome: 'duplicate' }
            await db.update(EVENTS_TABLE, match, { outcome: 'received', received_at: new Date(deps.now()).toISOString() })
        }
    } catch (e) {
        console.error('shopify-webhook: could not record event:', e instanceof Error ? e.message : 'unknown error')
        return { status: 500, outcome: 'error' }
    }

    try {
        const finish = async (outcome: string, values: Record<string, unknown> = {}): Promise<WebhookResult> => {
            await db.update(EVENTS_TABLE, match, { ...values, outcome })
            return { status: 200, outcome }
        }

        if (topic !== TOPIC) return await finish('ignored_topic')

        const p = parsePayload(req.rawBody)
        if (!p) return await finish('bad_payload')

        const details = {
            inventory_item_id: p.inventoryItemId,
            location_id: p.locationId,
            available: p.available,
            shopify_updated_at: p.updatedAt,
        }

        // Record what was received before acting on it.
        await db.update(EVENTS_TABLE, match, details)

        if (p.available === null) return await finish('untracked', details)
        if (p.locationId !== String(config.locationId)) return await finish('wrong_location', details)
        if (config.syncPaused) return await finish('paused', details)

        const result = await db.rpc<{ outcome?: unknown } | null>('apply_shopify_inventory_level', {
            p_inventory_item_id: p.inventoryItemId,
            p_available: p.available,
            p_shopify_updated_at: p.updatedAt,
            p_source: 'webhook',
        })
        const outcome = typeof result?.outcome === 'string' ? result.outcome : 'error'
        if (outcome === 'error') throw new Error('apply_shopify_inventory_level returned no outcome')
        return await finish(outcome, details)
    } catch (e) {
        console.error('shopify-webhook: processing failed:', e instanceof Error ? e.message : 'unknown error')
        try {
            await db.update(EVENTS_TABLE, match, { outcome: 'error' })
        } catch {
            // The 500 below makes Shopify retry; the row stays 'received', which a retry treats as a duplicate only
            // if it is not 'error'. Nothing more to do here.
        }
        return { status: 500, outcome: 'error' }
    }
}
