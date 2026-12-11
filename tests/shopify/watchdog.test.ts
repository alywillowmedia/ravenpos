import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runReconcile, type ReconcileDeps } from '../../supabase/functions/_shared/shopifySync/reconcile.ts';
import { runWorker, type WorkerDeps } from '../../supabase/functions/_shared/shopifySync/worker.ts';
import {
    STALLED_AFTER_MINUTES,
    alertRunFailure,
    safeFailureReason,
} from '../../supabase/functions/_shared/shopifySync/watchdog.ts';
import { ALERT_EMAIL_TIMEOUT_MS, createResendSender } from '../../supabase/functions/_shared/shopifySync/alertEmail.ts';
import type { ShopifyClient } from '../../supabase/functions/_shared/shopifySync/client.ts';
import { ShopifyDefinitiveError } from '../../supabase/functions/_shared/shopifySync/types.ts';

const HOUR = 3_600_000;
const config = { storeName: 's', locationId: 'loc-1', consignorId: 'cons-1', syncPaused: false, webhookSubscriptionId: null };

type Health = {
    paused: boolean;
    synced_items: number;
    oldest_pending_age_seconds: number | null;
    failed: number;
    needs_review: number;
    unacknowledged_alerts: number;
    unacknowledged_by_kind: Record<string, number>;
    last_reconcile_run_at: string | null;
    stalled: boolean;
};

const healthy: Health = {
    paused: false,
    synced_items: 5,
    oldest_pending_age_seconds: null,
    failed: 0,
    needs_review: 0,
    unacknowledged_alerts: 0,
    unacknowledged_by_kind: {},
    last_reconcile_run_at: null,
    stalled: false,
};
const stalled: Health = { ...healthy, oldest_pending_age_seconds: 45 * 60, stalled: true };

/** A database whose alert table and hourly e-mail dedupe behave like the real ones, on a movable clock. */
function world(opts: {
    health?: Health | (() => Health);
    healthThrows?: boolean;
    housekeeping?: Record<string, number>;
    cfg?: typeof config;
    claim?: () => unknown;
} = {}) {
    let clock = Date.parse('2026-12-10T12:00:00Z');
    const events: string[] = [];
    const alerts: { kind: string; detail: Record<string, unknown>; emailed: boolean; at: number }[] = [];
    const emails: { subject: string; text: string }[] = [];
    const db = {
        rpc: vi.fn(async (fn: string, args?: Record<string, unknown>) => {
            events.push(`rpc:${fn}`);
            if (fn === 'shopify_sync_health') {
                if (opts.healthThrows) throw new Error('health read failed');
                return typeof opts.health === 'function' ? opts.health() : (opts.health ?? healthy);
            }
            if (fn === 'shopify_recent_alert_exists') {
                return alerts.some((a) => a.kind === args?.p_kind && a.emailed && clock - a.at < HOUR);
            }
            if (fn === 'shopify_outbox_housekeeping') return opts.housekeeping ?? { requeued: 0, expired: 0, expired_failed: 0, expired_needs_review: 0 };
            if (fn === 'claim_shopify_outbox') return opts.claim ? opts.claim() : [];
            if (fn === 'shopify_reconcile_candidates') return [];
            return null;
        }),
        insert: vi.fn(async (table: string, row: Record<string, unknown>) => {
            if (table === 'shopify_sync_alerts') {
                alerts.push({ kind: row.kind as string, detail: row.detail as Record<string, unknown>, emailed: row.emailed === true, at: clock });
            }
        }),
        update: vi.fn(async () => {}),
        selectOne: vi.fn(async () => ({ id: 'x' })),
        select: vi.fn(async () => []),
        getConfig: vi.fn(async () => opts.cfg ?? config),
    };
    const shopify = {
        assertScopes: vi.fn(async () => {
            events.push('shopify:assertScopes');
        }),
        listVariants: vi.fn(async () => {
            events.push('shopify:listVariants');
            throw new ShopifyDefinitiveError('Shopify said 401: invalid API key or access token');
        }),
        listWebhookSubscriptions: vi.fn(async () => []),
        createInventoryWebhook: vi.fn(async () => 'w'),
        getInventoryLevel: vi.fn(),
        adjustAvailable: vi.fn(),
        listLocations: vi.fn(),
        deleteWebhook: vi.fn(),
    } as unknown as ShopifyClient;
    const sendEmail = vi.fn(async (subject: string, text: string) => {
        emails.push({ subject, text });
    });
    const deps: ReconcileDeps = {
        db: db as unknown as ReconcileDeps['db'],
        shopify,
        alerts: { db: db as unknown as ReconcileDeps['db'], sendEmail },
        now: () => clock,
        webhookCallbackUrl: 'https://proj.supabase.co/functions/v1/shopify-webhook',
    };
    return {
        deps,
        db,
        shopify,
        events,
        alerts,
        emails,
        kinds: () => alerts.map((a) => a.kind),
        advance: (ms: number) => {
            clock += ms;
        },
    };
}

describe('watchdog at the start of every scheduled check', () => {
    it('Shopify unreadable and a change waiting for 45 minutes: sync_stalled raised once, e-mailed once, not again within the hour', async () => {
        const w = world({ health: stalled });

        await expect(runReconcile(w.deps, 'scheduled')).rejects.toThrow(/401/);
        expect(w.kinds()).toEqual(['sync_stalled']);
        expect(w.emails.map((e) => e.subject)).toEqual(['RavenPOS Shopify sync: sync_stalled']);
        expect(w.emails[0].text).toMatch(/waiting to be sent to Shopify for 45 minutes/);

        // Fifteen minutes later, still broken: nothing new.
        w.advance(15 * 60_000);
        await expect(runReconcile(w.deps, 'scheduled')).rejects.toThrow(/401/);
        expect(w.kinds()).toEqual(['sync_stalled']);
        expect(w.emails).toHaveLength(1);

        // An hour after the e-mail: reminded again.
        w.advance(HOUR);
        await expect(runReconcile(w.deps, 'scheduled')).rejects.toThrow(/401/);
        expect(w.kinds()).toEqual(['sync_stalled', 'sync_stalled']);
        expect(w.emails).toHaveLength(2);
    });

    it('reads the health before any call to Shopify', async () => {
        const w = world({ health: stalled });
        await runReconcile(w.deps, 'scheduled').catch(() => {});
        const firstShopify = w.events.findIndex((e) => e.startsWith('shopify:'));
        expect(w.events.indexOf('rpc:shopify_sync_health')).toBeGreaterThanOrEqual(0);
        expect(w.events.indexOf('rpc:shopify_sync_health')).toBeLessThan(firstShopify);
    });

    it('runs even while paused (and then stops as before)', async () => {
        const w = world({ health: { ...healthy, paused: true, failed: 2, unacknowledged_by_kind: {} }, cfg: { ...config, syncPaused: true } });
        const result = await runReconcile(w.deps, 'scheduled');
        expect(result.stopped).toBe('paused');
        expect(w.events).toContain('rpc:shopify_sync_health');
        expect(w.kinds()).toEqual(['outbox_failed']);
        expect(w.shopify.assertScopes).not.toHaveBeenCalled();
    });

    it('a healthy sync raises nothing', async () => {
        const w = world({ health: healthy });
        await runReconcile(w.deps, 'scheduled').catch(() => {});
        expect(w.kinds()).toEqual([]);
    });

    it('changes that gave up are announced when no open alert of that kind exists', async () => {
        const w = world({ health: { ...healthy, failed: 3, needs_review: 1, unacknowledged_by_kind: {} } });
        await runReconcile(w.deps, 'scheduled').catch(() => {});
        expect(w.kinds().sort()).toEqual(['outbox_failed', 'outbox_needs_review']);
        expect(w.emails).toHaveLength(2);
    });

    it('...and not when an open alert of that kind already exists', async () => {
        const w = world({ health: { ...healthy, failed: 3, needs_review: 1, unacknowledged_by_kind: { outbox_failed: 1, outbox_needs_review: 2 } } });
        await runReconcile(w.deps, 'scheduled').catch(() => {});
        expect(w.kinds()).toEqual([]);
    });

    it('a failed health read is logged, never thrown, and the check carries on', async () => {
        const w = world({ healthThrows: true });
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        await expect(runReconcile(w.deps, 'scheduled')).rejects.toThrow(/401/);
        expect(w.shopify.listVariants).toHaveBeenCalled();
        err.mockRestore();
    });

    it('admin previews and confirmations do not run it', async () => {
        const w = world({ health: stalled });
        await runReconcile(w.deps, 'preview').catch(() => {});
        await runReconcile(w.deps, 'confirmed', { previewHash: 'x'.repeat(64) }).catch(() => {});
        expect(w.events).not.toContain('rpc:shopify_sync_health');
    });

    it('stalled means 30 minutes', () => {
        expect(STALLED_AFTER_MINUTES).toBe(30);
    });
});

describe('changes that pass the 12 hour retry window are announced', () => {
    it('by the scheduled check', async () => {
        const w = world({ housekeeping: { requeued: 0, expired: 3, expired_failed: 2, expired_needs_review: 1 } });
        await runReconcile(w.deps, 'scheduled').catch(() => {});
        expect(w.kinds().sort()).toEqual(['outbox_failed', 'outbox_needs_review']);
        const failed = w.alerts.find((a) => a.kind === 'outbox_failed')!;
        expect(failed.detail).toMatchObject({ expired: 2 });
        expect(w.emails).toHaveLength(2);
    });

    it('by the worker, which runs housekeeping before its first claim', async () => {
        const w = world({ housekeeping: { requeued: 1, expired: 1, expired_failed: 0, expired_needs_review: 1 } });
        const result = await runWorker(w.deps as WorkerDeps);
        expect(result.errors).toBe(0);
        expect(w.events.indexOf('rpc:shopify_outbox_housekeeping')).toBeLessThan(w.events.indexOf('rpc:claim_shopify_outbox'));
        expect(w.kinds()).toEqual(['outbox_needs_review']);
        expect(w.alerts[0].detail).toMatchObject({ expired: 1 });
    });

    it('nothing expired: nothing raised', async () => {
        const w = world({});
        await runWorker(w.deps as WorkerDeps);
        expect(w.kinds()).toEqual([]);
    });
});

describe('a run that fails outright raises an alert and still fails', () => {
    const SECRET = 'shpss_supersecretclientsecret123';

    it('records a short reason without secrets and e-mails it once an hour', async () => {
        const w = world();
        const error = new Error(
            `token request to https://user:${SECRET}@store.myshopify.com/admin/oauth/access_token failed: Authorization: Bearer ${SECRET} client_secret=${SECRET} ` +
                'x'.repeat(400),
        );
        await alertRunFailure(w.deps.alerts, 'sync_stalled', 'worker', error, [SECRET]);
        expect(w.kinds()).toEqual(['sync_stalled']);
        const detail = w.alerts[0].detail;
        expect(detail.source).toBe('worker');
        const reason = String(detail.reason);
        expect(reason.length).toBeLessThanOrEqual(200);
        expect(reason).toMatch(/^Error: /);
        expect(JSON.stringify(detail)).not.toContain(SECRET);
        expect(JSON.stringify(detail)).not.toMatch(/Bearer [^\s[]/);
        expect(w.emails.map((e) => e.text).join('\n')).not.toContain(SECRET);

        await alertRunFailure(w.deps.alerts, 'sync_stalled', 'worker', error, [SECRET]);
        expect(w.kinds()).toEqual(['sync_stalled']);
        expect(w.emails).toHaveLength(1);
    });

    it('never throws, even when the database and the e-mail both fail', async () => {
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const deps = {
            db: {
                rpc: vi.fn(async () => {
                    throw new Error('db down');
                }),
                insert: vi.fn(async () => {
                    throw new Error('db down');
                }),
            },
            sendEmail: vi.fn(async () => {
                throw new Error('resend down');
            }),
        } as unknown as ReconcileDeps['alerts'];
        await expect(alertRunFailure(deps, 'reconcile_failed', 'reconcile', new Error('boom'), [])).resolves.toBeUndefined();
        err.mockRestore();
    });

    it('gives up waiting after a few seconds so the 500 still goes out', async () => {
        vi.useFakeTimers();
        const deps = {
            db: { rpc: vi.fn(() => new Promise(() => {})), insert: vi.fn(() => new Promise(() => {})) },
            sendEmail: vi.fn(() => new Promise(() => {})),
        } as unknown as ReconcileDeps['alerts'];
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const done = alertRunFailure(deps, 'sync_stalled', 'worker', new Error('boom'), []);
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(done).resolves.toBeUndefined();
        vi.useRealTimers();
        err.mockRestore();
    });

    it('safeFailureReason: error class and message, secrets and credentials removed, at most 200 characters', () => {
        class ShopifyThing extends Error {}
        const e = new ShopifyThing('failed with access_token=abc123 and https://a:b@x.y/z?client_secret=zzz and shpat_0123456789abcdef');
        e.name = 'ShopifyThing';
        const r = safeFailureReason(e, ['abc123']);
        expect(r).toMatch(/^ShopifyThing: failed with /);
        expect(r).not.toContain('abc123');
        expect(r).not.toContain('a:b@');
        expect(r).not.toContain('zzz');
        expect(r).not.toContain('shpat_0123456789abcdef');
        expect(safeFailureReason('x'.repeat(500), []).length).toBe(200);
        expect(safeFailureReason(undefined, [])).toBe('Unknown error');
    });
});

describe('entry points: the catch block alerts before answering 500', () => {
    const read = (name: string) => readFileSync(join(__dirname, '..', '..', 'supabase', 'functions', name, 'index.ts'), 'utf8');

    it.each([
        ['shopify-sync-worker', 'sync_stalled', 'worker'],
        ['shopify-reconcile', 'reconcile_failed', 'reconcile'],
    ])('%s raises %s with the secrets scrubbed, only after the caller is authorised', (name, kind, source) => {
        const src = read(name);
        const catchBlock = src.slice(src.lastIndexOf('} catch (error) {'));
        const alertAt = catchBlock.indexOf(`alertRunFailure(alertDeps, '${kind}', '${source}', error, syncSecretValues())`);
        expect(alertAt).toBeGreaterThan(0);
        expect(alertAt).toBeLessThan(catchBlock.indexOf("return json({ error: 'Internal error' }, 500)"));
        expect(src.indexOf('alertDeps = {')).toBeGreaterThan(src.indexOf("return json({ error: 'Unauthorized' }, 401)"));
    });
});

describe('the sync_stalled e-mail says what happened in plain words', () => {
    it('starts with a plain line before the details', async () => {
        const w = world({ health: stalled });
        await runReconcile(w.deps, 'scheduled').catch(() => {});
        expect(w.emails[0].text).toMatch(/^sync_stalled\n\nThe Shopify sync may have stopped/);
    });
});

describe('alert e-mail: a hung e-mail cannot eat the run', () => {
    it('is aborted after the timeout', async () => {
        vi.useFakeTimers();
        let signal: AbortSignal | undefined;
        const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
            signal = init?.signal ?? undefined;
            return new Promise<Response>((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            });
        });
        const send = createResendSender({ apiKey: 'k', to: 'a@b.c', fetch: fetchMock as unknown as typeof fetch });
        const sent = send('subject', 'text');
        const outcome = expect(sent).rejects.toThrow(/timed out/);
        await vi.advanceTimersByTimeAsync(ALERT_EMAIL_TIMEOUT_MS + 1);
        await outcome;
        expect(signal?.aborted).toBe(true);
        expect(ALERT_EMAIL_TIMEOUT_MS).toBeLessThanOrEqual(8000);
        vi.useRealTimers();
    });

    it('sends to Resend when configured, and skips quietly when not', async () => {
        const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
        await createResendSender({ apiKey: 'k', to: 'a@b.c', fetch: fetchMock as unknown as typeof fetch })('s', 't');
        expect(fetchMock).toHaveBeenCalledWith('https://api.resend.com/emails', expect.objectContaining({ method: 'POST' }));
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const unused = vi.fn();
        await createResendSender({ apiKey: undefined, to: 'a@b.c', fetch: unused as unknown as typeof fetch })('s', 't');
        expect(unused).not.toHaveBeenCalled();
        err.mockRestore();
    });

    it('a Resend error status is an error', async () => {
        const fetchMock = vi.fn(async () => new Response('no', { status: 500 }));
        await expect(createResendSender({ apiKey: 'k', to: 'a@b.c', fetch: fetchMock as unknown as typeof fetch })('s', 't')).rejects.toThrow(/500/);
    });
});
