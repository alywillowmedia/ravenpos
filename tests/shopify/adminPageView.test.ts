import { describe, expect, it } from 'vitest';
import {
    AdminParamsError,
    PILOT_SIZE,
    adminErrorMessage,
    buildAcknowledgeParams,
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
import {
    csvCell,
    linkPreviewCsv,
    nextStage,
    parseStatus,
    queueButtons,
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
        expect(csvCell(null)).toBe('');
        expect(csvCell(7)).toBe('7');
    });

    it('builds the whole file from the preview, defusing a hostile name', () => {
        const item = { id: id(1), sku: '=cmd|x', name: '@evil "name"', quantity: 3 };
        const variant = { productId: '1', variantId: '2', inventoryItemId: '3', barcode: '+9', sku: 's', title: 't', tracked: true, available: 4, levelUpdatedAt: null };
        const preview: LinkPreviewData = { matched: [{ item, variant }], ravenOnly: [item], shopifyOnly: [variant], duplicateBarcodes: [], untracked: [] };
        const lines = linkPreviewCsv(preview).split('\n');
        expect(lines[0]).toBe('group,sku,barcode,name,ravenpos_count,shopify_count');
        expect(lines).toHaveLength(4);
        expect(lines[1]).toBe(`Matched,'=cmd|x,'+9,"'@evil ""name""",3,4`);
        expect(lines.slice(1).every((l) => !/(^|,)[=+@-]/.test(l.replace(/'[=+@-]/g, '')))).toBe(true);
    });
});

describe('labels and queue buttons', () => {
    it('explains every enable skip reason in words', () => {
        for (const r of ['wrong_vendor', 'not_linked', 'untracked', 'already_enabled', 'missing_in_shopify', 'not_attempted']) {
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
