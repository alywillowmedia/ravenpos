import { Badge } from '../../ui/Badge';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { formatWhen, logDirectionText } from '../../../lib/shopifySyncView';
import { Section } from './shared';
import { itemLabel } from './sectionHelpers';

export function ActivitySection({ sync }: { sync: ShopifySync }) {
    return (
        <Section title="Recent activity" description="The last 50 count changes made by the sync.">
            {sync.log.length === 0 ? (
                <p className="text-sm text-[var(--color-muted)]">Nothing yet.</p>
            ) : (
                <ul className="divide-y divide-[var(--color-border)]">
                    {sync.log.map((row) => (
                        <li key={row.id} className="py-2 text-sm first:pt-0 last:pb-0">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-[var(--color-foreground)]">{itemLabel(row.items)}</span>
                                <Badge variant={row.success ? 'secondary' : 'danger'} size="sm">
                                    {row.success ? logDirectionText(row.direction) : 'Failed'}
                                </Badge>
                            </div>
                            <p className="text-[var(--color-muted)]">
                                {row.old_quantity ?? '?'} to {row.new_quantity ?? '?'} on {formatWhen(row.created_at)}
                            </p>
                            {row.error_message && <p className="break-words text-[var(--color-danger)]">{row.error_message}</p>}
                        </li>
                    ))}
                </ul>
            )}
        </Section>
    );
}
