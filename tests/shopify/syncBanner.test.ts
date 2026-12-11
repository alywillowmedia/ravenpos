import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    CHECK_STALE_MINUTES,
    RESUME_NEEDS_ITEMS_TEXT,
    SYNC_BANNER_REFRESH_MS,
    SYNC_STOPPED_BANNER_LINK,
    SYNC_STOPPED_BANNER_TEXT,
    alertKindText,
    parseStatus,
    showSyncStoppedBanner,
} from '../../src/lib/shopifySyncView';

const now = Date.parse('2026-12-10T12:00:00Z');
const status = (over: { paused?: boolean; enabled?: number; lastRun?: string | null; config?: boolean }) =>
    parseStatus({
        config: over.config === false ? null : { store_name: 's', location_name: 'l', sync_paused: over.paused ?? false },
        linked: 10,
        enabled: over.enabled ?? 5,
        outbox: {},
        last_reconcile_run_at: over.lastRun === undefined ? '2026-12-10T11:50:00Z' : over.lastRun,
    });
const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString();

describe('showSyncStoppedBanner', () => {
    it('shows when items have sync on, sync is running and no check completed for more than 45 minutes', () => {
        expect(CHECK_STALE_MINUTES).toBe(45);
        expect(showSyncStoppedBanner(status({ lastRun: minutesAgo(46) }), now)).toBe(true);
        expect(showSyncStoppedBanner(status({ lastRun: null }), now)).toBe(true);
    });

    it('does not show for a recent check, while paused, with no item synced, without a store, or without a status', () => {
        expect(showSyncStoppedBanner(status({ lastRun: minutesAgo(44) }), now)).toBe(false);
        expect(showSyncStoppedBanner(status({ lastRun: minutesAgo(120), paused: true }), now)).toBe(false);
        expect(showSyncStoppedBanner(status({ lastRun: minutesAgo(120), enabled: 0 }), now)).toBe(false);
        expect(showSyncStoppedBanner(status({ lastRun: minutesAgo(120), config: false }), now)).toBe(false);
        expect(showSyncStoppedBanner(null, now)).toBe(false);
    });

    it('a non-admin answer (null from the status function) never shows it', () => {
        expect(showSyncStoppedBanner(parseStatus(null), now)).toBe(false);
    });

    it('uses plain words', () => {
        expect(`${SYNC_STOPPED_BANNER_TEXT} ${SYNC_STOPPED_BANNER_LINK}`).toBe('Shopify sync may have stopped. Open Shopify setup.');
        expect(alertKindText('sync_stalled')).toBe('Changes are not reaching Shopify');
        for (const text of [SYNC_STOPPED_BANNER_TEXT, SYNC_STOPPED_BANNER_LINK, RESUME_NEEDS_ITEMS_TEXT, alertKindText('sync_stalled')]) {
            expect(text).not.toMatch(/outbox|delta|reconcile/i);
        }
    });
});

describe('banner contract', () => {
    const SRC = join(__dirname, '..', '..', 'src');
    const banner = readFileSync(join(SRC, 'components', 'layout', 'ShopifySyncBanner.tsx'), 'utf8');
    const layout = readFileSync(join(SRC, 'components', 'layout', 'AdminLayout.tsx'), 'utf8');

    it('is rendered by the admin layout, so it shows on every admin page', () => {
        expect(layout).toMatch(/import \{ ShopifySyncBanner \} from '\.\/ShopifySyncBanner';/);
        expect(layout).toMatch(/<ShopifySyncBanner \/>/);
    });

    it('makes one lightweight read: the status function, and nothing else', () => {
        expect([...banner.matchAll(/\.rpc\(\s*'(\w+)'/g)].map((m) => m[1])).toEqual(['shopify_sync_status']);
        expect(banner).not.toMatch(/\.from\(/);
        expect(banner).not.toMatch(/functions\.invoke/);
    });

    it('refreshes no more often than every 5 minutes', () => {
        expect(SYNC_BANNER_REFRESH_MS).toBeGreaterThanOrEqual(5 * 60_000);
        const intervals = [...banner.matchAll(/setInterval\([^,]+,\s*([A-Z_]+)\)/g)].map((m) => m[1]);
        expect(intervals).toEqual(['SYNC_BANNER_REFRESH_MS']);
        expect(banner).not.toMatch(/setTimeout/);
    });

    it('makes no request and shows nothing for anyone but an admin', () => {
        const effect = banner.slice(banner.indexOf('useEffect('));
        // The admin check comes before the read inside the effect, and the render is gated on it too.
        expect(effect.indexOf('if (!isAdmin)')).toBeGreaterThan(-1);
        expect(effect.indexOf('if (!isAdmin)')).toBeLessThan(effect.indexOf(".rpc('shopify_sync_status')"));
        expect(banner).toMatch(/if \(!isAdmin \|\| !show\) return null;/);
    });

    it('fails silent: no console output, a failed read hides the banner', () => {
        expect(banner).not.toMatch(/console\./);
        expect(banner).toMatch(/setShow\(!error && showSyncStoppedBanner\(/);
        expect(banner).toMatch(/catch \{\s*if \(active\) setShow\(false\);/);
    });

    it('links to the Shopify setup page', () => {
        expect(banner).toMatch(/<Link to="\/admin\/shopify-setup"/);
    });
});

describe('Resume sync shows why it is disabled', () => {
    it('the reason is written next to the button, not only in a tooltip', () => {
        const section = readFileSync(join(__dirname, '..', '..', 'src', 'components', 'integrations', 'shopify', 'StatusSection.tsx'), 'utf8');
        expect(section).toMatch(/\{status\?\.enabled === 0 && \(\s*<span[^>]*>\{RESUME_NEEDS_ITEMS_TEXT\}<\/span>/);
    });
});
