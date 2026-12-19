import { useMemo, useState } from 'react';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { PILOT_SIZE, buildEnableItemsParams, nextEnableBatch, type AdminActionResult } from '../../../lib/shopifySyncAdmin';
import { continueEnablingLabel, formatWhen } from '../../../lib/shopifySyncView';
import { packAwareSkipText } from '../../../lib/packs';
import { ActionError, ConfirmDialog, Notice } from './shared';
import { itemLabel, scrollToResume, useSectionAction } from './sectionHelpers';

export type EnableOutcome = { mode: 'pilot' | 'rest'; result: AdminActionResult['enable_items']; requested: number };

const LIST_LIMIT = 150;

export function EnableStage({ sync, mode, onOutcome }: { sync: ShopifySync; mode: 'pilot' | 'rest'; onOutcome: (o: EnableOutcome) => void }) {
    const act = useSectionAction(sync);
    const [selected, setSelected] = useState<string[]>([]);
    const [filter, setFilter] = useState('');
    const [asking, setAsking] = useState(false);
    const items = sync.linkedItems;

    const shown = useMemo(() => {
        const f = filter.trim().toLowerCase();
        const list = f === '' ? items : items.filter((i) => `${i.sku ?? ''} ${i.name ?? ''}`.toLowerCase().includes(f));
        return list.slice(0, LIST_LIMIT);
    }, [items, filter]);

    const rest = nextEnableBatch(items.map((i) => i.id));
    const ids = mode === 'pilot' ? selected : rest.batch;

    const toggle = (id: string) => setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : cur.length >= PILOT_SIZE ? cur : [...cur, id]));

    const enable = async () => {
        const { data } = await act.run('enable_items', () => buildEnableItemsParams(ids, mode === 'pilot' ? 'pilot' : 'batch'));
        if (data) {
            setAsking(false);
            setSelected([]);
            onOutcome({ mode, result: data, requested: ids.length });
        }
    };

    const paused = sync.status?.config?.sync_paused !== false;

    return (
        <div>
            {mode === 'pilot' ? (
                <>
                    <p className="text-sm text-[var(--color-muted)]">
                        Choose up to {PILOT_SIZE} linked items to try first. Turning sync on for an item makes its Shopify count the starting point from now on.
                    </p>
                    <Input label="Find an item" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Name or SKU" className="mt-3" />
                    <p className="mt-2 text-sm font-medium text-[var(--color-foreground)]">
                        {selected.length} of {PILOT_SIZE} selected
                    </p>
                    {sync.linkedItemsCapped && (
                        <Notice tone="warning">There are more linked items than this page can list. Only the first {items.length} are shown; enable these, then come back for the rest.</Notice>
                    )}
                    {items.length === 0 ? (
                        <p className="mt-2 text-sm text-[var(--color-muted)]">No linked items are waiting.</p>
                    ) : (
                        <ul className="mt-2 max-h-72 divide-y divide-[var(--color-border)] overflow-y-auto rounded-lg border border-[var(--color-border)]">
                            {shown.map((item) => {
                                const checked = selected.includes(item.id);
                                const locked = !checked && selected.length >= PILOT_SIZE;
                                return (
                                    <li key={item.id}>
                                        <label className={`flex min-h-[44px] cursor-pointer items-center gap-3 px-3 py-2 text-sm ${locked ? 'opacity-50' : ''}`}>
                                            <input type="checkbox" checked={checked} disabled={locked || act.anyBusy} onChange={() => toggle(item.id)} className="h-4 w-4 shrink-0" />
                                            <span className="min-w-0 flex-1 break-words">{itemLabel(item)}</span>
                                            <span className="shrink-0 text-xs text-[var(--color-muted)]">RavenPOS {item.quantity ?? 0}</span>
                                        </label>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                    {items.length > shown.length && <p className="mt-1 text-xs text-[var(--color-muted)]">Showing {shown.length} of {items.length}. Use Find an item to narrow the list.</p>}
                </>
            ) : (
                <p className="text-sm text-[var(--color-muted)]">
                    Turns sync on for the {rest.batch.length} linked items that do not have it yet{rest.remaining > 0 ? `, in rounds (${rest.remaining} more are left for the next round)` : ''}. A new recovery
                    point is saved first. If the call runs out of time, you can continue.
                </p>
            )}
            {mode === 'rest' && sync.linkedItemsCapped && (
                <Notice tone="warning">There are more linked items than this page can list, so the count here is only part of them. Enable these, then come back for the rest.</Notice>
            )}
            <div className="mt-3">
                <Button onClick={() => setAsking(true)} disabled={act.anyBusy || ids.length === 0}>
                    {mode === 'pilot' ? `Enable ${selected.length} selected` : `Enable the rest (${ids.length})`}
                </Button>
            </div>
            <ActionError message={asking ? null : act.error} />

            <ConfirmDialog
                isOpen={asking}
                title={mode === 'pilot' ? 'Enable pilot items' : 'Enable the rest'}
                lines={[
                    `Sync will be turned on for ${ids.length} items.`,
                    paused ? 'Sync is paused, so nothing is sent until you resume it.' : 'Sync is running, so changes to these items start going to Shopify straight away.',
                    ...(mode === 'rest' && rest.remaining > 0 ? [`${rest.remaining} more items will be left for another round.`] : []),
                ]}
                confirmLabel={`Enable ${ids.length} items`}
                onConfirm={() => void enable()}
                onCancel={() => {
                    setAsking(false);
                    act.setError(null);
                }}
                isBusy={act.pending === 'enable_items'}
            >
                <ActionError message={act.error} />
            </ConfirmDialog>
        </div>
    );
}

export function EnableOutcomePanel({ sync, outcome, onOutcome }: { sync: ShopifySync; outcome: EnableOutcome; onOutcome: (o: EnableOutcome) => void }) {
    const act = useSectionAction(sync);
    const { result } = outcome;
    const paused = sync.status?.config?.sync_paused !== false;
    const notTried = result.skipped.filter((s) => s.reason === 'not_attempted').map((s) => s.itemId);
    const labels = new Map(sync.linkedItems.map((i) => [i.id, itemLabel(i)]));
    const point = result.snapshotBatchId ? sync.snapshots.find((b) => b.batchId === result.snapshotBatchId) : undefined;

    const continueEnabling = async () => {
        const { data } = await act.run('enable_items', () => buildEnableItemsParams(notTried, outcome.mode === 'pilot' ? 'pilot' : 'batch'));
        if (data) onOutcome({ mode: outcome.mode, result: data, requested: notTried.length });
    };

    return (
        <div className="mt-3 rounded-lg border border-[var(--color-border)] p-3">
            <p className="text-sm font-medium text-[var(--color-foreground)]">
                Sync turned on for {result.enabled.length} of {outcome.requested} items.
            </p>
            {result.snapshotBatchId && (
                <p className="mt-1 text-sm text-[var(--color-muted)]">
                    Recovery point: <span className="break-all font-mono text-xs text-[var(--color-foreground)]">{result.snapshotBatchId}</span>
                    {point ? `, saved ${formatWhen(point.createdAt)}` : ''}
                </p>
            )}
            {result.skipped.length > 0 && (
                <>
                    <p className="mt-2 text-sm font-medium text-[var(--color-foreground)]">Not enabled: {result.skipped.length}</p>
                    <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto text-sm text-[var(--color-muted)]">
                        {result.skipped.map((s) => (
                            <li key={s.itemId}>
                                {labels.get(s.itemId) ?? s.itemId}: {packAwareSkipText(s.reason)}
                            </li>
                        ))}
                    </ul>
                </>
            )}
            {notTried.length > 0 && (
                <div className="mt-3">
                    <Button onClick={() => void continueEnabling()} disabled={act.anyBusy} isLoading={act.pending === 'enable_items'}>
                        {continueEnablingLabel(notTried.length)}
                    </Button>
                </div>
            )}
            {paused && result.enabled.length > 0 && (
                <Notice tone="warning">
                    Sync is paused, so these items are not syncing yet. Next step: <button type="button" className="font-semibold underline" onClick={scrollToResume}>Resume sync</button>.
                </Notice>
            )}
            <ActionError message={act.error} />
        </div>
    );
}
