import type { ReactNode } from 'react';
import { Button } from '../../ui/Button';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { buildLinkPreviewParams, type AdminActionResult } from '../../../lib/shopifySyncAdmin';
import { linkPreviewCsv, linkPreviewCounts, matchedBySku, matchedHelp } from '../../../lib/shopifySyncView';
import { packLinkText, previewPacks } from '../../../lib/packs';
import { ActionError } from './shared';
import { useSectionAction } from './sectionHelpers';

export type LoadedPreview = AdminActionResult['link_preview'];

const SHOWN = 100;

function downloadText(filename: string, text: string) {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function Group({ title, count, help, children }: { title: string; count: number; help: string; children: ReactNode }) {
    return (
        <details className="rounded-lg border border-[var(--color-border)] px-3 py-2">
            <summary className="flex cursor-pointer flex-wrap items-baseline justify-between gap-2 text-sm font-medium text-[var(--color-foreground)]">
                <span>
                    {title}: {count}
                </span>
                <span className="text-xs font-normal text-[var(--color-muted)]">{help}</span>
            </summary>
            {count === 0 ? (
                <p className="mt-2 text-sm text-[var(--color-muted)]">None.</p>
            ) : (
                <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto text-sm">
                    {children}
                    {count > SHOWN && <li className="text-[var(--color-muted)]">Showing the first {SHOWN}. Download the file for the full list.</li>}
                </ul>
            )}
        </details>
    );
}

export function PreviewStage({ sync, preview, onPreview }: { sync: ShopifySync; preview: LoadedPreview | null; onPreview: (p: LoadedPreview) => void }) {
    const act = useSectionAction(sync);

    const load = async () => {
        const { data } = await act.run('link_preview', () => buildLinkPreviewParams());
        if (data) onPreview(data);
    };

    const p = preview?.preview;
    const counts = p ? linkPreviewCounts(p) : null;
    // An older deployed function does not send packs.
    const packList = p ? previewPacks(p) : [];

    return (
        <div>
            <p className="text-sm text-[var(--color-muted)]">Compares each RavenPOS SKU with the Shopify barcode, or with the Shopify SKU where the barcode is blank. Nothing is changed.</p>
            <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => void load()} disabled={act.anyBusy} isLoading={act.pending === 'link_preview'}>
                    {preview ? 'Run the preview again' : 'Run the preview'}
                </Button>
                {preview && (
                    <Button variant="ghost" onClick={() => downloadText('shopify-link-preview.csv', linkPreviewCsv(preview.preview))}>
                        Download CSV
                    </Button>
                )}
            </div>
            {p && counts && (
                <div className="mt-4 space-y-2">
                    <Group
                        title="Matched"
                        count={counts.matched}
                        help={matchedHelp(counts)}
                    >
                        {p.matched.slice(0, SHOWN).map((m) => (
                            <li key={m.item.id}>
                                {m.item.name} ({m.item.sku}): RavenPOS {m.item.quantity}, Shopify {m.variant.available ?? 'no count'}
                                {m.variant.tracked ? '' : ' (not tracked in Shopify)'}
                                {matchedBySku(m.variant) ? ` (matched by Shopify SKU: ${m.variant.title})` : ''}
                            </li>
                        ))}
                    </Group>
                    <Group title="Only in RavenPOS" count={counts.ravenOnly} help="No Shopify product found">
                        {p.ravenOnly.slice(0, SHOWN).map((i) => (
                            <li key={i.id}>
                                {i.name} ({i.sku || 'no SKU'})
                            </li>
                        ))}
                    </Group>
                    <Group title="Only in Shopify" count={counts.shopifyOnly} help="No RavenPOS item found">
                        {p.shopifyOnly.slice(0, SHOWN).map((v) => (
                            <li key={v.variantId}>
                                {v.title} ({v.barcode || v.sku || 'no barcode'})
                            </li>
                        ))}
                    </Group>
                    <Group title="Duplicate barcodes" count={counts.duplicateBarcodes} help="Several Shopify products share a barcode or SKU, so they are skipped">
                        {p.duplicateBarcodes.slice(0, SHOWN).map((d) => (
                            <li key={d.barcode}>
                                {d.barcode}: {d.variants.length} products
                            </li>
                        ))}
                    </Group>
                    <Group title="No count in Shopify" count={counts.untracked} help="Shopify holds no count for them at the chosen location, so they are skipped">
                        {p.untracked.slice(0, SHOWN).map((u) => (
                            <li key={u.item.id}>
                                {u.item.name} ({u.item.sku})
                            </li>
                        ))}
                    </Group>
                    <Group title="Packs" count={packList.length} help="Shopify bundles that count from a single item">
                        {packList.slice(0, SHOWN).map((k) => (
                            <li key={k.item.id}>{packLinkText(k)}</li>
                        ))}
                    </Group>
                </div>
            )}
            <ActionError message={act.error} />
        </div>
    );
}
