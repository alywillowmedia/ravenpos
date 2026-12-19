import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';
import {
    ADMIN_FUNCTION_NAME,
    adminErrorMessage,
    type AdminAction,
    type AdminActionParams,
    type AdminActionResult,
    type PackStatus,
    type RunResult,
} from '../lib/shopifySyncAdmin';
import {
    ACTIVITY_COLUMNS,
    ACTIVITY_LIMIT,
    ALERT_COLUMNS,
    ALERT_LIMIT,
    LINKED_ITEM_COLUMNS,
    QUEUE_COLUMNS,
    QUEUE_LIMIT,
    QUEUE_STATUSES_SHOWN,
    STRANDED_LIMIT,
    SNAPSHOT_BATCH_LIMIT,
    fetchAllPages,
    linkedItemsFilter,
    mapStrandedRows,
    type ActivityRow,
    type AlertRow,
    type LinkedItem,
    type QueueRow,
    type SnapshotBatch,
    type StrandedRow,
} from '../lib/shopifySyncQueries';
import { parseStatus, type SyncStatus } from '../lib/shopifySyncView';
import { parsePackStatus } from '../lib/packs';

export type { AdminAction, AdminActionParams, AdminActionResult, RunResult } from '../lib/shopifySyncAdmin';
export type { ActivityRow, AlertRow, LinkedItem, QueueRow, SnapshotBatch, StrandedRow } from '../lib/shopifySyncQueries';
export type { SyncStatus } from '../lib/shopifySyncView';

export const BUSY_MESSAGE = 'Another action is still running. Wait for it to finish.';

type Loaded = {
    status: SyncStatus | null;
    packStatus: PackStatus;
    alerts: AlertRow[];
    outbox: QueueRow[];
    stranded: StrandedRow[];
    log: ActivityRow[];
    snapshots: SnapshotBatch[];
    linkedItems: LinkedItem[];
    linkedItemsCapped: boolean;
};

const EMPTY: Loaded = { status: null, packStatus: { packs: [], unsupportedPacks: [] }, alerts: [], outbox: [], stranded: [], log: [], snapshots: [], linkedItems: [], linkedItemsCapped: false };

async function loadStatus(): Promise<SyncStatus | null> {
    const { data, error } = await supabase.rpc('shopify_sync_status');
    if (error) throw new Error(error.message);
    return parseStatus(data);
}

/** The packs list comes from the admin function's `status` answer (the database function does not know about packs). A failure leaves the list empty. */
async function loadPackStatus(): Promise<PackStatus> {
    const { data, error } = await supabase.functions.invoke(ADMIN_FUNCTION_NAME, { body: { action: 'status' } });
    if (error) throw new Error(error.message);
    return parsePackStatus(data);
}

async function loadAlerts(): Promise<AlertRow[]> {
    const { data, error } = await supabase
        .from('shopify_sync_alerts')
        .select(ALERT_COLUMNS)
        .is('acknowledged_at', null)
        .order('created_at', { ascending: false })
        .limit(ALERT_LIMIT);
    if (error) throw new Error(error.message);
    return (data ?? []) as unknown as AlertRow[];
}

async function loadQueue(): Promise<QueueRow[]> {
    const { data, error } = await supabase
        .from('shopify_outbox')
        .select(QUEUE_COLUMNS)
        .in('status', [...QUEUE_STATUSES_SHOWN])
        .order('created_at', { ascending: false })
        .limit(QUEUE_LIMIT);
    if (error) throw new Error(error.message);
    return (data ?? []) as unknown as QueueRow[];
}

/** Waiting changes the server itself will never send, with the reason (the same rule as the "stuck" count). */
async function loadStranded(): Promise<StrandedRow[]> {
    const { data, error } = await supabase.rpc('shopify_stranded_outbox', { p_limit: STRANDED_LIMIT });
    if (error) throw new Error(error.message);
    return mapStrandedRows(data as Parameters<typeof mapStrandedRows>[0]);
}

async function loadActivity(): Promise<ActivityRow[]> {
    const { data, error } = await supabase
        .from('sync_log')
        .select(ACTIVITY_COLUMNS)
        .order('created_at', { ascending: false })
        .limit(ACTIVITY_LIMIT);
    if (error) throw new Error(error.message);
    return (data ?? []) as unknown as ActivityRow[];
}

/** The synced vendor's items that are linked to a Shopify product but do not have sync on yet, every page of them. */
async function loadLinkedItems(): Promise<{ rows: LinkedItem[]; capped: boolean }> {
    return fetchAllPages(async (from, to) => {
        const { data, error } = await supabase
            .from('items')
            .select(LINKED_ITEM_COLUMNS)
            .match(linkedItemsFilter())
            .not('shopify_inventory_item_id', 'is', null)
            .or('sync_enabled.is.null,sync_enabled.eq.false')
            .order('sku', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to);
        if (error) throw new Error(error.message);
        return (data ?? []) as unknown as LinkedItem[];
    });
}

/** Recovery points, newest first, from the database function (one row per point; the newest setup point is always included). */
async function loadSnapshots(): Promise<SnapshotBatch[]> {
    const { data, error } = await supabase.rpc('shopify_snapshot_batches', { p_limit: SNAPSHOT_BATCH_LIMIT });
    if (error) throw new Error(error.message);
    return ((data ?? []) as { batch_id: string; created_at: string; kind: string; note: string | null; item_count: number }[]).map((r) => ({
        batchId: r.batch_id,
        createdAt: r.created_at,
        kind: r.kind,
        note: r.note ?? null,
        items: Number(r.item_count) || 0,
    }));
}

/**
 * Everything the Shopify sync page shows, plus `run` for the one admin function behind every change.
 * `run` never throws: it returns `{ data, error }`, one call at a time, and refreshes the page data afterwards.
 */
export function useShopifySync() {
    const [loaded, setLoaded] = useState<Loaded>(EMPTY);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<AdminAction | null>(null);
    const inFlight = useRef(false);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const latestRefresh = useRef(0);

    const refresh = useCallback(async () => {
        const mine = ++latestRefresh.current;
        // Each part is read on its own, so a failing table does not hide the rest.
        const parts = await Promise.allSettled([loadStatus(), loadAlerts(), loadQueue(), loadStranded(), loadActivity(), loadSnapshots(), loadLinkedItems(), loadPackStatus()]);
        // A newer refresh has started since this one did: its answer is the fresher one, so this one is dropped.
        if (!mounted.current || mine !== latestRefresh.current) return;
        // The packs list is optional: an older deployed function may not answer it, and that must not raise the page error.
        const failed = parts.slice(0, 7).filter((p): p is PromiseRejectedResult => p.status === 'rejected');
        setLoaded((prev) => ({
            status: parts[0].status === 'fulfilled' ? parts[0].value : prev.status,
            packStatus: parts[7].status === 'fulfilled' ? parts[7].value : prev.packStatus,
            alerts: parts[1].status === 'fulfilled' ? parts[1].value : prev.alerts,
            outbox: parts[2].status === 'fulfilled' ? parts[2].value : prev.outbox,
            stranded: parts[3].status === 'fulfilled' ? parts[3].value : prev.stranded,
            log: parts[4].status === 'fulfilled' ? parts[4].value : prev.log,
            snapshots: parts[5].status === 'fulfilled' ? parts[5].value : prev.snapshots,
            linkedItems: parts[6].status === 'fulfilled' ? parts[6].value.rows : prev.linkedItems,
            linkedItemsCapped: parts[6].status === 'fulfilled' ? parts[6].value.capped : prev.linkedItemsCapped,
        }));
        setError(failed.length === 0 ? null : `Some information could not be loaded: ${failed[0].reason instanceof Error ? failed[0].reason.message : 'unknown error'}`);
        setIsLoading(false);
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const run = useCallback(
        async <A extends AdminAction>(action: A, params: AdminActionParams[A]): Promise<RunResult<A>> => {
            if (inFlight.current) return { data: null, error: BUSY_MESSAGE };
            inFlight.current = true;
            setBusy(action);
            try {
                const { data, error: callError } = await supabase.functions.invoke(ADMIN_FUNCTION_NAME, { body: { action, ...params } });
                if (callError) return { data: null, error: await adminErrorMessage(callError) };
                if (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
                    return { data: null, error: (data as { error: string }).error };
                }
                return { data: (data ?? {}) as AdminActionResult[A], error: null };
            } catch (e) {
                return { data: null, error: await adminErrorMessage(e) };
            } finally {
                // The buttons stay locked until the page shows what the action changed.
                await refresh();
                inFlight.current = false;
                if (mounted.current) setBusy(null);
            }
        },
        [refresh],
    );

    return {
        status: loaded.status,
        packStatus: loaded.packStatus,
        alerts: loaded.alerts,
        outbox: loaded.outbox,
        stranded: loaded.stranded,
        log: loaded.log,
        snapshots: loaded.snapshots,
        linkedItems: loaded.linkedItems,
        linkedItemsCapped: loaded.linkedItemsCapped,
        isLoading,
        error,
        busy,
        refresh,
        run,
    };
}

export type ShopifySync = ReturnType<typeof useShopifySync>;
