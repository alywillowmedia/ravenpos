// Pure view logic for the Shopify sync page: the status shape, which rollout stage is available, plain-words labels,
// safe Shopify links, the spreadsheet download, and which queue buttons are allowed. No React, no network.

import { RESTORE_WAIT_MINUTES, type LinkPreviewData, type ReversalRow } from './shopifySyncAdmin';
import { plainServerText } from './shopifySyncText';

// ---------------------------------------------------------------------------
// Status (the shopify_sync_status() answer)
// ---------------------------------------------------------------------------

export type QueueCounts = { pending: number; sending: number; sent: number; failed: number; needs_review: number; voided: number };

export type SyncStatus = {
    config: {
        store_name: string;
        location_name: string;
        sync_paused: boolean;
        paused_reason: string | null;
        paused_at: string | null;
    } | null;
    linked: number;
    enabled: number;
    outbox: QueueCounts;
    last_push_at: string | null;
    last_webhook_at: string | null;
    /** The last time a check against Shopify CORRECTED a count (it is read from the activity log). */
    last_reconcile_at: string | null;
    /** The last time a check against Shopify completed (whether or not it corrected anything). */
    last_reconcile_run_at: string | null;
    stranded: number;
    open_alerts: number;
};

const num = (v: unknown): number => {
    const n = typeof v === 'string' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Reads the status function's JSON; null when it is not an object (for example a caller who is not an admin). */
export function parseStatus(raw: unknown): SyncStatus | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const c = r.config && typeof r.config === 'object' ? (r.config as Record<string, unknown>) : null;
    const o = (r.outbox && typeof r.outbox === 'object' ? r.outbox : {}) as Record<string, unknown>;
    return {
        config: c
            ? {
                  store_name: str(c.store_name) ?? '',
                  location_name: str(c.location_name) ?? '',
                  // A missing flag is treated as paused: the safe reading.
                  sync_paused: c.sync_paused !== false,
                  paused_reason: str(c.paused_reason),
                  paused_at: str(c.paused_at),
              }
            : null,
        linked: num(r.linked),
        enabled: num(r.enabled),
        outbox: {
            pending: num(o.pending),
            sending: num(o.sending),
            sent: num(o.sent),
            failed: num(o.failed),
            needs_review: num(o.needs_review),
            voided: num(o.voided),
        },
        last_push_at: str(r.last_push_at),
        last_webhook_at: str(r.last_webhook_at),
        last_reconcile_at: str(r.last_reconcile_at),
        last_reconcile_run_at: str(r.last_reconcile_run_at),
        stranded: num(r.stranded),
        open_alerts: num(r.open_alerts),
    };
}

// ---------------------------------------------------------------------------
// Rollout stages
// ---------------------------------------------------------------------------

export type StageId = 'connect' | 'preview' | 'snapshot' | 'link' | 'pilot' | 'resume' | 'rest';
export type StageState = 'done' | 'current' | 'locked';
export type Stage = { id: StageId; title: string; state: StageState; reason: string; syncNote: string };

/** What only this browser tab knows. Everything else comes from the server. */
export type LocalRolloutState = {
    /** A link preview has been loaded in this tab (the link step needs its fingerprint). */
    previewLoaded: boolean;
    /** Recovery points that exist on the server (from the snapshot table). */
    snapshotCount: number;
};

export const STAGE_TITLES: Record<StageId, string> = {
    connect: 'Connect your store',
    preview: 'Preview the link',
    snapshot: 'Save a recovery point',
    link: 'Link items',
    pilot: 'Enable a pilot',
    resume: 'Resume sync',
    rest: 'Enable the rest',
};

export function rolloutStages(status: SyncStatus | null, local: LocalRolloutState): Stage[] {
    const hasConfig = status?.config != null;
    const paused = status?.config?.sync_paused !== false;
    const linked = status?.linked ?? 0;
    const enabled = status?.enabled ?? 0;
    const syncNote = !hasConfig
        ? 'Sync is not set up yet.'
        : paused
          ? 'Sync is paused: nothing is sent to or received from Shopify.'
          : 'Sync is running.';

    const make = (id: StageId, state: StageState, reason: string): Stage => ({ id, title: STAGE_TITLES[id], state, reason, syncNote });
    const noStore = 'Connect your store first.';

    const stages: Stage[] = [];
    stages.push(hasConfig ? make('connect', 'done', 'Store and location saved.') : make('connect', 'current', 'Enter your store name and choose a location.'));

    stages.push(
        !hasConfig
            ? make('preview', 'locked', noStore)
            : linked > 0
              ? make('preview', 'done', 'Items are linked.')
              : make('preview', 'current', 'Compare RavenPOS items with Shopify products. Nothing changes.'),
    );

    stages.push(
        !hasConfig
            ? make('snapshot', 'locked', noStore)
            : local.snapshotCount > 0
              ? make('snapshot', 'done', 'A recovery point is saved.')
              : make('snapshot', 'current', 'Save today’s counts so you can go back.'),
    );

    stages.push(
        !hasConfig
            ? make('link', 'locked', noStore)
            : linked > 0
              ? make('link', 'done', `${linked} items are linked.`)
              : local.snapshotCount === 0
                ? make('link', 'locked', 'Save a recovery point first.')
                : !local.previewLoaded
                  ? make('link', 'locked', 'Run the preview first.')
                  : make('link', 'current', 'Link the matched items.'),
    );

    stages.push(
        linked === 0
            ? make('pilot', 'locked', 'Link items first.')
            : enabled > 0
              ? make('pilot', 'done', `${enabled} items have sync on.`)
              : make('pilot', 'current', `Turn sync on for up to 5 items to try it.`),
    );

    stages.push(
        enabled === 0
            ? make('resume', 'locked', 'Enable the pilot items first.')
            : paused
              ? make('resume', 'current', 'Sync does nothing while paused. Resume sync to start sending and receiving changes.')
              : make('resume', 'done', 'Sync is running.'),
    );

    // "Done" is decided first, so a fully rolled-out store that is paused still shows Done.
    const neverRan = !status?.last_push_at && !status?.last_webhook_at && !status?.last_reconcile_run_at;
    const pausedReason = status?.config?.paused_reason ? plainServerText(status.config.paused_reason) : null;
    stages.push(
        enabled === 0
            ? make('rest', 'locked', 'Enable the pilot items first.')
            : linked > 0 && enabled >= linked
              ? make('rest', 'done', 'Every linked item has sync on.')
              : paused
                ? make(
                      'rest',
                      'locked',
                      neverRan
                          ? 'The pilot items are enabled. Resume sync and watch them first.'
                          : `Sync is paused${pausedReason ? ` (${pausedReason})` : ''}. Resolve that and resume before enabling more.`,
                  )
                : make('rest', 'current', `Turn sync on for the other ${linked - enabled} linked items.`),
    );

    return stages;
}

/** The first stage still to do (the one the owner should look at next); null when everything is done. */
export function nextStage(stages: Stage[]): Stage | null {
    return stages.find((s) => s.state === 'current') ?? null;
}

// ---------------------------------------------------------------------------
// Plain-words labels
// ---------------------------------------------------------------------------

const SKIP_WORDS: Record<string, string> = {
    wrong_vendor: 'Not one of the synced vendor’s items',
    not_linked: 'Not linked to a Shopify product',
    // Sent by the first deployed sync function, which skipped products Shopify does not track.
    untracked: 'Shopify is not tracking inventory for this product',
    no_count: 'Shopify holds no count for this product at the chosen location',
    already_enabled: 'Sync was already on',
    missing_in_shopify: 'Not found in Shopify at the chosen location',
    not_attempted: 'Not tried yet: the call ran out of time',
    deferred: 'Waiting for an earlier change to finish',
    stale: 'Shopify’s count was older than RavenPOS’s record',
};

/** A skip reason as a sentence. Reasons from the database (already written for people) come back unchanged. */
export function skipReasonText(reason: string): string {
    return SKIP_WORDS[reason] ?? reason;
}

const STOP_WORDS: Record<string, string> = {
    paused: 'Sync is paused, so nothing was applied.',
    no_config: 'Shopify is not set up yet.',
    scope: 'Shopify has not given RavenPOS the access it needs. Ask your developer to check the app permissions.',
    all_missing: 'Every linked item looked missing in Shopify, which usually means the wrong store or location. Nothing was changed.',
};
export function stopReasonText(reason: string | null): string | null {
    return reason ? (STOP_WORDS[reason] ?? reason) : null;
}

const ALERT_WORDS: Record<string, string> = {
    sync_paused: 'Sync was paused',
    outbox_failed: 'A change could not be delivered to Shopify',
    outbox_needs_review: 'A change needs your review',
    webhook_recreated: 'The Shopify notification connection was set up again',
    scope_check_failed: 'Shopify access needs attention',
    variant_missing: 'Linked products were not found in Shopify',
    reconcile_failed: 'Checking counts against Shopify failed',
    sync_stalled: 'Changes are not reaching Shopify',
};
export function alertKindText(kind: string): string {
    return ALERT_WORDS[kind] ?? kind.replace(/_/g, ' ');
}

/** The short plain-words facts of an alert's detail (reason, counts). */
export function alertDetailLines(detail: unknown): string[] {
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return [];
    const d = detail as Record<string, unknown>;
    const lines: string[] = [];
    if (typeof d.reason === 'string' && d.reason !== '') lines.push(plainServerText(d.reason));
    if (typeof d.error === 'string' && d.error !== '') lines.push(plainServerText(d.error));
    if (typeof d.firstError === 'string' && d.firstError !== '') lines.push(plainServerText(d.firstError));
    if (typeof d.total === 'number') lines.push(`${d.total} products`);
    if (typeof d.mismatched === 'number') lines.push(`${d.mismatched} items did not match`);
    if (typeof d.hint === 'string' && d.hint !== '') lines.push(d.hint);
    return lines;
}

export type SnapshotKind = 'setup' | 'pre_enable' | 'pre_restore' | 'other';

/** What a recovery point is, in words. */
export function snapshotKindText(kind: string): string {
    switch (kind) {
        case 'setup':
            return 'Saved from the setup steps';
        case 'pre_enable':
            return 'Saved automatically before enabling items';
        case 'pre_restore':
            return 'Saved automatically before a restore';
        default:
            return 'Saved recovery point';
    }
}

// The directions the sync functions write (apply_shopify_inventory_level, restore_shopify_sync_snapshot) and the older import ones.
const LOG_DIRECTION_WORDS: Record<string, string> = {
    webhook_from_shopify: 'Received from Shopify',
    push_to_shopify: 'Sent to Shopify',
    reconcile: 'Corrected by a check against Shopify',
    enable: 'Sync turned on',
    restore: 'Restored from a recovery point',
    import: 'Imported from Shopify',
    force_sync_from_shopify: 'Copied from Shopify',
};
export function logDirectionText(direction: string): string {
    if (LOG_DIRECTION_WORDS[direction]) return LOG_DIRECTION_WORDS[direction];
    const words = plainServerText(direction.replace(/_/g, ' ')).trim();
    return words === '' ? 'Count changed' : words.charAt(0).toUpperCase() + words.slice(1);
}

// ---------------------------------------------------------------------------
// Queue buttons
// ---------------------------------------------------------------------------

export type QueueRowState = { status: string; had_unknown_outcome?: boolean | null; /** True only for a waiting change the server listed as stranded. */ stranded?: boolean };
export type QueueButtons = {
    retry: { enabled: boolean; reason: string };
    resolve: { enabled: boolean; reason: string };
    discard: { enabled: boolean; reason: string };
};

/** A change the owner has to check in Shopify before choosing: it needs review, or it failed and may have gone through. */
export function needsShopifyCheck(row: QueueRowState): boolean {
    return row.status === 'needs_review' || (row.status === 'failed' && row.had_unknown_outcome === true);
}

/** Which buttons a queue row may use: exactly the statuses the server accepts for each action. */
export function queueButtons(row: QueueRowState): QueueButtons {
    const failed = row.status === 'failed';
    const check = needsShopifyCheck(row);
    return {
        retry: failed
            ? row.had_unknown_outcome
                ? { enabled: false, reason: 'Shopify may already have received this change, so it cannot be tried again. Check its inventory history in Shopify, then mark it delivered or resend it.' }
                : { enabled: true, reason: '' }
            : { enabled: false, reason: 'Only a failed change can be tried again.' },
        resolve: check ? { enabled: true, reason: '' } : { enabled: false, reason: 'Only a change that needs review can be marked.' },
        // A waiting change can be discarded only when the server listed it as stranded; a healthy one never can.
        discard:
            failed || row.status === 'needs_review' || (row.status === 'pending' && row.stranded === true)
                ? { enabled: true, reason: '' }
                : { enabled: false, reason: 'Only a change that needs attention can be discarded.' },
    };
}

/** Why the server will never send a waiting change, in words (the server's `cause`). */
export function strandedCauseText(cause: string): string {
    switch (cause) {
        case 'item_gone':
            return 'The item no longer exists, so this change will never be sent.';
        case 'sync_off':
            return 'The item has sync turned off, so this change will never be sent.';
        case 'linked_elsewhere':
            return 'The item is now linked to a different Shopify item than this change was made for, so it will never be sent.';
        case 'other_vendor':
            return 'The item belongs to another vendor, so this change will never be sent.';
        case 'not_configured':
            return 'Shopify is not connected, so this change will never be sent.';
        default:
            return 'This change will never be sent.';
    }
}

/** A notice when a list was cut at its limit (the list is full, so there may be more); null otherwise. */
export function listCapNotice(count: number, limit: number, what: string): string | null {
    return count >= limit ? `Only the newest ${limit} ${what} are shown. Resolve some to see the rest.` : null;
}

export function formatChange(amount: number): string {
    return amount > 0 ? `+${amount}` : String(amount);
}

/** The reference shown for a change that needs review. */
export function outboxReference(id: string): string {
    return `gid://ravenpos/ShopifyOutbox/${id}`;
}

// ---------------------------------------------------------------------------
// Undo gating
// ---------------------------------------------------------------------------

export type UndoGate = { allowed: boolean; reason: string; waitUntil: string | null };

/** A restore needs the sync paused for at least RESTORE_WAIT_MINUTES, so a change mid-send can settle. */
export function restoreGate(status: SyncStatus | null, nowMs: number): UndoGate {
    if (!status?.config) return { allowed: false, reason: 'Shopify is not set up yet.', waitUntil: null };
    if (!status.config.sync_paused) {
        return { allowed: false, reason: 'Pause sync first. Restoring is only available while sync is paused.', waitUntil: null };
    }
    const pausedAt = status.config.paused_at ? Date.parse(status.config.paused_at) : NaN;
    if (!Number.isNaN(pausedAt)) {
        const readyAt = pausedAt + RESTORE_WAIT_MINUTES * 60_000;
        if (nowMs < readyAt) {
            return {
                allowed: false,
                reason: `Wait ${RESTORE_WAIT_MINUTES} minutes after pausing so changes in progress can finish.`,
                waitUntil: new Date(readyAt).toISOString(),
            };
        }
    }
    return { allowed: true, reason: '', waitUntil: null };
}

// ---------------------------------------------------------------------------
// Links to Shopify admin
// ---------------------------------------------------------------------------

const STORE_HANDLE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const PRODUCT_ID = /^(?:gid:\/\/shopify\/Product\/)?(\d{1,20})$/;

/** The Shopify admin page of a product, or null when the store name or product id is not plain and valid. */
export function shopifyProductUrl(storeName: string | null | undefined, productId: string | null | undefined): string | null {
    if (typeof storeName !== 'string' || !STORE_HANDLE.test(storeName)) return null;
    const match = typeof productId === 'string' ? PRODUCT_ID.exec(productId) : null;
    if (!match) return null;
    return `https://${storeName}.myshopify.com/admin/products/${match[1]}`;
}

// ---------------------------------------------------------------------------
// Spreadsheet download of the link preview
// ---------------------------------------------------------------------------

const APOSTROPHE = String.fromCharCode(39);
const QUOTE = String.fromCharCode(34);

/** A cell safe to open in a spreadsheet: formula starters are defused with a leading apostrophe, quotes are escaped. */
export function csvCell(value: string | number | null | undefined): string {
    const raw = value === null || value === undefined ? '' : String(value);
    // Also when only spaces come before the formula character: spreadsheets skip them.
    const defused = /^(?:[\t\r]|\s*[=+\-@])/.test(raw) ? APOSTROPHE + raw : raw;
    if (!/[\u0022,\r\n]/.test(defused)) return defused;
    return QUOTE + defused.split(QUOTE).join(QUOTE + QUOTE) + QUOTE;
}

export const LINK_PREVIEW_CSV_HEADER = ['group', 'sku', 'barcode', 'name', 'ravenpos_count', 'shopify_count', 'shopify_name', 'matched_by'] as const;

/** True when a matched variant was found through its Shopify SKU (its barcode is blank), which deserves a second look. */
export function matchedBySku(v: { barcode: string | null }): boolean {
    return (v.barcode ?? '').trim() === '';
}

export function linkPreviewCsv(p: LinkPreviewData): string {
    const lines: string[] = [LINK_PREVIEW_CSV_HEADER.join(',')];
    const add = (
        group: string,
        item: { sku: string; name: string; quantity: number } | null,
        v: { sku: string | null; barcode: string | null; title: string; available: number | null } | null,
        matchedBy = '',
    ) => {
        lines.push(
            [
                csvCell(group),
                csvCell(item ? item.sku : (v?.sku ?? '')),
                csvCell(v?.barcode ?? ''),
                csvCell(item ? item.name : (v?.title ?? '')),
                csvCell(item ? item.quantity : ''),
                csvCell(v && v.available !== null ? v.available : ''),
                csvCell(v?.title ?? ''),
                csvCell(matchedBy),
            ].join(','),
        );
    };
    // A match Shopify does not track still links and takes Shopify's stored count; it is marked so it can be reviewed.
    for (const m of p.matched) {
        add(m.variant.tracked ? 'Matched' : 'Matched (not tracked in Shopify)', m.item, m.variant, matchedBySku(m.variant) ? 'Shopify SKU' : 'barcode');
    }
    for (const i of p.ravenOnly) add('Only in RavenPOS', i, null);
    for (const v of p.shopifyOnly) add('Only in Shopify', null, v);
    for (const d of p.duplicateBarcodes) for (const v of d.variants) add('Duplicate barcode', d.item, v);
    for (const u of p.untracked) add('No count in Shopify', u.item, u.variant);
    return lines.join('\n');
}

/** The line under the Matched heading: what will happen, and which matches deserve a second look. */
export function matchedHelp(c: { matchedNotTracked: number; matchedBySku: number }): string {
    const parts = ["Will be linked and take Shopify's count"];
    if (c.matchedNotTracked > 0) {
        parts.push(`${c.matchedNotTracked} not tracked in Shopify: they take the count Shopify has stored and stay on the public pages even at zero or below`);
    }
    if (c.matchedBySku > 0) {
        parts.push(`${c.matchedBySku} matched by Shopify SKU because the barcode is blank: check the Shopify name shown beside each`);
    }
    return parts.join('. ');
}

export function linkPreviewCounts(p: LinkPreviewData) {
    return {
        matched: p.matched.length,
        /** Of the matched: products Shopify sells without counting. They link like the rest. */
        matchedNotTracked: p.matched.filter((m) => !m.variant.tracked).length,
        /** Of the matched: found through the Shopify SKU because the barcode is blank. */
        matchedBySku: p.matched.filter((m) => matchedBySku(m.variant)).length,
        ravenOnly: p.ravenOnly.length,
        shopifyOnly: p.shopifyOnly.length,
        duplicateBarcodes: p.duplicateBarcodes.length,
        untracked: p.untracked.length,
    };
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

/** A date and time for people ("Dec 10, 2026, 2:05 PM"); a dash when there is none or it is not a date. */
export function formatWhen(iso: string | null | undefined): string {
    if (!iso) return '\u2014';
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return '\u2014';
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
}

/** The newest recovery point saved from the setup steps (not one made automatically before an enable or a restore). */
export function latestSetupSnapshot<T extends { kind: string; createdAt: string }>(batches: T[]): T | null {
    return [...batches].filter((b) => b.kind === 'setup').sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] ?? null;
}

/** When a running sync last had a completed check against Shopify: more than this long ago is worth a warning. */
export const CHECK_STALE_MINUTES = 45;

/** True when sync is running but the checks against Shopify look stopped (never done, or too long ago). */
export function checksMayHaveStopped(status: SyncStatus | null, nowMs: number): boolean {
    if (!status?.config || status.config.sync_paused) return false;
    if (!status.last_reconcile_run_at) return true;
    const last = Date.parse(status.last_reconcile_run_at);
    return Number.isNaN(last) || nowMs - last > CHECK_STALE_MINUTES * 60_000;
}

/**
 * The admin-wide banner: at least one item has sync on, sync is not paused, and the scheduled checks look stopped
 * (checksMayHaveStopped). It catches what no alert can: the scheduled jobs not running at all.
 */
export function showSyncStoppedBanner(status: SyncStatus | null, nowMs: number): boolean {
    return !!status && status.enabled > 0 && checksMayHaveStopped(status, nowMs);
}

/** How often the admin-wide banner reads the status (never more often). */
export const SYNC_BANNER_REFRESH_MS = 5 * 60_000;

export const SYNC_STOPPED_BANNER_TEXT = 'Shopify sync may have stopped.';
export const SYNC_STOPPED_BANNER_LINK = 'Open Shopify setup.';

/** Shown next to the disabled "Resume sync" button when no item has sync on yet. */
export const RESUME_NEEDS_ITEMS_TEXT = 'Turn sync on for at least one item first: Rollout, "Enable a pilot".';

/** The reversal preview split by whether the item has sync on (both counts move) or not (only Shopify moves). */
export function reversalSummary(rows: ReversalRow[]) {
    const part = (on: boolean) => {
        const list = rows.filter((r) => r.syncEnabled === on);
        return { count: list.length, net: list.reduce((sum, r) => sum + r.delta, 0) };
    };
    return { syncOn: part(true), syncOff: part(false) };
}

/** The label of the button that carries on after an enable call stopped early: it says how many items are left. */
export function continueEnablingLabel(remaining: number): string {
    return `Continue enabling ${remaining} remaining ${remaining === 1 ? 'item' : 'items'}`;
}
