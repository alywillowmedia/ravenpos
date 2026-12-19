// The admin actions behind the setup / rollout screen: connect, preview links, snapshot, link,
// enable, pause, resume, repair, roll back. Plain TypeScript: the database, Shopify and the clock are injected.
// Every item read or write is limited to the configured (Alywillow) consignor.

import { emailAlert, type AlertDeps } from './alerts.ts';
import type { ShopifyClient } from './client.ts';
import { buildLinkPreview, linkPreviewCsv, type LinkPreview, type RavenItem } from './matching.ts';
import { bundlesFromVariants, ensureInventoryWebhook, PreviewOutOfDateError, runReconcile, type ReconcileDeps } from './reconcile.ts';
import { ALYWILLOW_CONSIGNOR_ID, ShopifyScopeError, STORE_NAME_PATTERN, SyncDbError, normalizeStoreName, type ShopifyVariantRow, type SyncConfig, type SyncDb } from './types.ts';

/** A failure the admin should see as is: `status` is the HTTP status (400 for bad input or a database message written for the admin). */
export class AdminActionError extends Error {
    readonly status: number;
    constructor(message: string, status = 400) {
        super(message);
        this.status = status;
    }
}

export type AdminDeps = {
    /** Service-role database. */
    db: SyncDb;
    /** Database acting as the calling admin (their JWT), built on demand: only for RPCs that check is_admin(), i.e. shopify_sync_status. */
    getUserDb: () => Pick<SyncDb, 'rpc'>;
    /** A Shopify client for the named store, credentials from the function environment. */
    createShopify: (storeName: string) => ShopifyClient;
    /** ReconcileDeps for a config that was read once (same factory as the reconcile entry point). */
    reconcileDeps: (config: SyncConfig) => ReconcileDeps;
    alerts: AlertDeps;
    now: () => number;
};

export const MAX_BODY_BYTES = 256 * 1024;
export const ADMIN_ACTIONS = [
    'locations',
    'save_config',
    'link_preview',
    'snapshot',
    'link',
    'enable_items',
    'pause',
    'resume_preview',
    'resume_confirm',
    'retry_outbox',
    'resolve_outbox',
    'void_outbox',
    'status',
    'reversal_preview',
    'reversal_confirm',
    'restore',
    'acknowledge_alerts',
] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

export const ENABLE_BUDGET_MS = 100_000;
const MAX_IDS = 600;
const MAX_ACK_IDS = 200;
const MAX_SPAN_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_REVERSAL_ROWS = 500;
const CHUNK = 100;
const RESOLUTIONS = ['delivered', 'resend'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCATION = /^(?:gid:\/\/shopify\/Location\/)?(\d{1,20})$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

/** Reads a request body as text, stopping as soon as it exceeds `maxBytes`. Returns null when it is too large. */
export async function readBodyLimited(
    body: ReadableStream<Uint8Array> | null,
    maxBytes: number = MAX_BODY_BYTES,
): Promise<string | null> {
    if (!body) return '';
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return null;
        }
        chunks.push(value);
    }
    const all = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
        all.set(c, at);
        at += c.byteLength;
    }
    return new TextDecoder().decode(all);
}

/** Parses the JSON body into `{ action, params }`; throws AdminActionError(400). */
export function parseAdminBody(text: string): { action: string; params: Record<string, unknown> } {
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        throw new AdminActionError('Invalid JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AdminActionError('Body must be a JSON object');
    const { action, ...params } = body as Record<string, unknown>;
    if (typeof action !== 'string') throw new AdminActionError('Unknown action');
    return { action, params };
}

// ---------------------------------------------------------------------------
// Validation (runs before any database or Shopify call)
// ---------------------------------------------------------------------------

function fail(message: string): never {
    throw new AdminActionError(message);
}

function uuid(params: Record<string, unknown>, key: string): string {
    const v = params[key];
    if (typeof v !== 'string' || !UUID.test(v)) fail(`${key} must be a UUID`);
    return v.toLowerCase();
}

function uuidList(params: Record<string, unknown>, key: string, maxIds = MAX_IDS): string[] {
    const v = params[key];
    if (!Array.isArray(v) || v.length < 1 || v.length > maxIds) fail(`${key} must list 1 to ${maxIds} ids`);
    const out = v.map((x) => {
        if (typeof x !== 'string' || !UUID.test(x)) fail(`${key} must contain only UUIDs`);
        return x.toLowerCase();
    });
    if (new Set(out).size !== out.length) fail(`${key} must not contain duplicates`);
    return out;
}

function reasonText(params: Record<string, unknown>): string {
    const v = params.reason;
    if (typeof v !== 'string') fail('reason is required');
    const t = v.trim();
    if (t.length < 1 || t.length > 200) fail('reason must be 1 to 200 characters');
    return t;
}

function storeNameOf(params: Record<string, unknown>): string {
    const raw = params.storeName;
    // A full store address pasted from the browser (scheme, host suffix, trailing slash) is accepted and reduced to the handle.
    const v = typeof raw === 'string' ? normalizeStoreName(raw) : null;
    if (v === null || !STORE_NAME_PATTERN.test(v)) fail('storeName must be a Shopify store handle (letters, digits and hyphens)');
    return v;
}

/** A Shopify location id as digits (the form shopify_config stores); a location gid is accepted and reduced to its digits. */
function locationIdOf(params: Record<string, unknown>): string {
    const v = params.locationId;
    const m = typeof v === 'string' ? LOCATION.exec(v) : null;
    if (!m) fail('locationId must be a Shopify location id');
    return m[1];
}

function isoDateTime(params: Record<string, unknown>, key: string): { text: string; ms: number } {
    const v = params[key];
    if (typeof v !== 'string' || !ISO_DATE_TIME.test(v)) fail(`${key} must be an ISO date-time`);
    const ms = Date.parse(v);
    if (Number.isNaN(ms)) fail(`${key} must be an ISO date-time`);
    return { text: new Date(ms).toISOString(), ms };
}

export type Parsed =
    | { action: 'locations'; storeName: string }
    | { action: 'save_config'; storeName: string; locationId: string; locationName: string }
    | { action: 'link_preview' | 'snapshot' | 'resume_preview' | 'status' }
    | { action: 'resume_confirm'; previewHash: string }
    | { action: 'link'; batchId: string; previewHash: string }
    | { action: 'enable_items'; itemIds: string[] }
    | { action: 'pause'; reason: string }
    | { action: 'retry_outbox'; id: string }
    | { action: 'resolve_outbox'; id: string; resolution: (typeof RESOLUTIONS)[number] }
    | { action: 'void_outbox'; id: string; reason: string }
    | { action: 'reversal_preview'; from: string; to: string; itemId: string | null }
    | { action: 'reversal_confirm'; ids: string[] }
    | { action: 'restore'; batchId: string; voidPending: boolean }
    | { action: 'acknowledge_alerts'; ids: string[] };

/** Validates the action and its params; throws AdminActionError(400) without touching the database or Shopify. */
export function validateAdminRequest(action: unknown, params: Record<string, unknown>): Parsed {
    if (typeof action !== 'string' || !(ADMIN_ACTIONS as readonly string[]).includes(action)) fail('Unknown action');
    switch (action as AdminAction) {
        case 'locations':
            return { action: 'locations', storeName: storeNameOf(params) };
        case 'save_config': {
            const name = params.locationName;
            if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 200) {
                fail('locationName must be 1 to 200 characters');
            }
            return { action: 'save_config', storeName: storeNameOf(params), locationId: locationIdOf(params), locationName: name.trim() };
        }
        case 'link_preview':
        case 'snapshot':
        case 'resume_preview':
        case 'status':
            return { action: action as 'link_preview' };
        case 'resume_confirm': {
            // The fingerprint the preview returned: the confirmed run applies only what that preview showed.
            const hash = params.previewHash;
            if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) fail('previewHash must be a SHA-256 hex string');
            return { action: 'resume_confirm', previewHash: hash };
        }
        case 'link': {
            const hash = params.previewHash;
            if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) fail('previewHash must be a SHA-256 hex string');
            return { action: 'link', batchId: uuid(params, 'batchId'), previewHash: hash };
        }
        case 'enable_items':
            return { action: 'enable_items', itemIds: uuidList(params, 'itemIds') };
        case 'pause':
            return { action: 'pause', reason: reasonText(params) };
        case 'retry_outbox':
            return { action: 'retry_outbox', id: uuid(params, 'id') };
        case 'resolve_outbox': {
            const r = params.resolution;
            if (typeof r !== 'string' || !(RESOLUTIONS as readonly string[]).includes(r)) fail('resolution must be delivered or resend');
            return { action: 'resolve_outbox', id: uuid(params, 'id'), resolution: r as (typeof RESOLUTIONS)[number] };
        }
        case 'void_outbox':
            return { action: 'void_outbox', id: uuid(params, 'id'), reason: reasonText(params) };
        case 'reversal_preview': {
            const from = isoDateTime(params, 'from');
            const to = isoDateTime(params, 'to');
            if (from.ms >= to.ms) fail('from must be before to');
            if (to.ms - from.ms > MAX_SPAN_MS) fail('The range may span at most 31 days');
            const itemId = params.itemId === undefined || params.itemId === null ? null : uuid(params, 'itemId');
            return { action: 'reversal_preview', from: from.text, to: to.text, itemId };
        }
        case 'reversal_confirm':
            return { action: 'reversal_confirm', ids: uuidList(params, 'ids') };
        case 'restore': {
            if (typeof params.voidPending !== 'boolean') fail('voidPending must be true or false');
            return { action: 'restore', batchId: uuid(params, 'batchId'), voidPending: params.voidPending };
        }
        case 'acknowledge_alerts':
            return { action: 'acknowledge_alerts', ids: uuidList(params, 'ids', MAX_ACK_IDS) };
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function chunks<T>(list: T[], size = CHUNK): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
}

async function requireConfig(deps: AdminDeps): Promise<SyncConfig> {
    const config = await deps.db.getConfig();
    if (!config) fail('Shopify is not configured yet');
    return config;
}

/** SHA-256 hex of the sorted `itemId:inventoryItemId` pairs of the matched set (Web Crypto: Deno and Node). */
export async function previewHashOf(matched: LinkPreview['matched']): Promise<string> {
    const lines = matched.map((m) => `${m.item.id}:${m.variant.inventoryItemId}`).sort();
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines.join('\n')));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

type ItemRow = { id: string; sku: string | null; name: string | null; quantity: number | null; shopify_inventory_item_id: string | null };

async function buildPreview(deps: AdminDeps, config: SyncConfig, shopify: ShopifyClient): Promise<LinkPreview> {
    const rows = await deps.db.select<ItemRow>('items', { eq: { consignor_id: config.consignorId } }, 'id, sku, name, quantity, shopify_inventory_item_id');
    const items: RavenItem[] = rows.map((r) => ({ id: r.id, sku: r.sku ?? '', name: r.name ?? '', quantity: Number(r.quantity ?? 0), shopifyInventoryItemId: r.shopify_inventory_item_id }));
    const variants = await shopify.listVariants(config.locationId);
    return buildLinkPreview(items, variants);
}

/** A database message written for the admin (RAISE EXCEPTION, SQLSTATE P0001) becomes a 400 with that message. */
function isAdminMessage(e: unknown): e is SyncDbError {
    return e instanceof SyncDbError && e.code === 'P0001';
}

/** The outbox row's item must belong to the configured consignor; otherwise it is reported as not found. */
async function requireOwnedOutboxRow(deps: AdminDeps, outboxId: string, allowDeletedItem = false): Promise<void> {
    const config = await requireConfig(deps);
    const row = await deps.db.selectOne<{ item_id: string | null }>('shopify_outbox', { id: outboxId }, 'id, item_id');
    if (!row) fail('Outbox row not found');
    // Outbox rows are only ever created for the configured vendor's items; one whose item was deleted stays cleanable.
    if (row.item_id === null && allowDeletedItem) return;
    const owned = row.item_id
        ? await deps.db.selectOne<{ id: string }>('items', { id: row.item_id, consignor_id: config.consignorId }, 'id')
        : null;
    if (!owned) fail('Outbox row not found');
}

/** One log line per request: the validated action, the user id, and for pause / void_outbox the validated reason. */
export function adminLogLine(req: Parsed, userId: string): string {
    const reason = req.action === 'pause' || req.action === 'void_outbox' ? ` reason=${JSON.stringify(req.reason)}` : '';
    return `shopify-sync-admin action=${req.action} user=${userId}${reason}`;
}

function dbMessage(e: SyncDbError): string {
    return e.detail ?? e.message;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function handleAdminAction(deps: AdminDeps, action: string, params: Record<string, unknown>): Promise<unknown> {
    const req = validateAdminRequest(action, params);
    try {
        return await dispatch(deps, req);
    } catch (e) {
        if (isAdminMessage(e)) throw new AdminActionError(dbMessage(e), 400);
        throw e;
    }
}

async function dispatch(deps: AdminDeps, req: Parsed): Promise<unknown> {
    switch (req.action) {
        case 'locations':
            return locations(deps, req.storeName);
        case 'save_config':
            return saveConfig(deps, req);
        case 'link_preview': {
            const config = await requireConfig(deps);
            const preview = await buildPreview(deps, config, deps.createShopify(config.storeName));
            return { preview, csv: linkPreviewCsv(preview), previewHash: await previewHashOf(preview.matched) };
        }
        case 'snapshot':
            return snapshot(deps);
        case 'link':
            return link(deps, req);
        case 'enable_items':
            return enableItems(deps, req.itemIds);
        case 'pause': {
            await deps.db.rpc('set_shopify_sync_paused', { p_paused: true, p_reason: req.reason });
            // The SQL function wrote the alert row; only the email is ours.
            await emailAlert(deps.alerts, 'sync_paused', { reason: req.reason });
            return { paused: true };
        }
        case 'resume_preview':
            return runReconcile(deps.reconcileDeps(await requireConfig(deps)), 'preview');
        case 'resume_confirm':
            try {
                return await runReconcile(deps.reconcileDeps(await requireConfig(deps)), 'confirmed', { previewHash: req.previewHash });
            } catch (e) {
                if (e instanceof PreviewOutOfDateError) throw new AdminActionError('Preview is out of date \u2014 preview again');
                throw e;
            }
        case 'retry_outbox':
            await requireOwnedOutboxRow(deps, req.id);
            await deps.db.rpc('retry_shopify_outbox', { p_id: req.id });
            return { retried: true };
        case 'resolve_outbox':
            await requireOwnedOutboxRow(deps, req.id, true);
            await deps.db.rpc('resolve_shopify_outbox', { p_id: req.id, p_resolution: req.resolution });
            return { resolved: true };
        case 'void_outbox':
            // void_shopify_outbox takes no reason; it is validated so the screen cannot skip it, and logged by the entry point.
            await requireOwnedOutboxRow(deps, req.id, true);
            await deps.db.rpc('void_shopify_outbox', { p_id: req.id });
            return { voided: true };
        case 'status': {
            const status = await deps.getUserDb().rpc<unknown>('shopify_sync_status');
            if (status === null || status === undefined) throw new Error('shopify_sync_status returned nothing');
            return withPacks(deps, status);
        }
        case 'reversal_preview':
            return reversalPreview(deps, req);
        case 'reversal_confirm':
            return reversalConfirm(deps, req.ids);
        case 'restore': {
            const result = await deps.db.rpc<unknown>('restore_shopify_sync_snapshot', {
                p_batch_id: req.batchId,
                p_void_pending: req.voidPending,
            });
            // Restore pauses the sync and writes the alert row in SQL; only the email is ours.
            await emailAlert(deps.alerts, 'sync_paused', { reason: 'Snapshot restored', batchId: req.batchId });
            return result;
        }
        case 'acknowledge_alerts':
            return acknowledgeAlerts(deps, req.ids);
    }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function locations(deps: AdminDeps, storeName: string) {
    const shopify = deps.createShopify(storeName);
    try {
        await shopify.assertScopes();
    } catch (e) {
        if (e instanceof ShopifyScopeError) return { scopesOk: false, locations: [] };
        throw e;
    }
    return { scopesOk: true, locations: await shopify.listLocations() };
}

async function saveConfig(deps: AdminDeps, req: { storeName: string; locationId: string; locationName: string }) {
    const existing = await deps.db.getConfig();
    // Accepted race: an enable_items running at the same moment can enable an item after the check below;
    // both are admin-only, deliberate actions, and the sync is left paused either way.
    const unchanged = existing !== null && existing.storeName === req.storeName && existing.locationId === req.locationId;
    if (!unchanged) {
        const enabled = await deps.db.selectOne<{ id: string }>(
            'items',
            { consignor_id: ALYWILLOW_CONSIGNOR_ID, sync_enabled: true },
            'id',
        );
        if (enabled) fail('Pause and roll back item sync before changing the store or location');
    }

    // The consignor is always the constant, never a param; the sync is always left paused.
    if (existing) {
        // A running sync is paused the normal way (alert row written in SQL, then the email), never silently.
        if (!existing.syncPaused) {
            await deps.db.rpc('set_shopify_sync_paused', { p_paused: true, p_reason: 'Configuration saved' });
            await emailAlert(deps.alerts, 'sync_paused', { reason: 'Configuration saved' });
        }
        // Update in place: one active row (unique index on is_active) and no window without a config.
        const values: Record<string, unknown> = {
            store_name: req.storeName,
            location_id: req.locationId,
            location_name: req.locationName,
            consignor_id: ALYWILLOW_CONSIGNOR_ID,
            sync_paused: true,
        };
        // A subscription belongs to the store it was made in.
        if (!unchanged) values.webhook_subscription_id = null;
        await deps.db.update('shopify_config', { is_active: true }, values);
    } else {
        await deps.db.insert('shopify_config', {
            store_name: req.storeName,
            location_id: req.locationId,
            location_name: req.locationName,
            consignor_id: ALYWILLOW_CONSIGNOR_ID,
            is_active: true,
            sync_paused: true,
            paused_reason: 'Configuration saved',
            paused_at: new Date(deps.now()).toISOString(),
        });
    }
    return { saved: true, storeName: req.storeName, locationId: req.locationId, locationName: req.locationName, syncPaused: true };
}

async function snapshot(deps: AdminDeps) {
    const config = await requireConfig(deps);
    // Works before anything is linked: the levels come from the barcode/SKU matches.
    const preview = await buildPreview(deps, config, deps.createShopify(config.storeName));
    const levels = preview.matched.map((m) => ({ item_id: m.item.id, available: m.variant.available }));
    const batchId = await deps.db.rpc<string>('snapshot_shopify_sync', { p_levels: levels });
    const rows = await deps.db.select<{ item_id: string }>('shopify_sync_snapshots', { eq: { batch_id: batchId } }, 'item_id');
    return { batchId, items: rows.length, levelsRecorded: levels.length };
}

async function link(deps: AdminDeps, req: { batchId: string; previewHash: string }) {
    const config = await requireConfig(deps);
    const batch = await deps.db.selectOne<{ batch_id: string }>('shopify_sync_snapshots', { batch_id: req.batchId }, 'batch_id');
    if (!batch) fail('Snapshot batch not found');

    const preview = await buildPreview(deps, config, deps.createShopify(config.storeName));
    if ((await previewHashOf(preview.matched)) !== req.previewHash) fail('Preview is out of date');
    // Bundle parents are linked like any other pair (with their own Shopify ids), unless already linked to that variant.
    const packLinks = preview.packs.filter((k) => k.item.shopifyInventoryItemId !== k.variant.inventoryItemId);
    if (preview.matched.length === 0 && packLinks.length === 0) fail('Nothing to link');

    const linked = await deps.db.rpc<number>('link_shopify_items', {
        p_batch_id: req.batchId,
        p_links: [...preview.matched, ...packLinks].map((m) => ({
            item_id: m.item.id,
            shopify_product_id: m.variant.productId,
            shopify_variant_id: m.variant.variantId,
            shopify_inventory_item_id: m.variant.inventoryItemId,
        })),
    });
    // `linked` is the database's count and includes the packs; `linkedPacks` says how many of the links were packs.
    return { linked, linkedPacks: packLinks.length };
}

type PackStatusRow = {
    id: string;
    sku: string | null;
    name: string | null;
    quantity: number | null;
    shopify_tracked: boolean | null;
    pack_of_item_id: string | null;
    pack_size: number | null;
    pack_unsupported_reason: string | null;
};

/** The status answer plus the Alywillow items that are packs (and the ones that cannot be), read from the pack columns of `items`. */
async function withPacks(deps: AdminDeps, status: unknown): Promise<unknown> {
    if (typeof status !== 'object' || status === null || Array.isArray(status)) return status;
    // The whole consignor is read once (as the link preview does): the singles are among these rows.
    const rows = await deps.db.select<PackStatusRow>(
        'items',
        { eq: { consignor_id: ALYWILLOW_CONSIGNOR_ID } },
        'id, sku, name, quantity, shopify_tracked, pack_of_item_id, pack_size, pack_unsupported_reason',
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const packRows = rows.filter((r) => r.pack_of_item_id != null);
    const packs = packRows.map((r) => {
        const single = byId.get(r.pack_of_item_id as string);
        return {
            itemId: r.id,
            sku: r.sku ?? '',
            name: r.name ?? '',
            packSize: Number(r.pack_size ?? 0),
            singleSku: single?.sku ?? '',
            singleTracked: single?.shopify_tracked ?? null,
            quantity: Number(r.quantity ?? 0),
        };
    });
    const unsupportedPacks = rows
        .filter((r) => r.pack_unsupported_reason != null)
        .map((r) => ({ itemId: r.id, sku: r.sku ?? '', reason: r.pack_unsupported_reason as string }));
    return { ...status, packs, unsupportedPacks };
}

type Skip = { itemId: string; reason: string };

/** Shopify holds a count for the item at the location, with the timestamp the database orders updates by. */
function canEnable(v: ShopifyVariantRow): v is ShopifyVariantRow & { available: number; levelUpdatedAt: string } {
    return v.available != null && v.levelUpdatedAt != null;
}

async function enableItems(deps: AdminDeps, itemIds: string[]) {
    // The 100 second budget covers everything: the webhook check, the location read, the snapshot and the enables.
    const started = deps.now();
    const config = await requireConfig(deps);
    const reconcileDeps = deps.reconcileDeps(config);

    // Without a webhook, Shopify-side changes would go unseen until the next reconcile: do not enable anything.
    let webhookFailed = false;
    await ensureInventoryWebhook(reconcileDeps, { force: true, onError: () => { webhookFailed = true; } });
    if (webhookFailed) {
        throw new AdminActionError('Could not set up the Shopify webhook, so nothing was enabled. Check the alerts and try again.', 502);
    }

    type Row = { id: string; shopify_inventory_item_id: string | null; sync_enabled: boolean | null };
    const found = new Map<string, Row>();
    for (const ids of chunks(itemIds)) {
        const rows = await deps.db.select<Row>(
            'items',
            { eq: { consignor_id: config.consignorId }, in: { id: ids } },
            'id, shopify_inventory_item_id, sync_enabled',
        );
        for (const r of rows) found.set(r.id, r);
    }

    const skipped: Skip[] = [];
    const ready: Row[] = [];
    for (const id of itemIds) {
        const row = found.get(id);
        if (!row) skipped.push({ itemId: id, reason: 'wrong_vendor' });
        else if (!row.shopify_inventory_item_id) skipped.push({ itemId: id, reason: 'not_linked' });
        else if (row.sync_enabled === true) skipped.push({ itemId: id, reason: 'already_enabled' });
        else ready.push(row);
    }

    const enabled: string[] = [];
    let snapshotBatchId: string | null = null;
    if (ready.length > 0) {
        // One Shopify read for the whole batch.
        const variants = await reconcileDeps.shopify.listVariants(config.locationId);
        const byInventoryItem = new Map(variants.map((v) => [v.inventoryItemId, v]));
        let outOfTime = deps.now() - started >= ENABLE_BUDGET_MS;

        // The singles that bundles in this batch draw from: RavenPOS items of this consignor linked to the component.
        const componentIds = [...new Set(ready.flatMap((row) => {
            const v = byInventoryItem.get(row.shopify_inventory_item_id as string);
            return v?.isBundle && v.pack ? [v.pack.componentInventoryItemId] : [];
        }))];
        const singleByInventoryItem = new Map<string, Row>();
        for (const ids of chunks(componentIds)) {
            const rows = await deps.db.select<Row>(
                'items',
                { eq: { consignor_id: config.consignorId }, in: { shopify_inventory_item_id: ids } },
                'id, shopify_inventory_item_id, sync_enabled',
            );
            for (const r of rows) if (r.shopify_inventory_item_id) singleByInventoryItem.set(r.shopify_inventory_item_id, r);
        }
        let packEnabled = false;

        if (!outOfTime) {
            // Whether Shopify tracks each item, recorded before any count is taken over: an item Shopify sells without
            // counting stays on the public pages even when its count is zero or below. If this fails, nothing is enabled
            // and no recovery point is left behind. The flag does nothing on an item that is not synced.
            const flags = ready.flatMap((row) => {
                const v = byInventoryItem.get(row.shopify_inventory_item_id as string);
                return v && canEnable(v) ? [{ inventory_item_id: v.inventoryItemId, tracked: v.tracked }] : [];
            });
            if (flags.length > 0) await deps.db.rpc('shopify_set_tracked_flags', { p_flags: flags });

            // Recovery point taken now with the levels just read, so a restore never goes back to a stale link-time snapshot.
            // If it cannot be taken, nothing is enabled (the error propagates).
            const levels = ready.flatMap((row) => {
                const v = byInventoryItem.get(row.shopify_inventory_item_id as string);
                return v && v.available != null ? [{ item_id: row.id, available: v.available }] : [];
            });
            // The point is created already labelled: one step, so it can never be listed as a setup point.
            const batch = await deps.db.rpc<string | null>('snapshot_shopify_sync', { p_levels: levels, p_note: 'pre-enable' });
            if (typeof batch !== 'string' || batch === '') throw new Error('snapshot_shopify_sync returned no batch id');
            snapshotBatchId = batch;
        }
        // Ordinary items first, bundles after (each group in request order): a pack listed before its single in the
        // same request then finds the single already enabled.
        const isBundleRow = (row: Row) => byInventoryItem.get(row.shopify_inventory_item_id as string)?.isBundle === true;
        const ordered = [...ready.filter((row) => !isBundleRow(row)), ...ready.filter(isBundleRow)];
        for (const row of ordered) {
            if (!outOfTime && deps.now() - started >= ENABLE_BUDGET_MS) outOfTime = true;
            if (outOfTime) {
                skipped.push({ itemId: row.id, reason: 'not_attempted' });
                continue;
            }
            const v = byInventoryItem.get(row.shopify_inventory_item_id as string);
            if (!v) {
                skipped.push({ itemId: row.id, reason: 'missing_in_shopify' });
                continue;
            }
            if (v.isBundle) {
                // A bundle has no count in Shopify: it starts at floor(single's count / pack size), and needs a synced single.
                if (!v.pack) {
                    skipped.push({ itemId: row.id, reason: 'pack_unsupported' });
                    continue;
                }
                const single = singleByInventoryItem.get(v.pack.componentInventoryItemId);
                if (!single || !(single.sync_enabled === true || enabled.includes(single.id))) {
                    skipped.push({ itemId: row.id, reason: 'pack_single_not_synced' });
                    continue;
                }
                const sv = byInventoryItem.get(v.pack.componentInventoryItemId);
                if (!sv || !canEnable(sv)) {
                    skipped.push({ itemId: row.id, reason: 'no_count' });
                    continue;
                }
                try {
                    const res = await deps.db.rpc<{ outcome?: string; sync_enabled?: boolean } | null>('enable_shopify_item_sync', {
                        p_item_id: row.id,
                        p_available: Math.floor(sv.available / v.pack.quantity),
                        p_shopify_updated_at: sv.levelUpdatedAt,
                    });
                    if (res?.sync_enabled === true) {
                        enabled.push(row.id);
                        packEnabled = true;
                    } else skipped.push({ itemId: row.id, reason: res?.outcome ?? 'not_enabled' });
                } catch (e) {
                    if (!isAdminMessage(e)) throw e;
                    skipped.push({ itemId: row.id, reason: dbMessage(e) });
                }
                continue;
            }
            // Tracked in Shopify or not, an item with a count is enabled; without a count (or its timestamp) it cannot be.
            if (!canEnable(v)) {
                skipped.push({ itemId: row.id, reason: 'no_count' });
                continue;
            }
            try {
                const res = await deps.db.rpc<{ outcome?: string; sync_enabled?: boolean } | null>('enable_shopify_item_sync', {
                    p_item_id: row.id,
                    p_available: v.available,
                    p_shopify_updated_at: v.levelUpdatedAt,
                });
                if (res?.sync_enabled === true) enabled.push(row.id);
                else skipped.push({ itemId: row.id, reason: res?.outcome ?? 'not_enabled' });
            } catch (e) {
                if (!isAdminMessage(e)) throw e;
                skipped.push({ itemId: row.id, reason: dbMessage(e) });
            }
        }
        // Once, after every enable: brings the pack details of all bundles in line with Shopify.
        if (packEnabled) {
            await deps.db.rpc('shopify_sync_packs', { p_bundles: bundlesFromVariants(variants), p_dry_run: false });
        }
    }
    return { enabled, skipped, snapshotBatchId };
}

type SentRow = { id: string; item_id: string | null; delta: number; sent_at: string; reason: string | null };

export type ReversalPreviewRow = { id: string; itemId: string; sku: string; name: string; delta: number; sentAt: string; reason: string | null; syncEnabled: boolean };

async function reversalPreview(deps: AdminDeps, req: { from: string; to: string; itemId: string | null }) {
    const config = await requireConfig(deps);
    const items = await deps.db.select<{ id: string; sku: string | null; name: string | null; sync_enabled: boolean | null }>(
        'items',
        { eq: req.itemId ? { consignor_id: config.consignorId, id: req.itemId } : { consignor_id: config.consignorId } },
        'id, sku, name, sync_enabled',
    );
    const itemById = new Map(items.map((i) => [i.id, i]));

    const sent: SentRow[] = [];
    for (const ids of chunks(items.map((i) => i.id))) {
        sent.push(
            ...(await deps.db.select<SentRow>(
                'shopify_outbox',
                { eq: { status: 'sent' }, in: { item_id: ids }, gte: { sent_at: req.from }, lt: { sent_at: req.to } },
                'id, item_id, delta, sent_at, reason',
            )),
        );
    }
    sent.sort((a, b) => (a.sent_at < b.sent_at ? -1 : a.sent_at > b.sent_at ? 1 : a.id < b.id ? -1 : 1));

    // A row counts as reversed when a non-voided row points at it: the rule queue_shopify_reversal uses.
    const rows: ReversalPreviewRow[] = [];
    let truncated = false;
    for (const block of chunks(sent)) {
        const reversals = await deps.db.select<{ reverses_outbox_id: string; status: string }>(
            'shopify_outbox',
            { in: { reverses_outbox_id: block.map((r) => r.id) } },
            'id, reverses_outbox_id, status',
        );
        const reversed = new Set(reversals.filter((r) => r.status !== 'voided').map((r) => r.reverses_outbox_id));
        for (const r of block) {
            if (reversed.has(r.id) || r.item_id === null) continue;
            if (rows.length === MAX_REVERSAL_ROWS) {
                truncated = true;
                break;
            }
            const item = itemById.get(r.item_id);
            rows.push({ id: r.id, itemId: r.item_id, sku: item?.sku ?? '', name: item?.name ?? '', delta: r.delta, sentAt: r.sent_at, reason: r.reason, syncEnabled: item?.sync_enabled === true });
        }
        if (truncated) break;
    }
    return { rows, truncated };
}

async function reversalConfirm(deps: AdminDeps, ids: string[]) {
    const config = await requireConfig(deps);
    const failed: { id: string; reason: string }[] = [];
    let queued = 0;

    // Only changes of the configured vendor's items may be reversed.
    const rows = new Map<string, string | null>();
    for (const block of chunks(ids)) {
        for (const r of await deps.db.select<{ id: string; item_id: string | null }>('shopify_outbox', { in: { id: block } }, 'id, item_id')) {
            rows.set(r.id, r.item_id);
        }
    }
    const owned = new Set<string>();
    const itemIds = [...new Set([...rows.values()].filter((v): v is string => v !== null))];
    for (const block of chunks(itemIds)) {
        for (const i of await deps.db.select<{ id: string }>('items', { eq: { consignor_id: config.consignorId }, in: { id: block } }, 'id')) {
            owned.add(i.id);
        }
    }

    for (const id of ids) {
        const itemId = rows.get(id);
        if (itemId === undefined) {
            failed.push({ id, reason: 'Change not found' });
            continue;
        }
        if (itemId === null || !owned.has(itemId)) {
            failed.push({ id, reason: 'Not a change of the configured vendor' });
            continue;
        }
        try {
            const n = await deps.db.rpc<number>('queue_shopify_reversal', { p_outbox_ids: [id] });
            if (n > 0) queued += n;
            else failed.push({ id, reason: 'Not sent, or already reversed' });
        } catch (e) {
            if (isAdminMessage(e)) {
                failed.push({ id, reason: dbMessage(e) });
            } else {
                console.error('reversal failed for one change:', e instanceof Error ? e.message : 'unknown error');
                failed.push({ id, reason: 'unexpected error' });
            }
        }
    }
    return { queued, failed };
}

/** Marks open alerts as seen. Changes nothing else: it does not resume the sync or clear a pause. */
async function acknowledgeAlerts(deps: AdminDeps, ids: string[]) {
    const open: string[] = [];
    for (const block of chunks(ids)) {
        const rows = await deps.db.select<{ id: string; acknowledged_at: string | null }>(
            'shopify_sync_alerts',
            { in: { id: block } },
            'id, acknowledged_at',
        );
        for (const r of rows) if (r.acknowledged_at === null) open.push(r.id);
    }
    const stamp = new Date(deps.now()).toISOString();
    // Each update also requires acknowledged_at to be still empty, so a row acknowledged in between keeps its first time.
    for (const id of open) await deps.db.update('shopify_sync_alerts', { id, acknowledged_at: null }, { acknowledged_at: stamp });
    return { acknowledged: open.length };
}
