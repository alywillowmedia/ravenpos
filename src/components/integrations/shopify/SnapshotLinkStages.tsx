import { useState } from 'react';
import { Button } from '../../ui/Button';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { buildLinkParams, buildSnapshotParams } from '../../../lib/shopifySyncAdmin';
import { formatWhen, latestSetupSnapshot } from '../../../lib/shopifySyncView';
import { ActionError, ConfirmDialog, Notice } from './shared';
import { useSectionAction } from './sectionHelpers';
import type { LoadedPreview } from './PreviewStage';

export function SnapshotStage({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const [justSaved, setJustSaved] = useState<{ items: number; levelsRecorded: number } | null>(null);
    const latest = latestSetupSnapshot(sync.snapshots);

    const save = async () => {
        setJustSaved(null);
        const { data } = await act.run('snapshot', () => buildSnapshotParams());
        if (data) setJustSaved({ items: data.items, levelsRecorded: data.levelsRecorded });
    };

    return (
        <div>
            <p className="text-sm text-[var(--color-muted)]">
                Saves every item&rsquo;s current RavenPOS count and the Shopify count, so you can go back to this point later. It is safe to do more than once.
            </p>
            <div className="mt-3">
                <Button variant="secondary" onClick={() => void save()} disabled={act.anyBusy} isLoading={act.pending === 'snapshot'}>
                    Save a recovery point
                </Button>
            </div>
            {justSaved && (
                <Notice tone="success">
                    Saved a recovery point for {justSaved.items} items ({justSaved.levelsRecorded} Shopify counts recorded).
                </Notice>
            )}
            {latest && (
                <p className="mt-3 text-sm text-[var(--color-muted)]">
                    Recovery point: <span className="break-all font-mono text-xs text-[var(--color-foreground)]">{latest.batchId}</span>, saved {formatWhen(latest.createdAt)} ({latest.items} items)
                </p>
            )}
            <ActionError message={act.error} />
        </div>
    );
}

export function LinkStage({ sync, preview, onStale }: { sync: ShopifySync; preview: LoadedPreview | null; onStale: () => void }) {
    const act = useSectionAction(sync);
    const [asking, setAsking] = useState(false);
    const latest = latestSetupSnapshot(sync.snapshots);
    const matched = preview?.preview.matched.length ?? 0;
    const [linkedPacks, setLinkedPacks] = useState(0);

    const link = async () => {
        const { data, error } = await act.run('link', () => buildLinkParams(latest?.batchId ?? null, preview?.previewHash ?? null));
        if (data) {
            setAsking(false);
            setLinkedPacks(data.linkedPacks ?? 0);
        }
        // The server compares the preview with what Shopify holds now: a refusal means the owner has to look again.
        if (error && /out of date/i.test(error)) {
            setAsking(false);
            onStale();
        }
    };

    return (
        <div>
            <p className="text-sm text-[var(--color-muted)]">
                Links each matched RavenPOS item to its Shopify product. Linking does not turn sync on for any item and does not change a count.
            </p>
            <div className="mt-3">
                <Button onClick={() => setAsking(true)} disabled={act.anyBusy || !preview || !latest || matched === 0}>
                    Link {matched} matched items
                </Button>
            </div>
            {preview && matched === 0 && <p className="mt-2 text-sm text-[var(--color-muted)]">There are no matched items to link.</p>}
            {linkedPacks > 0 && <Notice tone="success">{linkedPacks} {linkedPacks === 1 ? 'pack was' : 'packs were'} linked too. A pack counts from its single, so turn sync on for the single first.</Notice>}
            <ActionError message={asking ? null : act.error} />

            <ConfirmDialog
                isOpen={asking}
                title="Link items"
                lines={[
                    `${matched} matched items will be linked to their Shopify products.`,
                    latest ? `Recovery point: ${latest.batchId}, saved ${formatWhen(latest.createdAt)}.` : 'No recovery point is saved.',
                ]}
                confirmLabel={`Link ${matched} items`}
                onConfirm={() => void link()}
                onCancel={() => {
                    setAsking(false);
                    act.setError(null);
                }}
                isBusy={act.pending === 'link'}
            >
                <ActionError message={act.error} />
            </ConfirmDialog>
        </div>
    );
}
