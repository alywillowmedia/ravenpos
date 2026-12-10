import { describe, expect, it, vi } from 'vitest';
import { emailAlert, raiseAlert, type AlertDeps } from '../../supabase/functions/_shared/shopifySync/alerts.ts';

function make(opts: { recent?: boolean | 'throw'; sendThrows?: boolean } = {}) {
    const inserts: Record<string, unknown>[] = [];
    const rpc = vi.fn(async (fn: string) => {
        if (fn === 'shopify_recent_alert_exists') {
            if (opts.recent === 'throw') throw new Error('rpc down');
            return opts.recent === true;
        }
        return null;
    });
    const sendEmail = vi.fn(async () => {
        if (opts.sendThrows) throw new Error('smtp down');
    });
    const db = {
        rpc,
        insert: vi.fn(async (_t: string, row: Record<string, unknown>) => {
            inserts.push(row);
        }),
    };
    return { deps: { db, sendEmail } as unknown as AlertDeps, inserts, rpc, sendEmail };
}

describe('raiseAlert emailed flag', () => {
    it('inserts emailed true and sends when nothing was emailed recently', async () => {
        const m = make();
        await raiseAlert(m.deps, 'variant_missing', { total: 1 });
        expect(m.inserts).toEqual([{ kind: 'variant_missing', detail: { total: 1 }, emailed: true }]);
        expect(m.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('inserts emailed false and sends nothing when deduped', async () => {
        const m = make({ recent: true });
        await raiseAlert(m.deps, 'variant_missing', {});
        expect(m.inserts[0].emailed).toBe(false);
        expect(m.sendEmail).not.toHaveBeenCalled();
    });

    it('inserts emailed false with skipEmail', async () => {
        const m = make();
        await raiseAlert(m.deps, 'variant_missing', {}, { skipEmail: true });
        expect(m.inserts[0].emailed).toBe(false);
        expect(m.sendEmail).not.toHaveBeenCalled();
    });

    it('dedupeInsert writes nothing when an email went out recently', async () => {
        const m = make({ recent: true });
        await raiseAlert(m.deps, 'reconcile_failed', {}, { dedupeInsert: true });
        expect(m.inserts).toEqual([]);
        expect(m.sendEmail).not.toHaveBeenCalled();
    });

    it('dedupeInsert still writes and emails the first time', async () => {
        const m = make({ recent: false });
        await raiseAlert(m.deps, 'reconcile_failed', {}, { dedupeInsert: true });
        expect(m.inserts).toHaveLength(1);
        expect(m.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('a throwing dedupe lookup still inserts (emailed true) and attempts the email', async () => {
        const m = make({ recent: 'throw' });
        await raiseAlert(m.deps, 'reconcile_failed', {}, { dedupeInsert: true });
        expect(m.inserts[0].emailed).toBe(true);
        expect(m.sendEmail).toHaveBeenCalledTimes(1);
    });
});

describe('raiseAlert result', () => {
    it('reports inserted and emailAttempted', async () => {
        expect(await raiseAlert(make().deps, 'variant_missing', {})).toEqual({ inserted: true, emailAttempted: true });
        expect(await raiseAlert(make({ recent: true }).deps, 'variant_missing', {})).toEqual({ inserted: true, emailAttempted: false });
        expect(await raiseAlert(make({ recent: true }).deps, 'variant_missing', {}, { dedupeInsert: true })).toEqual({ inserted: false, emailAttempted: false });
        expect(await raiseAlert(make().deps, 'variant_missing', {}, { skipEmail: true })).toEqual({ inserted: true, emailAttempted: false });
    });
});

describe('emailAlert', () => {
    it('only sends: no insert, no dedupe lookup', async () => {
        const m = make();
        await emailAlert(m.deps, 'sync_paused', { reason: 'r' });
        expect(m.sendEmail).toHaveBeenCalledTimes(1);
        expect(m.sendEmail).toHaveBeenCalledWith('RavenPOS Shopify sync: sync_paused', expect.stringContaining('"reason": "r"'));
        expect(m.inserts).toEqual([]);
        expect(m.rpc).not.toHaveBeenCalled();
    });

    it('never throws when sending fails', async () => {
        const m = make({ sendThrows: true });
        await expect(emailAlert(m.deps, 'sync_paused', {})).resolves.toBeUndefined();
    });
});
