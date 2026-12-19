import { Input } from '../ui/Input';
import { parseAdjustInput } from '../../lib/syncedQuantity';
import { packAdjustHint } from '../../lib/packs';

interface SyncedQuantityFieldsProps {
    /** The count the screen loaded with (display only). */
    quantity: number;
    /** What the person has typed, as text, so a lone "-" can be typed on the way to a negative. */
    adjustBy: string;
    onAdjustByChange: (value: string) => void;
    quantityLabel?: string;
    /** Set for a pack: how many of its single one pack uses. */
    packSize?: number;
    /** Set for a pack: the name of the single it counts from. */
    singleName?: string;
}

/**
 * Quantity controls for an item synced with Shopify: the count is read-only and changes
 * are entered as an "Adjust by" amount, which is sent as a relative adjustment as typed.
 */
export function SyncedQuantityFields({
    quantity,
    adjustBy,
    onAdjustByChange,
    quantityLabel = 'Qty',
    packSize,
    singleName,
}: SyncedQuantityFieldsProps) {
    const parsed = parseAdjustInput(adjustBy);
    const isPack = packSize !== undefined && singleName !== undefined;
    const invalid = adjustBy.trim() !== '' && adjustBy.trim() !== '-' && parsed === null;
    return (
        <>
            <Input
                label={quantityLabel}
                type="number"
                value={quantity}
                readOnly
                aria-readonly="true"
                hint={isPack ? `Counted from ${singleName}` : 'Synced with Shopify'}
            />
            <Input
                label="Adjust by"
                type="text"
                inputMode="numeric"
                value={adjustBy}
                onChange={(e) => onAdjustByChange(e.target.value)}
                error={invalid ? 'Enter a whole number' : undefined}
                hint={parsed === null || parsed === 0 ? 'Whole number, e.g. 2 or -1' : `New count: ${quantity + parsed}`}
            />
            {isPack && parsed !== null && parsed !== 0 && (
                <p className="col-span-2 -mt-1 text-xs text-[var(--color-muted)]">{packAdjustHint(packSize, singleName, parsed)}</p>
            )}
        </>
    );
}
