import { useEffect, useState } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { buildResumePreviewParams } from '../../../lib/shopifySyncAdmin';
import { packChangeText, type PackChange } from '../../../lib/packs';
import { ActionError, Notice, Section } from './shared';
import { useSectionAction } from './sectionHelpers';

const UNSUPPORTED_WORDS: Record<string, string> = {
    single_not_synced: 'its single is not synced in RavenPOS',
    multi_component: 'it is a bundle of several items',
    invalid_component: "RavenPOS can't use it as a pack",
};

/**
 * Packs are Shopify fixed bundles ("Set of 12 Bars"). A pack has no count of its own: it is the single's count divided by its size.
 * The pending changes come from a preview of the checks (nothing is applied), run on request while sync is paused.
 */
export function PacksSection({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const { packs, unsupportedPacks } = sync.packStatus;
    const config = sync.status?.config ?? null;
    const paused = config?.sync_paused !== false;
    const [pending, setPending] = useState<PackChange[] | null>(null);

    // Once sync is running the list is no longer pending: the resume applied it.
    useEffect(() => {
        if (!paused) setPending(null);
    }, [paused]);

    const checkPending = async () => {
        const { data } = await act.run('resume_preview', () => buildResumePreviewParams());
        if (data) setPending(Array.isArray(data.packChanges) ? data.packChanges : []);
    };

    // Nothing to show, and nothing that could change while sync is running: stay out of the way.
    if (packs.length === 0 && unsupportedPacks.length === 0 && pending === null && !paused) return null;

    return (
        <Section
            title="Packs"
            description="A pack is a Shopify bundle of a single item, like a set of 12. It has no count of its own: selling or adjusting a pack changes its single, and the pack count follows."
            actions={
                config && paused ? (
                    <Button variant="secondary" size="sm" onClick={() => void checkPending()} disabled={act.anyBusy} isLoading={act.pending === 'resume_preview'}>
                        Check pending pack changes
                    </Button>
                ) : null
            }
        >
            {config && paused && <p className="mb-3 text-sm text-[var(--color-muted)]">Resuming sync also applies any pending pack changes. Check them first.</p>}
            {packs.length === 0 ? (
                <p className="text-sm text-[var(--color-muted)]">No packs are set up.</p>
            ) : (
                <ul className="divide-y divide-[var(--color-border)]">
                    {packs.map((p) => (
                        <li key={p.itemId} className="py-2 text-sm first:pt-0 last:pb-0">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="break-words font-medium text-[var(--color-foreground)]">{p.name || p.sku}</span>
                                <Badge variant="default">Pack of {p.packSize}</Badge>
                            </div>
                            <p className="text-[var(--color-muted)]">
                                Counts from {p.singleSku || 'its single'}. {p.quantity} in stock.
                            </p>
                            {p.singleTracked === false && (
                                <Notice tone="warning">Shopify is not tracking this pack&rsquo;s single, so its count in Shopify will not follow. Turn on Track quantity for the single in Shopify.</Notice>
                            )}
                        </li>
                    ))}
                </ul>
            )}

            {unsupportedPacks.length > 0 && (
                <div className="mt-4">
                    <p className="text-sm font-medium text-[var(--color-foreground)]">Shopify bundles RavenPOS can&rsquo;t use as packs</p>
                    <ul className="mt-1 space-y-1 text-sm text-[var(--color-muted)]">
                        {unsupportedPacks.map((u) => (
                            <li key={u.itemId}>
                                {u.sku || 'Item'}: {UNSUPPORTED_WORDS[u.reason] ?? "RavenPOS can't use it as a pack"}
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            {paused && pending !== null && (
                <div className="mt-4">
                    <p className="text-sm font-medium text-[var(--color-foreground)]">Pending pack changes</p>
                    {pending.length === 0 ? (
                        <p className="mt-1 text-sm text-[var(--color-muted)]">No pack changes are waiting.</p>
                    ) : (
                        <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-[var(--color-foreground)]">
                            {pending.map((c) => (
                                <li key={`${c.itemId}-${c.change}`}>{packChangeText(c)}</li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
            <ActionError message={act.error} />
        </Section>
    );
}
