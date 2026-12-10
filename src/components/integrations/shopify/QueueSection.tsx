import { useState } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import type { QueueRow, ShopifySync } from '../../../hooks/useShopifySync';
import { buildResolveParams, buildRetryParams, buildVoidParams, type OutboxResolution } from '../../../lib/shopifySyncAdmin';
import { formatChange, formatWhen, outboxReference, queueButtons, shopifyProductUrl } from '../../../lib/shopifySyncView';
import { ActionError, ConfirmDialog, Section } from './shared';
import { itemLabel, useSectionAction } from './sectionHelpers';

type Asking = { kind: 'resolve'; row: QueueRow; resolution: OutboxResolution } | { kind: 'discard'; row: QueueRow } | null;

const COUNT_LABELS: [keyof ShopifyCounts, string][] = [
    ['pending', 'Waiting'],
    ['sending', 'Sending'],
    ['sent', 'Delivered'],
    ['failed', 'Failed'],
    ['needs_review', 'Need review'],
    ['voided', 'Discarded'],
];
type ShopifyCounts = NonNullable<ShopifySync['status']>['outbox'];

export function QueueSection({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const [asking, setAsking] = useState<Asking>(null);
    const [reason, setReason] = useState('');
    const counts = sync.status?.outbox;
    const store = sync.status?.config?.store_name ?? null;
    const rows = sync.outbox;

    const close = () => {
        setAsking(null);
        setReason('');
        act.setError(null);
    };

    const confirm = async () => {
        if (!asking) return;
        const { row } = asking;
        const result =
            asking.kind === 'resolve'
                ? await act.run('resolve_outbox', () => buildResolveParams(row.id, asking.resolution))
                : await act.run('void_outbox', () => buildVoidParams(row.id, reason));
        if (!result.error) close();
    };

    const dialogLines = (): string[] => {
        if (!asking) return [];
        const { row } = asking;
        const base = [`Change: ${formatChange(row.delta)} for ${itemLabel(row.items)}`, `Reference: ${outboxReference(row.id)}`];
        if (asking.kind === 'discard') {
            return [...base, 'Discarding stops RavenPOS from sending this change. The RavenPOS count is not changed by discarding, so the two counts may differ until the next check against Shopify.'];
        }
        return asking.resolution === 'delivered'
            ? [...base, 'Choose this only if Shopify already shows this change in the item’s inventory history. RavenPOS will treat it as delivered and not send it again.']
            : [...base, 'Choose this only if Shopify does not show this change. RavenPOS will send it again.'];
    };

    return (
        <Section title="Queue" description="Changes on their way to Shopify. Only changes that need you are listed below.">
            {counts && (
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                    {COUNT_LABELS.map(([key, label]) => (
                        <div key={key} className="rounded-lg bg-[var(--color-surface)] px-3 py-2">
                            <dt className="text-xs text-[var(--color-muted)]">{label}</dt>
                            <dd className="text-lg font-semibold text-[var(--color-foreground)]">{counts[key]}</dd>
                        </div>
                    ))}
                </dl>
            )}
            {rows.length === 0 ? (
                <p className="mt-4 text-sm text-[var(--color-muted)]">Nothing needs your attention.</p>
            ) : (
                <ul className="mt-4 space-y-3">
                    {rows.map((row) => {
                        const buttons = queueButtons(row);
                        const review = row.status === 'needs_review';
                        const url = review ? shopifyProductUrl(store, row.items?.shopify_product_id) : null;
                        return (
                            <li key={row.id} className="rounded-xl border border-[var(--color-border)] p-4">
                                <div className="flex flex-wrap items-center gap-2">
                                    <Badge variant={review ? 'warning' : 'danger'}>{review ? 'Needs review' : 'Failed'}</Badge>
                                    <span className="text-sm font-medium text-[var(--color-foreground)]">{itemLabel(row.items)}</span>
                                </div>
                                <p className="mt-1 text-sm text-[var(--color-foreground)]">
                                    Change {formatChange(row.delta)}, made {formatWhen(row.created_at)}
                                </p>
                                {row.last_error && <p className="mt-1 break-words text-sm text-[var(--color-muted)]">{row.last_error}</p>}
                                {review && (
                                    <div className="mt-2 text-sm text-[var(--color-muted)]">
                                        <p>
                                            Reference: <span className="break-all font-mono text-xs text-[var(--color-foreground)]">{outboxReference(row.id)}</span>
                                        </p>
                                        <p className="mt-1">Check this item&rsquo;s inventory history in Shopify for this change before choosing.</p>
                                        {url && (
                                            <a href={url} target="_blank" rel="noopener noreferrer" className="mt-1 inline-block font-medium text-[var(--color-primary)] hover:underline">
                                                Open this product in Shopify
                                            </a>
                                        )}
                                    </div>
                                )}
                                <div className="mt-3 flex flex-wrap gap-2">
                                    {!review && (
                                        <Button
                                            size="sm"
                                            variant="secondary"
                                            disabled={act.anyBusy || !buttons.retry.enabled}
                                            title={buttons.retry.enabled ? undefined : buttons.retry.reason}
                                            isLoading={act.pending === 'retry_outbox'}
                                            onClick={() => void act.run('retry_outbox', () => buildRetryParams(row.id))}
                                        >
                                            Retry
                                        </Button>
                                    )}
                                    {review && (
                                        <>
                                            <Button size="sm" variant="secondary" disabled={act.anyBusy || !buttons.resolve.enabled} onClick={() => setAsking({ kind: 'resolve', row, resolution: 'delivered' })}>
                                                Mark delivered
                                            </Button>
                                            <Button size="sm" variant="secondary" disabled={act.anyBusy || !buttons.resolve.enabled} onClick={() => setAsking({ kind: 'resolve', row, resolution: 'resend' })}>
                                                Resend
                                            </Button>
                                        </>
                                    )}
                                    <Button
                                        size="sm"
                                        variant="dangerQuiet"
                                        disabled={act.anyBusy || !buttons.discard.enabled}
                                        title={buttons.discard.enabled ? undefined : buttons.discard.reason}
                                        onClick={() => setAsking({ kind: 'discard', row })}
                                    >
                                        Discard this change
                                    </Button>
                                </div>
                                {!buttons.retry.enabled && !review && <p className="mt-2 text-xs text-[var(--color-muted)]">{buttons.retry.reason}</p>}
                            </li>
                        );
                    })}
                </ul>
            )}
            <ActionError message={asking ? null : act.error} />

            <ConfirmDialog
                isOpen={asking !== null}
                title={asking?.kind === 'discard' ? 'Discard this change' : asking?.kind === 'resolve' && asking.resolution === 'delivered' ? 'Mark as delivered' : 'Resend this change'}
                lines={dialogLines()}
                confirmLabel={asking?.kind === 'discard' ? 'Discard this change' : asking?.kind === 'resolve' && asking.resolution === 'delivered' ? 'Mark delivered' : 'Resend'}
                onConfirm={() => void confirm()}
                onCancel={close}
                isBusy={act.pending === 'resolve_outbox' || act.pending === 'void_outbox'}
                danger={asking?.kind === 'discard'}
            >
                {asking?.kind === 'discard' && (
                    <div className="mt-4">
                        <Input label="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
                    </div>
                )}
                <ActionError message={act.error} />
            </ConfirmDialog>
        </Section>
    );
}
