import { Input } from '../ui/Input';

interface SyncedQuantityFieldsProps {
    /** The count the screen loaded with. */
    quantity: number;
    /** Relative change to apply; '' while the field is empty. */
    adjustBy: number | '';
    onAdjustByChange: (value: number | '') => void;
    quantityLabel?: string;
}

/**
 * Quantity controls for an item synced with Shopify: the count is read-only and changes
 * are entered as an "Adjust by" amount, which is applied as a relative adjustment.
 */
export function SyncedQuantityFields({
    quantity,
    adjustBy,
    onAdjustByChange,
    quantityLabel = 'Qty',
}: SyncedQuantityFieldsProps) {
    const delta = adjustBy === '' ? 0 : adjustBy;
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
                type="number"
                step="1"
                value={adjustBy}
                onChange={(e) => {
                    if (e.target.value === '') {
                        onAdjustByChange('');
                        return;
                    }
                    const parsed = parseInt(e.target.value, 10);
                    onAdjustByChange(Number.isNaN(parsed) ? '' : parsed);
                }}
                onBlur={() => {
                    if (adjustBy === '') onAdjustByChange(0);
                }}
                hint={delta === 0 ? 'Whole number, e.g. 2 or -1' : `New count: ${quantity + delta}`}
            />
        </>
    );
}
