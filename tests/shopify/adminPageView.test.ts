import { describe, expect, it } from 'vitest';
import {
    AdminParamsError,
    PILOT_SIZE,
    adminErrorMessage,
    buildAcknowledgeParams,
    buildResumeConfirmParams,
    buildEnableItemsParams,
    buildLinkParams,
    buildPauseParams,
    buildReversalConfirmParams,
    buildReversalPreviewParams,
    buildRestoreParams,
    buildSaveConfigParams,
    buildVoidParams,
    nextEnableBatch,
    type LinkPreviewData,
} from '../../src/lib/shopifySyncAdmin';
import { plainServerText } from '../../src/lib/shopifySyncText';
import { LINKED_ITEM_MAX, QUEUE_LIMIT, QUEUE_STATUSES_SHOWN, STRANDED_LIMIT, fetchAllPages, linkedItemsFilter, mapStrandedRows } from '../../src/lib/shopifySyncQueries';
import { SHOPIFY_SYNC_CONSIGNOR_ID } from '../../src/lib/syncedQuantity';
import {
    checksMayHaveStopped,
    continueEnablingLabel,
    csvCell,
    listCapNotice,
    strandedCauseText,
    latestSetupSnapshot,
    linkPreviewCounts,
    linkPreviewCsv,
    logDirectionText,
    matchedBySku,
    matchedHelp,
    needsShopifyCheck,
    nextStage,
    parseStatus,
    queueButtons,
    reversalSummary,
    restoreGate,
    rolloutStages,
    shopifyProductUrl,
    skipReasonText,
    type LocalRolloutState,
    type SyncStatus,
} from '../../src/lib/shopifySyncView';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ids = (n: number) => Array.from({ length: n }, (_, i) => id(i + 1));

const status = (over: Partial<SyncStatus> & { paused?: boolean; pausedAt?: string | null } = {}): SyncStatus => ({
    config: { store_name: 'my-shop', location_name: 'Shop', sync_paused: over.paused ?? true, paused_reason: null, paused_at: over.pausedAt ?? null },
    linked: 0,
    enabled: 0,
    outbox: { pending: 0, sending: 0, sent: 0, failed: 0, needs_review: 0, voided: 0 },
    last_push_at: null,
    last_webhook_at: null,
    last_reconcile_at: null,
    last_reconcile_run_at: null,
    stranded: 0,
    open_alerts: 0,
    ...over,
});
const local = (over: Partial<LocalRolloutState> = {}): LocalRolloutState => ({ previewLoaded: false, snapshotCount: 0, ...over });
const states = (s: SyncStatus | null, l = local()) => Object.fromEntries(rolloutStages(s, l).map((x) => [x.id, x.state]));

describe('rolloutStages', () => {
    it('no configuration: only connect is available', () => {
        expect(states(status({ config: null }))).toEqual({
            connect: 'current', preview: 'locked', snapshot: 'locked', link: 'locked', pilot: 'locked', resume: 'locked', rest: 'locked',
        });
        expect(states(null)).toMatchObject({ connect: 'current', preview: 'locked', link: 'locked' });
    });

    it('configuration saved but no recovery point: preview and snapshot are available, link is locked', () => {
        const s = states(status());
        expect(s).toMatchObject({ connect: 'done', preview: 'current', snapshot: 'current', link: 'locked', pilot: 'locked' });
        const link = rolloutStages(status(), local()).find((x) => x.id === 'link')!;
        expect(link.reason).toMatch(/recovery point/i);
    });

    it('a recovery point alone does not unlock link: the preview must have been run in this tab', () => {
        expect(states(status(), local({ snapshotCount: 1 })).link).toBe('locked');
        expect(states(status(), local({ snapshotCount: 1, previewLoaded: true })).link).toBe('current');
    });

    it('linked but none enabled: pilot is available, resume and the rest are locked', () => {
        expect(states(status({ linked: 40 }), local({ snapshotCount: 1 }))).toMatchObject({
            connect: 'done', preview: 'done', snapshot: 'done', link: 'done', pilot: 'current', resume: 'locked', rest: 'locked',
        });
    });

    it('pilot enabled but paused: Resume sync is the next step and the rest stays locked', () => {
        const stages = rolloutStages(status({ linked: 40, enabled: 5 }), local({ snapshotCount: 1 }));
        expect(Object.fromEntries(stages.map((x) => [x.id, x.state]))).toMatchObject({ pilot: 'done', resume: 'current', rest: 'locked' });
        expect(nextStage(stages)?.title).toBe('Resume sync');
        expect(stages.find((x) => x.id === 'resume')!.reason).toMatch(/does nothing while paused/i);
        expect(stages.every((x) => x.syncNote.includes('paused'))).toBe(true);
    });

    it('pilot running: the rest becomes available', () => {
        const stages = rolloutStages(status({ linked: 40, enabled: 5, paused: false }), local({ snapshotCount: 1 }));
        expect(Object.fromEntries(stages.map((x) => [x.id, x.state]))).toMatchObject({ resume: 'done', rest: 'current' });
        expect(stages.every((x) => x.syncNote === 'Sync is running.')).toBe(true);
    });

    it('everything enabled and running: done; paused again: Resume sync is the next step again', () => {
        const done = rolloutStages(status({ linked: 40, enabled: 40, paused: false }), local({ snapshotCount: 1 }));
        expect(done.every((x) => x.state === 'done')).toBe(true);
        expect(nextStage(done)).toBeNull();
        const paused = rolloutStages(status({ linked: 40, enabled: 40, paused: true }), local({ snapshotCount: 1 }));
        expect(nextStage(paused)?.id).toBe('resume');
    });

    it('a fully rolled-out store that is paused shows the rest as Done (done is decided before paused)', () => {
        const stages = rolloutStages(status({ linked: 40, enabled: 40, paused: true }), local({ snapshotCount: 1 }));
        expect(stages.find((x) => x.id === 'rest')!.state).toBe('done');
    });

    it('the locked reason for the rest tells "watch the pilot first" from "paused, resolve it first"', () => {
        const pilot = rolloutStages(status({ linked: 40, enabled: 5 }), local({ snapshotCount: 1 })).find((x) => x.id === 'rest')!;
        expect(pilot.state).toBe('locked');
        expect(pilot.reason).toMatch(/resume sync and watch/i);
        const pausedAfterRunning = rolloutStages(
            status({ linked: 40, enabled: 5, last_push_at: '2026-12-10T10:00:00Z', config: { store_name: 's', location_name: 'l', sync_paused: true, paused_reason: 'Too many mismatches', paused_at: null } }),
            local({ snapshotCount: 1 }),
        ).find((x) => x.id === 'rest')!;
        expect(pausedAfterRunning.reason).toMatch(/Sync is paused \(Too many mismatches\)/);
        expect(pausedAfterRunning.reason).toMatch(/resolve that and resume before enabling more/i);
    });

    it('labels the continue button with the number of remaining items', () => {
        expect(continueEnablingLabel(12)).toBe('Continue enabling 12 remaining items');
        expect(continueEnablingLabel(1)).toBe('Continue enabling 1 remaining item');
    });

    it('done comes from the server counts, not from this tab (a reload shows the truth)', () => {
        const s = states(status({ linked: 40, enabled: 5 }), local());
        expect(s).toMatchObject({ preview: 'done', link: 'done', pilot: 'done' });
    });
});

describe('parseStatus', () => {
    it('reads the status answer and treats a missing paused flag as paused', () => {
        const parsed = parseStatus({ config: { store_name: 'a', location_name: 'b' }, linked: '3', enabled: 1, outbox: { failed: 2 }, stranded: 4, open_alerts: 5 });
        expect(parsed?.config?.sync_paused).toBe(true);
        expect(parsed).toMatchObject({ linked: 3, enabled: 1, stranded: 4, open_alerts: 5, outbox: { failed: 2, pending: 0 } });
    });
    it('returns null for a non-object and a null config for none', () => {
        expect(parseStatus(null)).toBeNull();
        expect(parseStatus([])).toBeNull();
        expect(parseStatus({ config: null })?.config).toBeNull();
    });
});

describe('params builders', () => {
    it('the pilot is limited to 5 items; the rest may be up to 600', () => {
        expect(buildEnableItemsParams(ids(PILOT_SIZE), 'pilot').itemIds).toHaveLength(5);
        expect(() => buildEnableItemsParams(ids(PILOT_SIZE + 1), 'pilot')).toThrow(AdminParamsError);
        expect(buildEnableItemsParams(ids(600), 'batch').itemIds).toHaveLength(600);
        expect(() => buildEnableItemsParams(ids(601), 'batch')).toThrow(AdminParamsError);
        expect(() => buildEnableItemsParams([], 'pilot')).toThrow(AdminParamsError);
        expect(() => buildEnableItemsParams([id(1), id(1)], 'batch')).toThrow(/twice/);
        expect(() => buildEnableItemsParams(['x'], 'batch')).toThrow(AdminParamsError);
    });

    it('splits a long list for repeated calls', () => {
        expect(nextEnableBatch(ids(650))).toMatchObject({ remaining: 50 });
        expect(nextEnableBatch(ids(650)).batch).toHaveLength(600);
        expect(nextEnableBatch(ids(3))).toMatchObject({ remaining: 0 });
    });

    it('restore needs RESTORE typed exactly', () => {
        expect(buildRestoreParams(id(1), true, 'RESTORE')).toEqual({ batchId: id(1), voidPending: true });
        for (const typed of ['restore', 'Restore', ' RESTORE', 'RESTORE ', '', 'RESTOR']) {
            expect(() => buildRestoreParams(id(1), false, typed)).toThrow(AdminParamsError);
        }
        expect(() => buildRestoreParams(null, false, 'RESTORE')).toThrow(AdminParamsError);
    });

    it('link needs a recovery point and a preview fingerprint', () => {
        expect(() => buildLinkParams(null, 'a'.repeat(64))).toThrow(/recovery point/);
        expect(() => buildLinkParams(id(1), null)).toThrow(/preview/);
        expect(buildLinkParams(id(1), 'a'.repeat(64))).toEqual({ batchId: id(1), previewHash: 'a'.repeat(64) });
    });

    it('pause trims the reason and refuses an empty or long one', () => {
        expect(buildPauseParams('  checking ')).toEqual({ reason: 'checking' });
        expect(() => buildPauseParams('   ')).toThrow(AdminParamsError);
        expect(() => buildPauseParams('x'.repeat(201))).toThrow(AdminParamsError);
    });

    it('discarding a change always sends a reason', () => {
        expect(buildVoidParams(id(1), '').reason).toMatch(/Discarded/);
        expect(buildVoidParams(id(1), ' double sale ').reason).toBe('double sale');
    });

    it('save_config sends the typed store text (the server normalises it) and the location as digits', () => {
        expect(buildSaveConfigParams(' https://My-Shop.myshopify.com/admin ', { id: 'gid://shopify/Location/9', name: ' Shop ' })).toEqual({
            storeName: 'https://My-Shop.myshopify.com/admin',
            locationId: '9',
            locationName: 'Shop',
        });
        expect(() => buildSaveConfigParams('x', null)).toThrow(AdminParamsError);
        expect(() => buildSaveConfigParams('  ', { id: '1', name: 'a' })).toThrow(AdminParamsError);
    });

    it('reversal: ISO range within 31 days, from before to, confirm sends the previewed ids', () => {
        const p = buildReversalPreviewParams('2026-12-01T09:00', '2026-12-05T09:00');
        expect(p.from < p.to).toBe(true);
        expect(p.from).toMatch(/Z$/);
        expect('itemId' in p).toBe(false);
        expect(buildReversalPreviewParams('2026-12-01T09:00', '2026-12-05T09:00', id(3)).itemId).toBe(id(3));
        expect(() => buildReversalPreviewParams('2026-12-05T09:00', '2026-12-01T09:00')).toThrow(/before/);
        expect(() => buildReversalPreviewParams('2026-10-01T09:00', '2026-12-05T09:00')).toThrow(/31/);
        expect(() => buildReversalPreviewParams('', '2026-12-05T09:00')).toThrow(AdminParamsError);
        expect(buildReversalConfirmParams([id(1), id(2)])).toEqual({ ids: [id(1), id(2)] });
        expect(() => buildReversalConfirmParams([])).toThrow(AdminParamsError);
    });

    it('acknowledging takes 1 to 200 alert ids', () => {
        expect(buildAcknowledgeParams(ids(200)).ids).toHaveLength(200);
        expect(() => buildAcknowledgeParams(ids(201))).toThrow(AdminParamsError);
        expect(() => buildAcknowledgeParams([])).toThrow(AdminParamsError);
    });
});

describe('adminErrorMessage', () => {
    const httpError = (status: number, body: unknown) => ({ name: 'FunctionsHttpError', message: 'Edge Function returned a non-2xx status code', context: { status, json: async () => body } });

    it("shows the server's message verbatim", async () => {
        expect(await adminErrorMessage(httpError(400, { error: 'Pause and roll back item sync before changing the store or location' }))).toBe(
            'Pause and roll back item sync before changing the store or location',
        );
        expect(await adminErrorMessage(httpError(400, { error: 'Preview is out of date' }))).toBe('Preview is out of date');
    });

    it('says the service could not be reached when there was no answer or the answer was not the function\'s', async () => {
        expect(await adminErrorMessage({ name: 'FunctionsFetchError', message: 'Failed to send a request to the Edge Function' })).toBe('Could not reach the sync service');
        expect(await adminErrorMessage({ name: 'FunctionsRelayError', message: 'x' })).toBe('Could not reach the sync service');
        expect(await adminErrorMessage(httpError(404, { message: 'Function not found' }))).toBe('Could not reach the sync service');
        expect(await adminErrorMessage(httpError(502, 'bad gateway'))).toBe('Could not reach the sync service');
        expect(await adminErrorMessage(new TypeError('Failed to fetch'))).toBe('Could not reach the sync service');
    });

    it('falls back for anything else', async () => {
        expect(await adminErrorMessage(null)).toMatch(/went wrong/);
        expect(await adminErrorMessage(new Error('boom'))).toBe('boom');
    });
});

describe('Shopify links', () => {
    it('builds the product link from a valid store name and a numeric id or gid', () => {
        expect(shopifyProductUrl('my-shop', '123')).toBe('https://my-shop.myshopify.com/admin/products/123');
        expect(shopifyProductUrl('my-shop', 'gid://shopify/Product/456')).toBe('https://my-shop.myshopify.com/admin/products/456');
    });
    it('renders no link for an invalid store name or id', () => {
        for (const store of ['', 'My-Shop', '-x', 'a.b', 'evil.com/x', 'a b', 'x'.repeat(61), 'a@b']) expect(shopifyProductUrl(store, '1')).toBeNull();
        for (const pid of ['', 'abc', '1/2', 'gid://shopify/Variant/1', '1 2', '123456789012345678901', '../1']) expect(shopifyProductUrl('my-shop', pid)).toBeNull();
        expect(shopifyProductUrl(null, '1')).toBeNull();
        expect(shopifyProductUrl('my-shop', null)).toBeNull();
    });
});

describe('spreadsheet download', () => {
    it('prefixes formula starters (= + - @ tab CR) with an apostrophe and escapes quotes', () => {
        for (const start of ['=SUM(A1)', '+1', '-1', '@x', '\tx', '\rx']) {
            expect(csvCell(start).replace(/^"/, '')).toMatch(/^'/);
        }
        expect(csvCell('say "hi"')).toBe('"say ""hi"""');
        expect(csvCell('a,b')).toBe('"a,b"');
        expect(csvCell('safe')).toBe('safe');
        for (const start of ['  =SUM(A1)', ' +1', '  -1', ' \t@x']) {
            expect(csvCell(start).replace(/^"/, '')).toMatch(/^'/);
        }
        expect(csvCell('a = b')).toBe('a = b');
        expect(csvCell(null)).toBe('');
        expect(csvCell(7)).toBe('7');
    });

    it('builds the whole file from the preview, defusing a hostile name', () => {
        const item = { id: id(1), sku: '=cmd|x', name: '@evil "name"', quantity: 3 };
        const variant = { productId: '1', variantId: '2', inventoryItemId: '3', barcode: '+9', sku: 's', title: 't', tracked: true, available: 4, levelUpdatedAt: null, pack: null, multiComponent: false, isBundle: false };
        const preview: LinkPreviewData = { matched: [{ item, variant }], ravenOnly: [item], shopifyOnly: [variant], duplicateBarcodes: [], untracked: [], packs: [] };
        const lines = linkPreviewCsv(preview).split('\n');
        expect(lines[0]).toBe('group,sku,barcode,name,ravenpos_count,shopify_count,shopify_name,matched_by');
        expect(lines).toHaveLength(4);
        expect(lines[1]).toBe(`Matched,'=cmd|x,'+9,"'@evil ""name""",3,4,t,barcode`);
        expect(lines.slice(1).every((l) => !/(^|,)[=+@-]/.test(l.replace(/'[=+@-]/g, '')))).toBe(true);
    });

    it('marks matches Shopify does not track, counts them, and names the no-count group for what it is', () => {
        const item = (n: number) => ({ id: id(n), sku: `S${n}`, name: `Item ${n}`, quantity: 100 });
        const variant = (n: number, tracked: boolean, available: number | null) => ({
            productId: 'p', variantId: `v${n}`, inventoryItemId: `i${n}`, barcode: `S${n}`, sku: null, title: 't', tracked, available, levelUpdatedAt: null, pack: null, multiComponent: false, isBundle: false,
        });
        const preview: LinkPreviewData = {
            matched: [
                { item: item(1), variant: variant(1, true, 4) },
                { item: item(2), variant: variant(2, false, -86) },
                { item: item(3), variant: variant(3, false, 0) },
            ],
            ravenOnly: [],
            shopifyOnly: [],
            duplicateBarcodes: [],
            untracked: [{ item: item(4), variant: variant(4, false, null) }],
        };
        expect(linkPreviewCounts(preview)).toEqual({ matched: 3, matchedNotTracked: 2, matchedBySku: 0, ravenOnly: 0, shopifyOnly: 0, duplicateBarcodes: 0, untracked: 1 });
        expect(linkPreviewCsv(preview).split('\n').slice(1)).toEqual([
            'Matched,S1,S1,Item 1,100,4,t,barcode',
            "Matched (not tracked in Shopify),S2,S2,Item 2,100,'-86,t,barcode",
            'Matched (not tracked in Shopify),S3,S3,Item 3,100,0,t,barcode',
            'No count in Shopify,S4,S4,Item 4,100,,t,',
        ]);
    });

    it('says which matches were made through the Shopify SKU and shows the Shopify name beside the RavenPOS one', () => {
        const item = { id: id(1), sku: '809581213010', name: 'Prabhuji Devi', quantity: 100 };
        const bySku = { productId: 'p', variantId: 'v1', inventoryItemId: 'i1', barcode: '  ', sku: '809581213010', title: 'Devi incense', tracked: true, available: 6, levelUpdatedAt: null, pack: null, multiComponent: false, isBundle: false };
        const preview: LinkPreviewData = { matched: [{ item, variant: bySku }], ravenOnly: [item], shopifyOnly: [bySku], duplicateBarcodes: [], untracked: [], packs: [] };
        expect(matchedBySku(bySku)).toBe(true);
        expect(matchedBySku({ ...bySku, barcode: 'X' })).toBe(false);
        expect(linkPreviewCounts(preview).matchedBySku).toBe(1);
        expect(matchedHelp({ matchedNotTracked: 0, matchedBySku: 0 })).toBe("Will be linked and take Shopify's count");
        expect(matchedHelp({ matchedNotTracked: 2, matchedBySku: 1 })).toMatch(/^Will be linked and take Shopify's count\. 2 not tracked in Shopify: .*\. 1 matched by Shopify SKU because the barcode is blank/);
        expect(linkPreviewCsv(preview).split('\n').slice(1)).toEqual([
            'Matched,809581213010,  ,Prabhuji Devi,100,6,Devi incense,Shopify SKU',
            'Only in RavenPOS,809581213010,,Prabhuji Devi,100,,,',
            'Only in Shopify,809581213010,  ,Devi incense,,6,Devi incense,',
        ]);
    });
});

describe('labels and queue buttons', () => {
    it('explains every enable skip reason in words', () => {
        for (const r of ['wrong_vendor', 'not_linked', 'untracked', 'no_count', 'already_enabled', 'missing_in_shopify', 'not_attempted']) {
            expect(skipReasonText(r)).not.toBe(r);
            expect(skipReasonText(r)).not.toMatch(/_/);
        }
        expect(skipReasonText('Item is not synced with Shopify')).toBe('Item is not synced with Shopify');
    });

    it('allows each button only for the statuses the server accepts', () => {
        const failed = queueButtons({ status: 'failed', had_unknown_outcome: false });
        expect([failed.retry.enabled, failed.resolve.enabled, failed.discard.enabled]).toEqual([true, false, true]);
        const unknown = queueButtons({ status: 'failed', had_unknown_outcome: true });
        expect([unknown.retry.enabled, unknown.discard.enabled]).toEqual([false, true]);
        expect(unknown.retry.reason).toMatch(/Shopify/);
        expect([unknown.resolve.enabled]).toEqual([true]);
        expect(needsShopifyCheck({ status: 'failed', had_unknown_outcome: true })).toBe(true);
        expect(needsShopifyCheck({ status: 'failed', had_unknown_outcome: false })).toBe(false);
        const review = queueButtons({ status: 'needs_review' });
        expect([review.retry.enabled, review.resolve.enabled, review.discard.enabled]).toEqual([false, true, true]);
        for (const st of ['sent', 'voided', 'sending']) {
            const b = queueButtons({ status: st });
            expect([b.retry.enabled, b.resolve.enabled, b.discard.enabled]).toEqual([false, false, false]);
            expect(b.discard.reason).not.toBe('');
        }
    });
});

describe('restoreGate', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    it('is disabled with a reason while sync is running', () => {
        const g = restoreGate(status({ paused: false }), now);
        expect(g.allowed).toBe(false);
        expect(g.reason).toMatch(/Pause sync first/);
    });
    it('needs two minutes after pausing', () => {
        expect(restoreGate(status({ pausedAt: '2026-12-10T11:59:00Z' }), now)).toMatchObject({ allowed: false, waitUntil: '2026-12-10T12:01:00.000Z' });
        expect(restoreGate(status({ pausedAt: '2026-12-10T11:58:00Z' }), now).allowed).toBe(true);
        expect(restoreGate(status({ pausedAt: null }), now).allowed).toBe(true);
    });
    it('is disabled without a configuration', () => {
        expect(restoreGate(null, now).allowed).toBe(false);
        expect(restoreGate(status({ config: null }), now).allowed).toBe(false);
    });
});


describe('stranded changes come from the server list', () => {
    it('the queue reads only failed and needs-review rows itself, never waiting ones', () => {
        expect([...QUEUE_STATUSES_SHOWN]).toEqual(['failed', 'needs_review']);
        expect(QUEUE_LIMIT).toBe(200);
        expect(STRANDED_LIMIT).toBe(200);
    });

    it('maps the rows the database function returns', () => {
        const rows = mapStrandedRows([
            { id: 'a', item_id: 'i', sku: 'S', name: 'N', delta: -2, created_at: '2026-12-10T10:00:00Z', reason: null, is_reversal: false, shopify_inventory_item_id: 'inv', cause: 'sync_off' },
            { id: 'b', item_id: null, sku: null, name: null, delta: 1, created_at: '2026-12-10T10:01:00Z', reason: 'reversal', is_reversal: true, shopify_inventory_item_id: 'inv2', cause: 'item_gone' },
        ]);
        expect(rows).toEqual([
            { id: 'a', itemId: 'i', sku: 'S', name: 'N', delta: -2, createdAt: '2026-12-10T10:00:00Z', reason: null, isReversal: false, shopifyInventoryItemId: 'inv', cause: 'sync_off' },
            { id: 'b', itemId: null, sku: null, name: null, delta: 1, createdAt: '2026-12-10T10:01:00Z', reason: 'reversal', isReversal: true, shopifyInventoryItemId: 'inv2', cause: 'item_gone' },
        ]);
        expect(mapStrandedRows(null)).toEqual([]);
    });

    it('states the actual cause in words, one per cause the server reports', () => {
        const texts = ['item_gone', 'not_configured', 'other_vendor', 'sync_off', 'linked_elsewhere'].map(strandedCauseText);
        expect(new Set(texts).size).toBe(5);
        expect(strandedCauseText('sync_off')).toMatch(/sync turned off/i);
        expect(strandedCauseText('linked_elsewhere')).toMatch(/different Shopify item/i);
        expect(strandedCauseText('other_vendor')).toMatch(/another vendor/i);
        expect(strandedCauseText('item_gone')).toMatch(/no longer exists/i);
        for (const t of texts) expect(t).not.toMatch(/_|outbox|reconcile/i);
        expect(strandedCauseText('brand_new_cause')).toMatch(/never be sent/i);
    });

    it('a waiting change can be discarded only when the server listed it as stranded', () => {
        expect(queueButtons({ status: 'pending' }).discard.enabled).toBe(false);
        expect(queueButtons({ status: 'pending', stranded: false }).discard.enabled).toBe(false);
        const stranded = queueButtons({ status: 'pending', stranded: true });
        expect(stranded.discard.enabled).toBe(true);
        expect([stranded.retry.enabled, stranded.resolve.enabled]).toEqual([false, false]);
    });

    it('says when a list was cut at its limit', () => {
        expect(listCapNotice(199, 200, 'failed or needs-review changes')).toBeNull();
        expect(listCapNotice(200, 200, 'failed or needs-review changes')).toMatch(/Only the newest 200 failed or needs-review changes are shown/);
    });
});

describe('recovery points and activity labels', () => {
    it('the latest setup point is the newest one of kind setup, whatever the list order', () => {
        const list = [
            { batchId: 'a', createdAt: '2026-12-10T12:00:00Z', kind: 'pre_enable' },
            { batchId: 'b', createdAt: '2026-12-09T12:00:00Z', kind: 'setup' },
            { batchId: 'c', createdAt: '2026-12-10T08:00:00Z', kind: 'setup' },
        ];
        expect(latestSetupSnapshot(list)?.batchId).toBe('c');
        expect(latestSetupSnapshot(list.filter((b) => b.kind !== 'setup'))).toBeNull();
    });

    it('labels the directions the database writes, with no raw identifier', () => {
        for (const d of ['webhook_from_shopify', 'push_to_shopify', 'reconcile', 'enable', 'restore']) {
            const text = logDirectionText(d);
            expect(text).not.toBe(d);
            expect(text).not.toMatch(/_|reconcile/);
        }
        expect(logDirectionText('something_new')).toBe('Something new');
    });
});

describe('summary of a reversal preview', () => {
    it('splits the changes by whether sync is on for the item', () => {
        const row = (n: number, delta: number, syncEnabled: boolean) => ({ id: id(n), itemId: id(n), sku: 's', name: 'n', delta, sentAt: '2026-12-10T10:00:00Z', reason: null, syncEnabled });
        expect(reversalSummary([row(1, -2, true), row(2, 3, true), row(3, -4, false)])).toEqual({ syncOn: { count: 2, net: 1 }, syncOff: { count: 1, net: -4 } });
        expect(reversalSummary([])).toEqual({ syncOn: { count: 0, net: 0 }, syncOff: { count: 0, net: 0 } });
    });
});

describe('check against Shopify warning', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const running = (last: string | null) => status({ paused: false, last_reconcile_run_at: last });
    it('warns when sync is running and the last check was more than 45 minutes ago, or never', () => {
        expect(checksMayHaveStopped(running(null), now)).toBe(true);
        expect(checksMayHaveStopped(running('2026-12-10T11:14:00Z'), now)).toBe(true);
        expect(checksMayHaveStopped(running('2026-12-10T11:16:00Z'), now)).toBe(false);
    });
    it('does not warn while paused or without a connection', () => {
        expect(checksMayHaveStopped(status({ paused: true }), now)).toBe(false);
        expect(checksMayHaveStopped(status({ config: null }), now)).toBe(false);
        expect(checksMayHaveStopped(null, now)).toBe(false);
    });
    it('reads the new status field', () => {
        expect(parseStatus({ config: null, last_reconcile_run_at: '2026-12-10T11:00:00Z' })?.last_reconcile_run_at).toBe('2026-12-10T11:00:00Z');
    });
});

describe('resume confirmation builder', () => {
    it('sends the preview fingerprint and refuses without one', () => {
        expect(buildResumeConfirmParams('a'.repeat(64))).toEqual({ previewHash: 'a'.repeat(64) });
        expect(() => buildResumeConfirmParams(null)).toThrow(AdminParamsError);
        expect(() => buildResumeConfirmParams('nope')).toThrow(AdminParamsError);
    });
});

describe('linked items come from the synced vendor only, every page', () => {
    it('filters by the synced vendor', () => {
        expect(linkedItemsFilter()).toEqual({ consignor_id: SHOPIFY_SYNC_CONSIGNOR_ID });
    });
    it('reads pages until a short one and reports no cap', async () => {
        const calls: [number, number][] = [];
        const res = await fetchAllPages(
            async (from, to) => {
                calls.push([from, to]);
                return Array.from({ length: from === 0 ? 3 : 1 }, (_, i) => from + i);
            },
            3,
            100,
        );
        expect(res).toEqual({ rows: [0, 1, 2, 3], capped: false });
        expect(calls).toEqual([[0, 2], [3, 5]]);
    });
    it('stops at the cap and says so instead of cutting silently', async () => {
        const res = await fetchAllPages(async (from) => Array.from({ length: 3 }, (_, i) => from + i), 3, 7);
        expect(res.capped).toBe(true);
        expect(res.rows).toHaveLength(7);
        expect(LINKED_ITEM_MAX).toBeGreaterThan(1000);
    });
});

describe('server messages in the page vocabulary', () => {
    it.each([
        ['Outbox row not found: 0000', 'Change not found'],
        ['Outbox row is not awaiting review: 0000', 'This change is not waiting for review'],
        ['Outbox row cannot be retried: 0000', 'This change cannot be tried again'],
        ['Outbox row is voided: 0000', 'This change was discarded'],
        ['Snapshot batch not found', 'Recovery point not found'],
        ['Snapshot required before linking', 'Save a recovery point before linking'],
        ['Item is not in the snapshot batch: 0000', 'Item is not in the recovery point'],
    ])('rewrites %s', (server, expected) => {
        expect(plainServerText(server)).toBe(expected);
    });
    it('rewrites the other internal words and leaves plain text alone', () => {
        expect(plainServerText('Too many outbox rows')).toBe('Too many queue rows');
        expect(plainServerText('Reconcile found 30 mismatched items')).toBe('A check against Shopify found 30 mismatched items');
        expect(plainServerText('Reconciliation stopped')).not.toMatch(/reconcil/i);
        expect(plainServerText('Preview is out of date \u2014 preview again')).toBe('Preview is out of date \u2014 preview again');
    });
});

describe('pack alert words', () => {
    it('has words for the pack_unsupported alert kind', async () => {
        const { PACK_ALERT_WORDS } = await import('../../src/lib/packs');
        expect(PACK_ALERT_WORDS.pack_unsupported).toBe('A Shopify bundle could not be set up as a pack');
    });
});
