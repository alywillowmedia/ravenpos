import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { Select } from '../../ui/Select';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import {
    MAX_REVERSAL_SPAN_DAYS,
    RESTORE_CONFIRMATION,
    RESTORE_WAIT_MINUTES,
    buildReversalConfirmParams,
    buildReversalPreviewParams,
    buildRestoreParams,
    type AdminActionResult,
} from '../../../lib/shopifySyncAdmin';
import { formatChange, formatWhen, restoreGate, reversalSummary, snapshotKindText } from '../../../lib/shopifySyncView';
import { ActionError, ConfirmDialog, Notice, Section } from './shared';
import { itemLabel, useNow, useSectionAction } from './sectionHelpers';

type ReversalPreview = AdminActionResult['reversal_preview'];
type ReversalDone = AdminActionResult['reversal_confirm'];

const pad = (n: number) => String(n).padStart(2, '0');
/** A Date as the value of a date-time input (local time). */
const toInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

function ReversalPart({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const [from, setFrom] = useState(() => toInput(new Date(Date.now() - 24 * 60 * 60 * 1000)));
    const [to, setTo] = useState(() => toInput(new Date()));
    // The range is kept with the preview: the dialog shows the range that was previewed, and editing either date clears it.
    const [preview, setPreview] = useState<{ data: ReversalPreview; from: string; to: string } | null>(null);
    const [done, setDone] = useState<{ result: ReversalDone; previewed: number } | null>(null);
    const [asking, setAsking] = useState(false);

    const rows = preview?.data.rows ?? [];
    const net = rows.reduce((sum, r) => sum + r.delta, 0);
    const summary = reversalSummary(rows);

    const loadPreview = async () => {
        setDone(null);
        const { data } = await act.run('reversal_preview', () => buildReversalPreviewParams(from, to));
        setPreview(data ? { data, from, to } : null);
    };

    const confirm = async () => {
        // Exactly the changes the owner saw: the ids come from the preview, never from a new lookup.
        const previewed = rows.length;
        const { data } = await act.run('reversal_confirm', () => buildReversalConfirmParams(rows.map((r) => r.id)));
        setAsking(false);
        if (data) {
            setDone({ result: data, previewed });
            setPreview(null);
        }
    };

    return (
        <div>
            <h3 className="text-base font-semibold text-[var(--color-foreground)]">Reverse changes already sent to Shopify</h3>
            <p className="mt-1 text-sm text-[var(--color-muted)]">
                Pick a time range (up to {MAX_REVERSAL_SPAN_DAYS} days). You will see every change sent in that range before anything is queued. Each reversal is sent to Shopify as an opposite
                adjustment. For items with sync on, RavenPOS follows Shopify&rsquo;s new count, so the RavenPOS count moves too. For items with sync off, only Shopify changes and the RavenPOS
                count is kept.
            </p>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Input label="From" type="datetime-local" value={from} onChange={(e) => {
                        setFrom(e.target.value);
                        setPreview(null);
                    }}
                />
                <Input label="To" type="datetime-local" value={to} onChange={(e) => {
                        setTo(e.target.value);
                        setPreview(null);
                    }}
                />
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => void loadPreview()} disabled={act.anyBusy} isLoading={act.pending === 'reversal_preview'}>
                    Preview changes
                </Button>
                <Button onClick={() => setAsking(true)} disabled={act.anyBusy || rows.length === 0}>
                    Reverse {rows.length} changes
                </Button>
            </div>

            {preview && (
                <div className="mt-3">
                    <p className="text-sm font-medium text-[var(--color-foreground)]">
                        {rows.length} changes found between {formatWhen(preview.from)} and {formatWhen(preview.to)}, adding up to {formatChange(net)}.
                    </p>
                    <ul className="mt-1 text-sm text-[var(--color-muted)]">
                        <li>
                            Items with sync on: {summary.syncOn.count} changes ({formatChange(summary.syncOn.net)}). Both the Shopify count and the RavenPOS count change.
                        </li>
                        <li>
                            Items with sync off: {summary.syncOff.count} changes ({formatChange(summary.syncOff.net)}). Only the Shopify count changes.
                        </li>
                    </ul>
                    {preview.data.truncated && (
                        <Notice tone="warning">Only the first {rows.length} changes are listed. Reversing now covers just these; choose a shorter range to see the rest.</Notice>
                    )}
                    {rows.length > 0 && (
                        <ul className="mt-2 max-h-72 divide-y divide-[var(--color-border)] overflow-y-auto rounded-lg border border-[var(--color-border)]">
                            {rows.map((r) => (
                                <li key={r.id} className="px-3 py-2 text-sm">
                                    <span className="font-medium text-[var(--color-foreground)]">{itemLabel(r)}</span>
                                    <span className="block text-[var(--color-muted)]">
                                        {formatChange(r.delta)} sent {formatWhen(r.sentAt)}. {r.syncEnabled ? 'Sync on: RavenPOS changes too.' : 'Sync off: only Shopify changes.'}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            {done && (
                <div className="mt-3">
                    <Notice tone={done.result.failed.length > 0 ? 'warning' : 'success'}>
                        {done.result.queued} of {done.previewed} reversals queued.
                        {done.result.failed.length > 0 && ' Some changes could not be reversed, so things changed since the preview. Preview again to see what is left.'}
                    </Notice>
                    {done.result.failed.length > 0 && (
                        <ul className="mt-2 space-y-1 text-sm text-[var(--color-muted)]">
                            {done.result.failed.map((f) => (
                                <li key={f.id}>{f.reason}</li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
            <ActionError message={asking ? null : act.error} />

            <ConfirmDialog
                isOpen={asking}
                title="Reverse changes"
                lines={[
                    `${rows.length} changes sent between ${formatWhen(preview?.from ?? null)} and ${formatWhen(preview?.to ?? null)} will be reversed.`,
                    `They add up to ${formatChange(net)}, so Shopify will receive ${formatChange(-net)} in total.`,
                    `${summary.syncOn.count} are for items with sync on: Shopify changes, and RavenPOS follows Shopify's new count, so the RavenPOS count moves too.`,
                    `${summary.syncOff.count} are for items with sync off: only Shopify changes. The RavenPOS count is kept.`,
                ]}
                confirmLabel={`Reverse ${rows.length} changes`}
                onConfirm={() => void confirm()}
                onCancel={() => {
                    setAsking(false);
                    act.setError(null);
                }}
                isBusy={act.pending === 'reversal_confirm'}
                danger
            >
                <ActionError message={act.error} />
            </ConfirmDialog>
        </div>
    );
}

function RestorePart({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const now = useNow();
    const [batchId, setBatchId] = useState('');
    const [voidPending, setVoidPending] = useState(false);
    const [asking, setAsking] = useState(false);
    const [typed, setTyped] = useState('');
    const [done, setDone] = useState<AdminActionResult['restore'] | null>(null);

    const gate = restoreGate(sync.status, now);
    const batches = sync.snapshots;
    // Only a point that is in the list right now can be restored; the id sent is the id of that point.
    const chosen = batches.find((b) => b.batchId === batchId) ?? null;

    const restore = async () => {
        const { data } = await act.run('restore', () => buildRestoreParams(chosen?.batchId ?? '', voidPending, typed));
        if (data) {
            setDone(data);
            setAsking(false);
            setTyped('');
        }
    };

    return (
        <div>
            <h3 className="text-base font-semibold text-[var(--color-foreground)]">Restore a recovery point</h3>
            <p className="mt-1 text-sm text-[var(--color-muted)]">
                Puts RavenPOS counts and Shopify links back to how they were at a recovery point. There is no way to turn sync off for a single item: to roll back, restore.
            </p>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-[var(--color-foreground)]">
                <li>Pause sync.</li>
                <li>Wait at least {RESTORE_WAIT_MINUTES} minutes so changes in progress can finish.</li>
                <li>Choose a recovery point and restore.</li>
            </ol>

            <div className="mt-3">
                <Select
                    label="Recovery point"
                    value={batchId}
                    onChange={(e) => setBatchId(e.target.value)}
                    placeholder="Choose a recovery point"
                    options={batches.map((b) => ({ value: b.batchId, label: `${formatWhen(b.createdAt)}: ${snapshotKindText(b.kind)} (${b.items} items)` }))}
                />
            </div>
            <label className="mt-3 flex items-start gap-2 text-sm text-[var(--color-foreground)]">
                <input type="checkbox" checked={voidPending} onChange={(e) => setVoidPending(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0" />
                <span>Also discard changes that have not reached Shopify yet (made since the recovery point).</span>
            </label>
            <div className="mt-3">
                <Button variant="danger" onClick={() => setAsking(true)} disabled={act.anyBusy || !gate.allowed || chosen === null}>
                    Restore this recovery point
                </Button>
            </div>
            {!gate.allowed && (
                <p className="mt-2 text-sm text-[var(--color-muted)]">
                    {gate.reason}
                    {gate.waitUntil ? ` You can restore after ${formatWhen(gate.waitUntil)}.` : ''}
                </p>
            )}

            {done && (
                <Notice tone="success">
                    Restored {done.restored} items. {done.unvoided} discarded changes were brought back and {done.voided} were discarded. Sync is paused. To undo this restore, restore recovery
                    point <span className="break-all font-mono text-xs">{done.pre_restore_batch_id}</span>.
                </Notice>
            )}
            <ActionError message={asking ? null : act.error} />

            <ConfirmDialog
                isOpen={asking}
                title="Restore a recovery point"
                lines={[
                    chosen ? `Items go back to the recovery point saved ${formatWhen(chosen.createdAt)} (${chosen.items} items).` : 'No recovery point chosen.',
                    chosen ? `Recovery point: ${chosen.batchId}` : '',
                    voidPending
                        ? 'Changes that have not reached Shopify yet (made since the recovery point) will be discarded.'
                        : 'Changes that have not reached Shopify yet will be kept.',
                    // True whichever way the box is ticked: a restore always brings back what was discarded after the point.
                    'Changes that were discarded after the recovery point, and that the point lists, will be brought back and sent to Shopify when sync resumes.',
                    'Sync stays paused afterwards. A new recovery point of today’s state is saved first, so you can undo the restore.',
                ].filter((l) => l !== '')}
                confirmLabel="Restore"
                onConfirm={() => void restore()}
                onCancel={() => {
                    setAsking(false);
                    setTyped('');
                    act.setError(null);
                }}
                isBusy={act.pending === 'restore'}
                confirmDisabled={typed !== RESTORE_CONFIRMATION}
                danger
            >
                <div className="mt-4">
                    <Input label={`Type ${RESTORE_CONFIRMATION} to confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />
                    <ActionError message={act.error} />
                </div>
            </ConfirmDialog>
        </div>
    );
}

export function UndoSection({ sync }: { sync: ShopifySync }) {
    const latest = sync.snapshots[0] ?? null;
    return (
        <Section title="Undo" description="Reverse changes that were sent, or go back to a recovery point.">
            <p className="text-sm text-[var(--color-muted)]">
                {latest ? (
                    <>
                        Latest recovery point: <span className="break-all font-mono text-xs text-[var(--color-foreground)]">{latest.batchId}</span>, saved {formatWhen(latest.createdAt)} (
                        {snapshotKindText(latest.kind).toLowerCase()}, {latest.items} items).
                    </>
                ) : (
                    'No recovery point is saved yet.'
                )}
            </p>
            <div className="mt-5 space-y-8">
                <ReversalPart sync={sync} />
                <div className="border-t border-[var(--color-border)] pt-6">
                    <RestorePart sync={sync} />
                </div>
            </div>
        </Section>
    );
}
