// Pure helpers for the Shopify sync admin page: the contract with the `shopify-sync-admin` edge function
// (action names, parameter types, one builder per call) and the shapes it returns.
// Nothing in here touches the network, the database or React. The page never builds a params object inline:
// every call goes through a builder below, and tests/shopify/adminPageContract.test.ts feeds each builder's
// output through the server's own validateAdminRequest.

// The shapes the server answers with come straight from the server's own types, so a change there fails the type check here.
import type { ReversalPreviewRow } from '../../supabase/functions/_shared/shopifySync/admin.ts';
import type { LinkPreview } from '../../supabase/functions/_shared/shopifySync/matching.ts';
import type { ReconcileResult, ReconcileRow } from '../../supabase/functions/_shared/shopifySync/reconcile.ts';
import type { ShopifyVariantRow } from '../../supabase/functions/_shared/shopifySync/types.ts';

export const ADMIN_FUNCTION_NAME = 'shopify-sync-admin';

/** Pilot size: the first enable is limited to this many items. */
export const PILOT_SIZE = 5;
/** The server accepts at most this many item ids per enable call. */
export const ENABLE_MAX_IDS = 600;
/** Acknowledging alerts takes at most this many ids per call. */
export const ACKNOWLEDGE_MAX_IDS = 200;
/** The server refuses reversal ranges longer than this. */
export const MAX_REVERSAL_SPAN_DAYS = 31;
/** The typed word that confirms a restore (exact, case-sensitive). */
export const RESTORE_CONFIRMATION = 'RESTORE';
/** Minutes to wait after pausing before a restore: a change that was mid-send must settle first. */
export const RESTORE_WAIT_MINUTES = 2;

export type OutboxResolution = 'delivered' | 'resend';

/** action -> the parameters the server accepts for it. */
export type AdminActionParams = {
    locations: { storeName: string };
    save_config: { storeName: string; locationId: string; locationName: string };
    link_preview: Record<string, never>;
    snapshot: Record<string, never>;
    link: { batchId: string; previewHash: string };
    enable_items: { itemIds: string[] };
    pause: { reason: string };
    resume_preview: Record<string, never>;
    resume_confirm: { previewHash: string };
    retry_outbox: { id: string };
    resolve_outbox: { id: string; resolution: OutboxResolution };
    void_outbox: { id: string; reason: string };
    status: Record<string, never>;
    reversal_preview: { from: string; to: string; itemId?: string };
    reversal_confirm: { ids: string[] };
    restore: { batchId: string; voidPending: boolean };
    acknowledge_alerts: { ids: string[] };
};
export type AdminAction = keyof AdminActionParams;

/** Every action name this module knows (the page uses all of them except `status`, which it reads through the status function). */
export const ADMIN_ACTION_NAMES = [
    'locations', 'save_config', 'link_preview', 'snapshot', 'link', 'enable_items', 'pause', 'resume_preview', 'resume_confirm',
    'retry_outbox', 'resolve_outbox', 'void_outbox', 'status', 'reversal_preview', 'reversal_confirm', 'restore', 'acknowledge_alerts',
] as const satisfies readonly AdminAction[];

// ---------------------------------------------------------------------------
// Server answers
// ---------------------------------------------------------------------------

export type ShopifyVariant = ShopifyVariantRow;
export type LinkPreviewData = LinkPreview;
export type PreviewItem = LinkPreview['ravenOnly'][number];
export type SkipReason = 'wrong_vendor' | 'not_linked' | 'untracked' | 'no_count' | 'already_enabled' | 'missing_in_shopify' | 'not_attempted' | 'pack_single_not_synced' | 'pack_unsupported';
/** The packs part of the `status` answer (the rest of the answer is the database's own). */
export type PackStatus = {
    packs: { itemId: string; sku: string; name: string; packSize: number; singleSku: string; singleTracked: boolean | null; quantity: number }[];
    unsupportedPacks: { itemId: string; sku: string; reason: string }[];
};
export type ReconcileRowData = ReconcileRow;
export type ResumeResult = ReconcileResult;
export type ReversalRow = ReversalPreviewRow;

export type AdminActionResult = {
    locations: { scopesOk: boolean; locations: { id: string; name: string }[] };
    save_config: { saved: boolean; storeName: string; locationId: string; locationName: string; syncPaused: boolean };
    link_preview: { preview: LinkPreviewData; csv: string; previewHash: string };
    snapshot: { batchId: string; items: number; levelsRecorded: number };
    link: { linked: number; linkedPacks?: number };
    enable_items: { enabled: string[]; skipped: { itemId: string; reason: string }[]; snapshotBatchId: string | null };
    pause: { paused: boolean };
    resume_preview: ResumeResult;
    resume_confirm: ResumeResult;
    retry_outbox: { retried: boolean };
    resolve_outbox: { resolved: boolean };
    void_outbox: { voided: boolean };
    status: unknown;
    reversal_preview: { rows: ReversalRow[]; truncated: boolean };
    reversal_confirm: { queued: number; failed: { id: string; reason: string }[] };
    restore: { restored: number; unvoided: number; voided: number; pre_restore_batch_id: string };
    acknowledge_alerts: { acknowledged: number };
};

export type RunResult<A extends AdminAction> = { data: AdminActionResult[A] | null; error: string | null };

// ---------------------------------------------------------------------------
// Params builders (one per call; the page uses nothing else)
// ---------------------------------------------------------------------------

/** Input the page can explain to the owner before anything is sent. */
export class AdminParamsError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AdminParamsError';
    }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const LOCATION_ID = /^(?:gid:\/\/shopify\/Location\/)?(\d{1,20})$/;

function requireUuid(value: unknown, what: string): string {
    if (typeof value !== 'string' || !UUID.test(value)) throw new AdminParamsError(`${what} is not valid. Refresh the page and try again.`);
    return value.toLowerCase();
}

function requireUuidList(value: unknown, what: string, max: number): string[] {
    if (!Array.isArray(value) || value.length < 1) throw new AdminParamsError(`Choose at least one ${what}.`);
    if (value.length > max) throw new AdminParamsError(`Choose at most ${max} at a time.`);
    const ids = value.map((v) => requireUuid(v, what));
    if (new Set(ids).size !== ids.length) throw new AdminParamsError(`The same ${what} is listed twice.`);
    return ids;
}

function requireReason(value: string, what: string): string {
    const text = value.trim();
    if (text.length < 1) throw new AdminParamsError(`Say ${what}.`);
    if (text.length > 200) throw new AdminParamsError('Keep the reason to 200 characters or fewer.');
    return text;
}

export function buildLocationsParams(storeInput: string): AdminActionParams['locations'] {
    const storeName = storeInput.trim();
    if (storeName === '') throw new AdminParamsError('Enter your Shopify store name.');
    // The server accepts a pasted address and reduces it to the store name.
    return { storeName };
}

export function buildSaveConfigParams(storeInput: string, location: { id: string; name: string } | null): AdminActionParams['save_config'] {
    const { storeName } = buildLocationsParams(storeInput);
    if (!location) throw new AdminParamsError('Choose a location.');
    const match = LOCATION_ID.exec(location.id);
    if (!match) throw new AdminParamsError('That location is not valid. Look up the locations again.');
    const locationName = location.name.trim();
    if (locationName.length < 1 || locationName.length > 200) throw new AdminParamsError('That location name is not valid.');
    return { storeName, locationId: match[1], locationName };
}

export const buildLinkPreviewParams = (): AdminActionParams['link_preview'] => ({});
export const buildSnapshotParams = (): AdminActionParams['snapshot'] => ({});
export const buildResumePreviewParams = (): AdminActionParams['resume_preview'] => ({});
/** The fingerprint the preview returned: the server applies only the corrections that preview showed. */
export function buildResumeConfirmParams(previewHash: string | null): AdminActionParams['resume_confirm'] {
    if (!previewHash || !SHA256_HEX.test(previewHash)) throw new AdminParamsError('Preview the corrections first.');
    return { previewHash };
}

export function buildLinkParams(batchId: string | null, previewHash: string | null): AdminActionParams['link'] {
    if (!batchId) throw new AdminParamsError('Save a recovery point first.');
    if (!previewHash || !SHA256_HEX.test(previewHash)) throw new AdminParamsError('Run the preview first.');
    return { batchId: requireUuid(batchId, 'The recovery point'), previewHash };
}

/** `pilot` limits the selection to PILOT_SIZE items. */
export function buildEnableItemsParams(itemIds: string[], mode: 'pilot' | 'batch'): AdminActionParams['enable_items'] {
    const max = mode === 'pilot' ? PILOT_SIZE : ENABLE_MAX_IDS;
    return { itemIds: requireUuidList(itemIds, 'item', max) };
}

/** The ids for the next enable call: the server takes up to ENABLE_MAX_IDS at once. */
export function nextEnableBatch(ids: string[]): { batch: string[]; remaining: number } {
    const batch = ids.slice(0, ENABLE_MAX_IDS);
    return { batch, remaining: ids.length - batch.length };
}

export function buildPauseParams(reason: string): AdminActionParams['pause'] {
    return { reason: requireReason(reason, 'why you are pausing') };
}

export function buildRetryParams(id: string): AdminActionParams['retry_outbox'] {
    return { id: requireUuid(id, 'The change') };
}

export function buildResolveParams(id: string, resolution: OutboxResolution): AdminActionParams['resolve_outbox'] {
    if (resolution !== 'delivered' && resolution !== 'resend') throw new AdminParamsError('Choose what to do with this change.');
    return { id: requireUuid(id, 'The change'), resolution };
}

export const DEFAULT_DISCARD_REASON = 'Discarded from the sync page';

export function buildVoidParams(id: string, reason: string): AdminActionParams['void_outbox'] {
    return { id: requireUuid(id, 'The change'), reason: requireReason(reason.trim() === '' ? DEFAULT_DISCARD_REASON : reason, 'why you are discarding it') };
}

/** `from` / `to` are what a date-time input holds (local time, `YYYY-MM-DDTHH:mm`) or any ISO date-time. */
export function buildReversalPreviewParams(from: string, to: string, itemId?: string | null): AdminActionParams['reversal_preview'] {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) throw new AdminParamsError('Enter a start and an end time.');
    if (fromMs >= toMs) throw new AdminParamsError('The start must be before the end.');
    if (toMs - fromMs > MAX_REVERSAL_SPAN_DAYS * 24 * 60 * 60 * 1000) {
        throw new AdminParamsError(`Choose a range of ${MAX_REVERSAL_SPAN_DAYS} days or fewer.`);
    }
    const params: AdminActionParams['reversal_preview'] = { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
    if (itemId) params.itemId = requireUuid(itemId, 'The item');
    return params;
}

/** The ids come from the preview the owner saw, never from a fresh lookup. */
export function buildReversalConfirmParams(previewedIds: string[]): AdminActionParams['reversal_confirm'] {
    return { ids: requireUuidList(previewedIds, 'change', 600) };
}

export function buildRestoreParams(batchId: string | null, voidPending: boolean, typed: string): AdminActionParams['restore'] {
    if (typed !== RESTORE_CONFIRMATION) throw new AdminParamsError(`Type ${RESTORE_CONFIRMATION} in capital letters to confirm.`);
    if (!batchId) throw new AdminParamsError('Choose a recovery point.');
    return { batchId: requireUuid(batchId, 'The recovery point'), voidPending: voidPending === true };
}

export function buildAcknowledgeParams(ids: string[]): AdminActionParams['acknowledge_alerts'] {
    return { ids: requireUuidList(ids, 'alert', ACKNOWLEDGE_MAX_IDS) };
}

// ---------------------------------------------------------------------------
// Example calls (used by the contract test: each goes through the server's validator)
// ---------------------------------------------------------------------------

const EXAMPLE_ID = '00000000-0000-4000-8000-000000000001';
const EXAMPLE_ID_2 = '00000000-0000-4000-8000-000000000002';

export const ADMIN_CALL_EXAMPLES: { action: AdminAction; exampleParams: Record<string, unknown> }[] = [
    { action: 'locations', exampleParams: buildLocationsParams('https://my-shop.myshopify.com/admin') },
    { action: 'save_config', exampleParams: buildSaveConfigParams('my-shop', { id: 'gid://shopify/Location/111', name: 'Shop' }) },
    { action: 'link_preview', exampleParams: buildLinkPreviewParams() },
    { action: 'snapshot', exampleParams: buildSnapshotParams() },
    { action: 'link', exampleParams: buildLinkParams(EXAMPLE_ID, 'a'.repeat(64)) },
    { action: 'enable_items', exampleParams: buildEnableItemsParams([EXAMPLE_ID, EXAMPLE_ID_2], 'pilot') },
    { action: 'enable_items', exampleParams: buildEnableItemsParams([EXAMPLE_ID], 'batch') },
    { action: 'pause', exampleParams: buildPauseParams('Checking counts') },
    { action: 'resume_preview', exampleParams: buildResumePreviewParams() },
    { action: 'resume_confirm', exampleParams: buildResumeConfirmParams('b'.repeat(64)) },
    { action: 'retry_outbox', exampleParams: buildRetryParams(EXAMPLE_ID) },
    { action: 'resolve_outbox', exampleParams: buildResolveParams(EXAMPLE_ID, 'delivered') },
    { action: 'resolve_outbox', exampleParams: buildResolveParams(EXAMPLE_ID, 'resend') },
    { action: 'void_outbox', exampleParams: buildVoidParams(EXAMPLE_ID, '') },
    { action: 'void_outbox', exampleParams: buildVoidParams(EXAMPLE_ID, 'Sold twice by mistake') },
    { action: 'reversal_preview', exampleParams: buildReversalPreviewParams('2026-12-01T09:00', '2026-12-02T09:00') },
    { action: 'reversal_preview', exampleParams: buildReversalPreviewParams('2026-12-01T09:00', '2026-12-02T09:00', EXAMPLE_ID) },
    { action: 'reversal_confirm', exampleParams: buildReversalConfirmParams([EXAMPLE_ID, EXAMPLE_ID_2]) },
    { action: 'restore', exampleParams: buildRestoreParams(EXAMPLE_ID, false, RESTORE_CONFIRMATION) },
    { action: 'restore', exampleParams: buildRestoreParams(EXAMPLE_ID, true, RESTORE_CONFIRMATION) },
    { action: 'acknowledge_alerts', exampleParams: buildAcknowledgeParams([EXAMPLE_ID, EXAMPLE_ID_2]) },
];

// ---------------------------------------------------------------------------
// Errors from the function call
// ---------------------------------------------------------------------------

export const UNREACHABLE_MESSAGE = 'Could not reach the sync service';

type ErrorLike = { name?: unknown; message?: unknown; context?: unknown };

/**
 * The text to show for a failed call. A reply from the server (`{ error }`) is shown verbatim; a call that never got
 * an answer, or got one from somewhere other than the sync function, is "Could not reach the sync service".
 */
export async function adminErrorMessage(error: unknown, fallback = 'Something went wrong. Try again.'): Promise<string> {
    if (typeof error === 'string') return error.trim() || fallback;
    if (!error || typeof error !== 'object') return fallback;
    const e = error as ErrorLike;
    if (e.name === 'FunctionsHttpError') {
        const res = e.context as { status?: number; json?: () => Promise<unknown> } | undefined;
        try {
            const body = res?.json ? await res.json() : null;
            const text = body && typeof body === 'object' ? (body as { error?: unknown }).error : null;
            if (typeof text === 'string' && text.trim() !== '') return text;
        } catch {
            // Not a JSON answer: fall through.
        }
        if (typeof res?.status === 'number' && res.status >= 400 && res.status < 500 && res.status !== 404) return `The request was refused (${res.status}).`;
        return UNREACHABLE_MESSAGE;
    }
    if (e.name === 'FunctionsFetchError' || e.name === 'FunctionsRelayError' || e.name === 'TypeError') return UNREACHABLE_MESSAGE;
    if (typeof e.message === 'string' && /failed to fetch|network|load failed/i.test(e.message)) return UNREACHABLE_MESSAGE;
    return typeof e.message === 'string' && e.message.trim() !== '' ? e.message : fallback;
}
