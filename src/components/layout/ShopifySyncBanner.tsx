import { useEffect, useState } from 'react';
import { CircleAlert } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { supabase } from '../../lib/supabase';
import {
    SYNC_BANNER_REFRESH_MS,
    SYNC_STOPPED_BANNER_LINK,
    SYNC_STOPPED_BANNER_TEXT,
    parseStatus,
    showSyncStoppedBanner,
} from '../../lib/shopifySyncView';

/**
 * Shown to admins on every admin page when the Shopify sync looks stopped: items have sync on, sync is not paused,
 * and no check against Shopify has completed for a while (the scheduled jobs may not be running at all, which no
 * alert e-mail can report). One status read when the layout opens and then every 5 minutes; nothing for anyone
 * else; silent (no banner, nothing logged) if the status cannot be read.
 */
export function ShopifySyncBanner() {
    const { isAdmin } = useAuth();
    const [show, setShow] = useState(false);

    useEffect(() => {
        if (!isAdmin) {
            setShow(false);
            return;
        }
        let active = true;
        const check = async () => {
            try {
                const { data, error } = await supabase.rpc('shopify_sync_status');
                if (!active) return;
                setShow(!error && showSyncStoppedBanner(parseStatus(data), Date.now()));
            } catch {
                if (active) setShow(false);
            }
        };
        void check();
        const timer = setInterval(() => void check(), SYNC_BANNER_REFRESH_MS);
        return () => {
            active = false;
            clearInterval(timer);
        };
    }, [isAdmin]);

    if (!isAdmin || !show) return null;
    return (
        <div role="alert" className="mb-4 flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
                {SYNC_STOPPED_BANNER_TEXT}{' '}
                <Link to="/admin/shopify-setup" className="font-semibold underline">
                    {SYNC_STOPPED_BANNER_LINK}
                </Link>
            </span>
        </div>
    );
}
