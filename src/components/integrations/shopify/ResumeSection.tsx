import { useState } from 'react';
import { Button } from '../../ui/Button';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { buildResumeConfirmParams, buildResumePreviewParams, type AdminActionResult, type ReconcileRowData } from '../../../lib/shopifySyncAdmin';
import { stopReasonText } from '../../../lib/shopifySyncView';
import { ActionError, ConfirmDialog, Notice, Section } from './shared';
import { itemLabel, useSectionAction } from './sectionHelpers';

type Preview = AdminActionResult['resume_preview'];
type Applied = AdminActionResult['resume_confirm'];

/** Rows a confirmation will actually apply: the item is in Shopify, has a Shopify count, and Shopify gave a time for it. */
function willApply(row: ReconcileRowData): boolean {
    return !row.missingInShopify && row.shopifyAvailable !== null && row.levelUpdatedAt !== null;
}

export function ResumeSection({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const [preview, setPreview] = useState<Preview | null>(null);
    const [applied, setApplied] = useState<{ result: Applied; previewed: number } | null>(null);
    const [asking, setAsking] = useState(false);
    const config = sync.status?.config ?? null;
    const paused = config?.sync_paused !== false;

    // Shown while paused, and for a moment after resuming so the result of the last confirmation stays readable.
    if (!config || (!paused && !applied)) return null;

    const rows = preview?.corrections ?? [];
    const applicable = rows.filter(willApply);
    const differing = rows.filter((r) => willApply(r) && r.ravenposQuantity !== (r.expected ?? r.shopifyAvailable));

    const loadPreview = async () => {
        setApplied(null);
        const { data } = await act.run('resume_preview', () => buildResumePreviewParams());
        if (data) setPreview(data);
    };

    const confirm = async () => {
        const previewed = rows.length;
        const { data } = await act.run('resume_confirm', () => buildResumeConfirmParams());
        setAsking(false);
        if (data) {
            // Whatever happened, the next confirmation needs a fresh preview.
            setApplied({ result: data, previewed });
            setPreview(null);
        }
    };

    const processed = applied ? applied.result.applied + applied.result.skipped + applied.result.errors : 0;
    const changedSincePreview = applied ? applied.result.corrections.length !== applied.previewed : false;

    return (
        <Section
            id="shopify-resume"
            title="Resume sync"
            description="Sync is paused. Preview shows how each item would change to match Shopify. Applying them resumes sync only if every one goes through."
        >
            <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => void loadPreview()} disabled={act.anyBusy} isLoading={act.pending === 'resume_preview'}>
                    Preview corrections
                </Button>
                <Button onClick={() => setAsking(true)} disabled={act.anyBusy || preview === null || !paused}>
                    Apply and resume
                </Button>
            </div>
            {preview === null && paused && <p className="mt-2 text-sm text-[var(--color-muted)]">Preview the corrections first. Applying is only possible after a preview.</p>}

            {preview && (
                <div className="mt-4">
                    {stopReasonText(preview.stopped) && <Notice tone="warning">{stopReasonText(preview.stopped)}</Notice>}
                    <p className="text-sm font-medium text-[var(--color-foreground)]">
                        {rows.length} linked items checked. {applicable.length} would be brought in line with Shopify ({differing.length} differ from the RavenPOS count today).
                    </p>
                    {rows.length === 0 ? (
                        <p className="mt-2 text-sm text-[var(--color-muted)]">No items with sync on were found.</p>
                    ) : (
                        <ul className="mt-2 max-h-96 divide-y divide-[var(--color-border)] overflow-y-auto rounded-lg border border-[var(--color-border)]">
                            {rows.map((row) => (
                                <li key={row.itemId} className="px-3 py-2 text-sm">
                                    <p className="break-words font-medium text-[var(--color-foreground)]">{itemLabel(row)}</p>
                                    <p className="text-[var(--color-muted)]">
                                        {row.missingInShopify
                                            ? 'Not found in Shopify. It will be left as it is.'
                                            : `RavenPOS ${row.ravenposQuantity}, Shopify ${row.shopifyAvailable ?? 'unknown'}${row.undelivered !== 0 ? `, ${row.undelivered} waiting to be sent` : ''}${row.expected !== null ? `, expected ${row.expected}` : ''}`}
                                        {row.busy ? '. A change is being sent right now.' : ''}
                                        {!row.missingInShopify && row.levelUpdatedAt === null ? '. Shopify gave no time for this count, so it will be skipped.' : ''}
                                    </p>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            {applied && (
                <div className="mt-4">
                    <Notice tone={applied.result.errors > 0 || applied.result.stopped || applied.result.breakerTripped ? 'warning' : 'success'}>
                        {applied.result.applied} corrections applied, {applied.result.skipped} skipped, {applied.result.errors} failed.{' '}
                        {paused ? 'Sync is still paused.' : 'Sync is running again.'} {stopReasonText(applied.result.stopped) ?? ''}
                    </Notice>
                    {changedSincePreview && (
                        <Notice tone="warning">
                            Things changed since the preview: it listed {applied.previewed} items, but {applied.result.corrections.length} were checked and {processed} were processed. Preview again before
                            applying anything else.
                        </Notice>
                    )}
                </div>
            )}
            <ActionError message={asking ? null : act.error} />

            <ConfirmDialog
                isOpen={asking}
                title="Apply corrections and resume"
                lines={[
                    `${applicable.length} of ${rows.length} previewed items will be brought in line with Shopify.`,
                    `${differing.length} of them differ from the RavenPOS count today.`,
                    'Sync resumes only if every correction goes through. The server checks Shopify again when you confirm, so the final numbers can differ from this preview.',
                ]}
                confirmLabel={`Apply ${applicable.length} corrections and resume`}
                onConfirm={() => void confirm()}
                onCancel={() => {
                    setAsking(false);
                    act.setError(null);
                }}
                isBusy={act.pending === 'resume_confirm'}
            >
                <ActionError message={act.error} />
            </ConfirmDialog>
        </Section>
    );
}
