import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Input } from '../../ui/Input';
import { Select } from '../../ui/Select';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { buildLocationsParams, buildSaveConfigParams } from '../../../lib/shopifySyncAdmin';
import { ActionError, ConfirmDialog, Notice } from './shared';
import { useSectionAction } from './sectionHelpers';

export function ConnectStage({ sync }: { sync: ShopifySync }) {
    const act = useSectionAction(sync);
    const config = sync.status?.config ?? null;
    const [storeInput, setStoreInput] = useState(config?.store_name ?? '');
    const [locations, setLocations] = useState<{ id: string; name: string }[] | null>(null);
    const [locationId, setLocationId] = useState('');
    const [scopesOk, setScopesOk] = useState(true);
    const [savedStore, setSavedStore] = useState<string | null>(null);
    const [confirming, setConfirming] = useState(false);
    const running = config !== null && config.sync_paused === false;

    const lookUp = async () => {
        setSavedStore(null);
        const { data } = await act.run('locations', () => buildLocationsParams(storeInput));
        if (!data) return;
        setScopesOk(data.scopesOk);
        setLocations(data.locations);
        setLocationId(data.locations.length === 1 ? data.locations[0].id : '');
    };

    const save = async () => {
        setConfirming(false);
        const location = locations?.find((l) => l.id === locationId) ?? null;
        const { data } = await act.run('save_config', () => buildSaveConfigParams(storeInput, location));
        if (data) {
            setSavedStore(data.storeName);
            setStoreInput(data.storeName);
        }
    };

    return (
        <div>
            <p className="text-sm text-[var(--color-muted)]">
                Enter your store name, for example <span className="font-medium">my-shop</span>, or paste the address from your browser. Shopify access keys are not entered here: they are
                set by your developer in the server settings.
            </p>
            <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="flex-1">
                    <Input
                        label="Store name"
                        value={storeInput}
                        onChange={(e) => {
                            setStoreInput(e.target.value);
                            setLocations(null);
                            setLocationId('');
                        }}
                        placeholder="my-shop"
                        autoComplete="off"
                    />
                </div>
                <Button variant="secondary" onClick={() => void lookUp()} disabled={act.anyBusy || storeInput.trim() === ''} isLoading={act.pending === 'locations'}>
                    Look up locations
                </Button>
            </div>

            {locations && !scopesOk && (
                <Notice tone="warning">
                    Shopify has not given RavenPOS the access it needs for this store. Ask your developer to check the access keys and permissions in the server settings, then look up the
                    locations again.
                </Notice>
            )}
            {locations && scopesOk && locations.length === 0 && <Notice tone="warning">This store has no locations.</Notice>}
            {locations && scopesOk && locations.length > 0 && (
                <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1">
                        <Select
                            label="Location"
                            value={locationId}
                            onChange={(e) => setLocationId(e.target.value)}
                            placeholder="Choose a location"
                            options={locations.map((l) => ({ value: l.id, label: l.name }))}
                        />
                    </div>
                    <Button onClick={() => (running ? setConfirming(true) : void save())} disabled={act.anyBusy || locationId === ''} isLoading={act.pending === 'save_config'}>
                        Save connection
                    </Button>
                </div>
            )}
            {savedStore && (
                <Notice tone="success">
                    Saved. Connected to the store <span className="font-medium">{savedStore}</span>. Sync stays paused until you resume it.
                </Notice>
            )}
            <ActionError message={act.error} />

            <ConfirmDialog
                isOpen={confirming}
                title="Save the connection"
                lines={['This pauses sync. Saving the connection always leaves sync paused, and nothing is sent until you resume it.']}
                confirmLabel="Save and pause sync"
                onConfirm={() => void save()}
                onCancel={() => setConfirming(false)}
                isBusy={act.pending === 'save_config'}
            />
        </div>
    );
}
