import { useCallback, useEffect, useState } from 'react';
import { AdminParamsError, type AdminAction, type AdminActionParams, type RunResult } from '../../../lib/shopifySyncAdmin';
import { BUSY_MESSAGE, type ShopifySync } from '../../../hooks/useShopifySync';
import { plainServerText } from '../../../lib/shopifySyncText';

/**
 * Runs one admin action for a section: builds its params (a refused input is explained, nothing is sent), shows progress,
 * and keeps the server's error message next to the section that asked. Only one action runs at a time across the page.
 */
export function useSectionAction(sync: Pick<ShopifySync, 'run' | 'busy'>) {
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState<AdminAction | null>(null);

    // "Another action is still running" is only true while it is: it goes away when the running action finishes.
    useEffect(() => {
        if (sync.busy === null) setError((current) => (current === BUSY_MESSAGE ? null : current));
    }, [sync.busy]);

    const run = useCallback(
        async <A extends AdminAction>(action: A, build: () => AdminActionParams[A]): Promise<RunResult<A>> => {
            setError(null);
            let params: AdminActionParams[A];
            try {
                params = build();
            } catch (e) {
                if (e instanceof AdminParamsError) {
                    setError(e.message);
                    return { data: null, error: e.message };
                }
                throw e;
            }
            setPending(action);
            const result = await sync.run(action, params);
            setPending(null);
            if (result.error) setError(plainServerText(result.error));
            return result;
        },
        [sync],
    );

    return { run, error, pending, setError, anyBusy: sync.busy !== null };
}


/** The current time, refreshed every `everyMs`, for gates that depend on how long ago something happened. */
export function useNow(everyMs = 15_000): number {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const t = window.setInterval(() => setNow(Date.now()), everyMs);
        return () => window.clearInterval(t);
    }, [everyMs]);
    return now;
}

export function itemLabel(item: { sku?: string | null; name?: string | null } | null | undefined): string {
    const sku = item?.sku?.trim();
    const name = item?.name?.trim();
    if (sku && name) return `${name} (${sku})`;
    return name || sku || 'Item';
}

export function scrollToResume() {
    document.getElementById('shopify-resume')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
