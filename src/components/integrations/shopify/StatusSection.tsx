import { useState } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { buildPauseParams } from '../../../lib/shopifySyncAdmin';
import { RESUME_NEEDS_ITEMS_TEXT, checksMayHaveStopped, formatWhen } from '../../../lib/shopifySyncView';
import { plainServerText } from '../../../lib/shopifySyncText';
import { ActionError, ConfirmDialog, Fact, Section } from './shared';
import { scrollToResume, useNow, useSectionAction } from './sectionHelpers';

export function StatusSection({ sync }: { sync: ShopifySync }) {
    const { status } = sync;
    const act = useSectionAction(sync);
    const now = useNow();
    const [asking, setAsking] = useState(false);
    const [reason, setReason] = useState('');
    const config = status?.config ?? null;
    const paused = config?.sync_paused !== false;

    const pause = async () => {
        const result = await act.run('pause', () => buildPauseParams(reason));
        if (!result.error) {
            setAsking(false);
            setReason('');
        }
    };

    return (
        <Section
            title="Status"
            description="Whether RavenPOS and Shopify are exchanging inventory changes."
            actions={
                config ? (
                    paused ? (
                        <div className="flex flex-wrap items-center justify-end gap-2">
                            {status?.enabled === 0 && (
                                <span className="text-xs text-[var(--color-muted)]">{RESUME_NEEDS_ITEMS_TEXT}</span>
                            )}
                            <Button onClick={scrollToResume} disabled={act.anyBusy || status?.enabled === 0} title={status?.enabled === 0 ? RESUME_NEEDS_ITEMS_TEXT : undefined}>
                                Resume sync
                            </Button>
                        </div>
                    ) : (
                        <Button variant="secondary" onClick={() => setAsking(true)} disabled={act.anyBusy}>
                            Pause sync
                        </Button>
                    )
                ) : null
            }
        >
            {!status ? (
                <p className="text-sm text-[var(--color-muted)]">Status is not available.</p>
            ) : !config ? (
                <p className="text-sm text-[var(--color-muted)]">Shopify is not connected yet. Start with step 1 under Rollout.</p>
            ) : (
                <>
                    <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={paused ? 'warning' : 'success'} dot>
                            {paused ? 'Paused' : 'Running'}
                        </Badge>
                        {paused && config.paused_reason && <span className="text-sm text-[var(--color-muted)]">{plainServerText(config.paused_reason)}</span>}
                    </div>
                    {paused && (
                        <p className="mt-2 text-sm text-[var(--color-muted)]">
                            While paused, nothing is sent to Shopify and Shopify changes are not applied. Paused since {formatWhen(config.paused_at)}.
                        </p>
                    )}
                    {checksMayHaveStopped(status, now) && (
                        <p role="alert" className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                            Checks against Shopify may have stopped &mdash; tell your developer.
                        </p>
                    )}
                    <dl className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                        <Fact label="Store">{config.store_name}</Fact>
                        <Fact label="Location">{config.location_name}</Fact>
                        <Fact label="Items linked">{status.linked}</Fact>
                        <Fact label="Items with sync on">{status.enabled}</Fact>
                        <Fact label="Last change sent to Shopify">{formatWhen(status.last_push_at)}</Fact>
                        <Fact label="Last change received from Shopify">{formatWhen(status.last_webhook_at)}</Fact>
                        <Fact label="Last check against Shopify">{formatWhen(status.last_reconcile_run_at)}</Fact>
                        <Fact label="Last correction by a check">{formatWhen(status.last_reconcile_at)}</Fact>
                        <Fact label="Changes waiting to be sent">{status.outbox.pending + status.outbox.sending}</Fact>
                        <Fact label="Changes that need attention">{status.outbox.failed + status.outbox.needs_review}</Fact>
                        <Fact label="Changes stuck">
                            {status.stranded}
                            {status.stranded > 0 && (
                                <span className="block text-xs text-[var(--color-muted)]">
                                    Waiting for an item that no longer has sync on, so they will never be sent. They are listed under Queue, where you can discard them.
                                </span>
                            )}
                        </Fact>
                        <Fact label="Open alerts">{status.open_alerts}</Fact>
                    </dl>
                </>
            )}
            <ActionError message={asking ? null : act.error} />

            <ConfirmDialog
                isOpen={asking}
                title="Pause sync"
                lines={[`${status?.enabled ?? 0} items have sync on. While paused, nothing is sent to or received from Shopify.`]}
                confirmLabel="Pause sync"
                onConfirm={() => void pause()}
                onCancel={() => {
                    setAsking(false);
                    act.setError(null);
                }}
                isBusy={act.pending === 'pause'}
                confirmDisabled={reason.trim() === ''}
            >
                <div className="mt-4">
                    <Input label="Why are you pausing?" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} placeholder="For example: checking counts" />
                    <ActionError message={act.error} />
                </div>
            </ConfirmDialog>
        </Section>
    );
}
