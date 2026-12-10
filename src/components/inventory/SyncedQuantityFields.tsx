import { Input } from '../ui/Input';
import { parseAdjustInput } from '../../lib/syncedQuantity';

interface SyncedQuantityFieldsProps {
    /** The count the screen loaded with (display only). */
    quantity: number;
    /** What the person has typed, as text, so a lone "-" can be typed on the way to a negative. */
    adjustBy: string;
    onAdjustByChange: (value: string) => void;
    quantityLabel?: string;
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
}: SyncedQuantityFieldsProps) {
    const parsed = parseAdjustInput(adjustBy);
    const invalid = adjustBy.trim() !== '' && adjustBy.trim() !== '-' && parsed === null;
    return (
        <>
            <Input
                label={quantityLabel}
                type="number"
                value={quantity}
                readOnly
                aria-readonly="true"
                hint="Synced with Shopify"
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
        </>
    );
}
