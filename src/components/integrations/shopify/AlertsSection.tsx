import type { ShopifySync } from '../../../hooks/useShopifySync';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { ACKNOWLEDGE_MAX_IDS, buildAcknowledgeParams } from '../../../lib/shopifySyncAdmin';
import { alertDetailLines, formatWhen } from '../../../lib/shopifySyncView';
import { packAwareAlertText } from '../../../lib/packs';
import { ActionError, Section } from './shared';
import { useSectionAction } from './sectionHelpers';

export function AlertsSection({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const alerts = sync.alerts;

    return (
        <Section
            title="Alerts"
            description="Things that need your attention, newest first. Acknowledging only marks an alert as seen: it does not resume sync or fix the cause."
            actions={
                alerts.length > 1 ? (
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={act.anyBusy}
                        isLoading={act.pending === 'acknowledge_alerts'}
                        onClick={() => void act.run('acknowledge_alerts', () => buildAcknowledgeParams(alerts.slice(0, ACKNOWLEDGE_MAX_IDS).map((a) => a.id)))}
                    >
                        Acknowledge all
                    </Button>
                ) : null
            }
        >
            {alerts.length === 0 ? (
                <p className="text-sm text-[var(--color-muted)]">No open alerts.</p>
            ) : (
                <ul className="divide-y divide-[var(--color-border)]">
                    {alerts.map((alert) => (
                        <li key={alert.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between">
                            <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                    <Badge variant="warning">{packAwareAlertText(alert.kind)}</Badge>
                                    <span className="text-xs text-[var(--color-muted)]">{formatWhen(alert.created_at)}</span>
                                </div>
                                {alertDetailLines(alert.detail).map((line) => (
                                    <p key={line} className="mt-1 break-words text-sm text-[var(--color-foreground)]">
                                        {line}
                                    </p>
                                ))}
                            </div>
                            <Button
                                variant="ghost"
                                size="sm"
                                disabled={act.anyBusy}
                                isLoading={act.pending === 'acknowledge_alerts'}
                                onClick={() => void act.run('acknowledge_alerts', () => buildAcknowledgeParams([alert.id]))}
                            >
                                Acknowledge
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
            <ActionError message={act.error} />
        </Section>
    );
}
