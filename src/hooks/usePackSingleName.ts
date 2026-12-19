import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';

/** The name of the single a pack counts from: one select by id, only for an item that is a pack. Null until it loads. */
export function usePackSingleName(item: { pack_of_item_id?: string | null } | undefined): string | null {
    const singleId = item?.pack_of_item_id ?? null;
    const [loaded, setLoaded] = useState<{ id: string; name: string } | null>(null);

    useEffect(() => {
        if (!singleId) return;
        let cancelled = false;
        void supabase
            .from('items')
            .select('name')
            .eq('id', singleId)
            .maybeSingle()
            .then(({ data }) => {
                if (!cancelled && data?.name) setLoaded({ id: singleId, name: data.name as string });
            });
        return () => {
            cancelled = true;
        };
    }, [singleId]);

    return singleId && loaded?.id === singleId ? loaded.name : null;
}
