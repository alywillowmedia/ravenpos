import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';
import {
    ADMIN_FUNCTION_NAME,
    adminErrorMessage,
    type AdminAction,
    type AdminActionParams,
    type AdminActionResult,
    type RunResult,
} from '../lib/shopifySyncAdmin';
import {
    ACTIVITY_COLUMNS,
    ACTIVITY_LIMIT,
    ALERT_COLUMNS,
    ALERT_LIMIT,
    LINKED_ITEM_COLUMNS,
    LINKED_ITEM_LIMIT,
    QUEUE_COLUMNS,
    QUEUE_LIMIT,
    QUEUE_STATUSES_SHOWN,
    SNAPSHOT_BATCH_LIMIT,
    SNAPSHOT_COLUMNS,
    type ActivityRow,
    type AlertRow,
    type LinkedItem,
    type QueueRow,
    type SnapshotBatch,
} from '../lib/shopifySyncQueries';
import { parseStatus, type SyncStatus } from '../lib/shopifySyncView';

export type { AdminAction, AdminActionParams, AdminActionResult, RunResult } from '../lib/shopifySyncAdmin';
export type { ActivityRow, AlertRow, LinkedItem, QueueRow, SnapshotBatch } from '../lib/shopifySyncQueries';
export type { SyncStatus } from '../lib/shopifySyncView';

export const BUSY_MESSAGE = 'Another action is still running. Wait for it to finish.';

type Loaded = {
    status: SyncStatus | null;
    alerts: AlertRow[];
    outbox: QueueRow[];
    log: ActivityRow[];
    snapshots: SnapshotBatch[];
    linkedItems: LinkedItem[];
};

const EMPTY: Loaded = { status: null, alerts: [], outbox: [], log: [], snapshots: [], linkedItems: [] };

async function loadStatus(): Promise<SyncStatus | null> {
    const { data, error } = await supabase.rpc('shopify_sync_status');
    if (error) throw new Error(error.message);
    return parseStatus(data);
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

async function loadActivity(): Promise<ActivityRow[]> {
    const { data, error } = await supabase
        .from('sync_log')
        .select(ACTIVITY_COLUMNS)
        .order('created_at', { ascending: false })
        .limit(ACTIVITY_LIMIT);
    if (error) throw new Error(error.message);
    return (data ?? []) as unknown as ActivityRow[];
}

/** Items that are linked to a Shopify product but do not have sync on yet (only the synced vendor's items can be linked). */
async function loadLinkedItems(): Promise<LinkedItem[]> {
    const { data, error } = await supabase
        .from('items')
        .select(LINKED_ITEM_COLUMNS)
        .not('shopify_inventory_item_id', 'is', null)
        .or('sync_enabled.is.null,sync_enabled.eq.false')
        .order('sku', { ascending: true })
        .limit(LINKED_ITEM_LIMIT);
    if (error) throw new Error(error.message);
    return (data ?? []) as unknown as LinkedItem[];
}

/** Recovery points, newest first. One small read per point: the table holds one row per item per point. */
async function loadSnapshots(): Promise<SnapshotBatch[]> {
    const found: { batchId: string; createdAt: string; note: string | null }[] = [];
    for (let i = 0; i < SNAPSHOT_BATCH_LIMIT; i++) {
        let q = supabase.from('shopify_sync_snapshots').select(SNAPSHOT_COLUMNS).order('created_at', { ascending: false }).limit(1);
        if (found.length > 0) q = q.not('batch_id', 'in', `(${found.map((f) => f.batchId).join(',')})`);
        const { data, error } = await q;
        if (error) throw new Error(error.message);
        const row = (data ?? [])[0] as { batch_id: string; created_at: string; note: string | null } | undefined;
        if (!row) break;
        found.push({ batchId: row.batch_id, createdAt: row.created_at, note: row.note ?? null });
    }
    return Promise.all(
        found.map(async (f) => {
            const { count, error } = await supabase
                .from('shopify_sync_snapshots')
                .select('id', { count: 'exact', head: true })
                .eq('batch_id', f.batchId);
            if (error) throw new Error(error.message);
            return { ...f, items: count ?? 0 };
        }),
    );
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

    const refresh = useCallback(async () => {
        // Each part is read on its own, so a failing table does not hide the rest.
        const parts = await Promise.allSettled([loadStatus(), loadAlerts(), loadQueue(), loadActivity(), loadSnapshots(), loadLinkedItems()]);
        if (!mounted.current) return;
        const failed = parts.filter((p): p is PromiseRejectedResult => p.status === 'rejected');
        setLoaded((prev) => ({
            status: parts[0].status === 'fulfilled' ? parts[0].value : prev.status,
            alerts: parts[1].status === 'fulfilled' ? parts[1].value : prev.alerts,
            outbox: parts[2].status === 'fulfilled' ? parts[2].value : prev.outbox,
            log: parts[3].status === 'fulfilled' ? parts[3].value : prev.log,
            snapshots: parts[4].status === 'fulfilled' ? parts[4].value : prev.snapshots,
            linkedItems: parts[5].status === 'fulfilled' ? parts[5].value : prev.linkedItems,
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
        alerts: loaded.alerts,
        outbox: loaded.outbox,
        log: loaded.log,
        snapshots: loaded.snapshots,
        linkedItems: loaded.linkedItems,
        isLoading,
        error,
        busy,
        refresh,
        run,
    };
}

export type ShopifySync = ReturnType<typeof useShopifySync>;
