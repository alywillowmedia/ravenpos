import { useState } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { buildResolveParams, buildRetryParams, buildVoidParams, type OutboxResolution } from '../../../lib/shopifySyncAdmin';
import { formatChange, formatWhen, listCapNotice, needsShopifyCheck, outboxReference, queueButtons, shopifyProductUrl, strandedCauseText } from '../../../lib/shopifySyncView';
import { QUEUE_LIMIT, STRANDED_LIMIT } from '../../../lib/shopifySyncQueries';
import { plainServerText } from '../../../lib/shopifySyncText';
import { ActionError, ConfirmDialog, Notice, Section } from './shared';
import { itemLabel, useSectionAction } from './sectionHelpers';

/**
 * One line of the list. Every entry comes from one of two server-side lists: failed / needs-review rows (read by status),
 * and stranded waiting rows (the database function that uses the same rule as the "stuck" count). A healthy waiting
 * change is in neither, so it can never be shown here and can never be discarded from this page.
 */
type Entry = {
    id: string;
    status: 'failed' | 'needs_review' | 'pending';
    had_unknown_outcome: boolean;
    last_error: string | null;
    delta: number;
    createdAt: string;
    item: { sku: string | null; name: string | null } | null;
    productId: string | null;
    cause: string | null;
};

type Asking = { kind: 'resolve'; row: Entry; resolution: OutboxResolution } | { kind: 'discard'; row: Entry } | null;

type Counts = NonNullable<ShopifySync['status']>['outbox'];
const COUNT_LABELS: [keyof Counts, string][] = [
    ['pending', 'Waiting'],
    ['sending', 'Sending'],
    ['sent', 'Delivered'],
    ['failed', 'Failed'],
    ['needs_review', 'Need review'],
    ['voided', 'Discarded'],
];

function badgeFor(row: Entry): { label: string; variant: 'danger' | 'warning' | 'secondary' } {
    if (row.status === 'needs_review') return { label: 'Needs review', variant: 'warning' };
    if (row.status === 'failed') return row.had_unknown_outcome ? { label: 'Failed, may have gone through', variant: 'warning' } : { label: 'Failed', variant: 'danger' };
    return { label: 'Stuck', variant: 'secondary' };
}

export function QueueSection({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const [asking, setAsking] = useState<Asking>(null);
    const [reason, setReason] = useState('');
    // Only the row that was acted on shows a spinner.
    const [actingId, setActingId] = useState<string | null>(null);
    const counts = sync.status?.outbox;
    const store = sync.status?.config?.store_name ?? null;
    const rows: Entry[] = [
        ...sync.stranded.map(
            (r): Entry => ({
                id: r.id,
                status: 'pending',
                had_unknown_outcome: false,
                last_error: null,
                delta: r.delta,
                createdAt: r.createdAt,
                item: r.itemId ? { sku: r.sku, name: r.name } : null,
                productId: null,
                cause: r.cause,
            }),
        ),
        ...sync.outbox.map(
            (r): Entry => ({
                id: r.id,
                status: r.status === 'needs_review' ? 'needs_review' : 'failed',
                had_unknown_outcome: r.had_unknown_outcome === true,
                last_error: r.last_error,
                delta: r.delta,
                createdAt: r.created_at,
                item: r.items,
                productId: r.items?.shopify_product_id ?? null,
                cause: null,
            }),
        ),
    ];
    const caps = [listCapNotice(sync.outbox.length, QUEUE_LIMIT, 'failed or needs-review changes'), listCapNotice(sync.stranded.length, STRANDED_LIMIT, 'stuck changes')].filter(
        (n): n is string => n !== null,
    );

    const close = () => {
        setAsking(null);
        setReason('');
        act.setError(null);
    };

    const retry = (row: Entry) => {
        setActingId(row.id);
        void act.run('retry_outbox', () => buildRetryParams(row.id)).finally(() => setActingId(null));
    };

    const confirm = async () => {
        if (!asking) return;
        const { row } = asking;
        setActingId(row.id);
        const result =
            asking.kind === 'resolve'
                ? await act.run('resolve_outbox', () => buildResolveParams(row.id, asking.resolution))
                : await act.run('void_outbox', () => buildVoidParams(row.id, reason));
        setActingId(null);
        if (!result.error) close();
    };

    const dialogLines = (): string[] => {
        if (!asking) return [];
        const { row } = asking;
        const base = [`Change: ${formatChange(row.delta)} for ${itemLabel(row.item)}`, `Reference: ${outboxReference(row.id)}`];
        if (asking.kind === 'discard') {
            if (row.cause) {
                return [...base, strandedCauseText(row.cause), 'Discarding removes it from the list. The RavenPOS count is not changed.'];
            }
            return [
                ...base,
                'Discarding stops RavenPOS from sending this change to Shopify. The RavenPOS count is not changed now.',
                'The next check against Shopify sets the RavenPOS count to Shopify’s count, so the discarded change is dropped from RavenPOS too. For example, a sale Shopify never received will show as in stock again.',
                'If the change really happened, adjust the count afterwards.',
            ];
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
            {caps.map((n) => (
                <Notice key={n} tone="warning">
                    {n}
                </Notice>
            ))}
            {rows.length === 0 ? (
                <p className="mt-4 text-sm text-[var(--color-muted)]">Nothing needs your attention.</p>
            ) : (
                <ul className="mt-4 space-y-3">
                    {rows.map((row) => {
                        const buttons = queueButtons({ status: row.status, had_unknown_outcome: row.had_unknown_outcome, stranded: row.cause !== null });
                        const check = needsShopifyCheck(row);
                        const stranded = row.cause !== null;
                        const badge = badgeFor(row);
                        const url = shopifyProductUrl(store, row.productId);
                        const mine = actingId === row.id;
                        return (
                            <li key={row.id} className="rounded-xl border border-[var(--color-border)] p-4">
                                <div className="flex flex-wrap items-center gap-2">
                                    <Badge variant={badge.variant}>{badge.label}</Badge>
                                    <span className="text-sm font-medium text-[var(--color-foreground)]">{itemLabel(row.item)}</span>
                                </div>
                                <p className="mt-1 text-sm text-[var(--color-foreground)]">
                                    Change {formatChange(row.delta)}, made {formatWhen(row.createdAt)}
                                </p>
                                {stranded && (
                                    <p className="mt-1 text-sm text-[var(--color-muted)]">{strandedCauseText(row.cause ?? '')} You can discard it.</p>
                                )}
                                {row.last_error && <p className="mt-1 break-words text-sm text-[var(--color-muted)]">{plainServerText(row.last_error)}</p>}
                                <div className="mt-2 text-sm text-[var(--color-muted)]">
                                    {check && (
                                        <>
                                            <p>
                                                Reference: <span className="break-all font-mono text-xs text-[var(--color-foreground)]">{outboxReference(row.id)}</span>
                                            </p>
                                            <p className="mt-1">Check this item&rsquo;s inventory history in Shopify for this change before choosing.</p>
                                        </>
                                    )}
                                    {url && !stranded && (
                                        <a href={url} target="_blank" rel="noopener noreferrer" className="mt-1 inline-block font-medium text-[var(--color-primary)] hover:underline">
                                            Open this product in Shopify
                                        </a>
                                    )}
                                </div>
                                <div className="mt-3 flex flex-wrap gap-2">
                                    {row.status === 'failed' && (
                                        <Button
                                            size="sm"
                                            variant="secondary"
                                            disabled={act.anyBusy || !buttons.retry.enabled}
                                            title={buttons.retry.enabled ? undefined : buttons.retry.reason}
                                            isLoading={mine && act.pending === 'retry_outbox'}
                                            onClick={() => retry(row)}
                                        >
                                            Retry
                                        </Button>
                                    )}
                                    {check && (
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
                                {row.status === 'failed' && !buttons.retry.enabled && <p className="mt-2 text-xs text-[var(--color-muted)]">{buttons.retry.reason}</p>}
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
