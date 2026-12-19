import { useRef, useState, FormEvent } from 'react';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Button } from '../ui/Button';
import { ImageUpload } from '../ui/ImageUpload';
import type { Consignor, Item , ItemInput } from '../../types';
import { PRODUCT_TITLE_MAX_LENGTH, limitProductTitle } from '../../lib/inventoryLimits';
import { buildItemSubmission, isSyncedItem, nextAdjustInput, parseAdjustInput, type QuantityAdjustment } from '../../lib/syncedQuantity';
import { usePackSingleName } from '../../hooks/usePackSingleName';
import { SyncedQuantityFields } from './SyncedQuantityFields';

interface ItemFormProps {
    item?: Item;
    consignors: Consignor[];
    categories: string[];
    onSubmit: (data: Partial<ItemInput>, options?: { adjustment?: QuantityAdjustment }) => Promise<{ error: string | null }>;
    onCancel: () => void;
    hideConsignor?: boolean;
    defaultConsignorId?: string;
}

interface ItemFormData {
    consignor_id: string;
    sku: string;
    name: string;
    variant_summary: string;
    other_details_1: string;
    other_details_2: string;
    category: string;
    quantity: number | '';
    price: number | '';
    compare_at_price: number | '';
    image_url: string | null;
}

export function ItemForm({
    item,
    consignors,
    categories,
    onSubmit,
    onCancel,
    hideConsignor,
    defaultConsignorId,
}: ItemFormProps) {
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Items synced with Shopify take the count as a relative "Adjust by", never an absolute value.
    const isSynced = item ? isSyncedItem(item) : false;
    const singleName = usePackSingleName(item);
    const [adjustBy, setAdjustBy] = useState('0');
    // The count change sent but not yet confirmed, with its request id: a retry of the same amount reuses it,
    // so it can never be applied twice. Cleared once a save goes through.
    const pendingAdjustment = useRef<QuantityAdjustment | null>(null);

    const [formData, setFormData] = useState<ItemFormData>({
        consignor_id: item?.consignor_id || defaultConsignorId || '',
        sku: item?.sku || '',
        name: item?.name || '',
        variant_summary: item?.variant_summary || '',
        other_details_1: item?.other_details_1 || '',
        other_details_2: item?.other_details_2 || '',
        category: item?.category || 'Other',
        quantity: item?.quantity ?? 1,
        price: item?.price ?? 0,
        compare_at_price: item?.compare_at_price ?? '',
        image_url: item?.image_url || null,
    });

    const parseIntegerInput = (value: string) => {
        if (value === '') return '';
        const parsed = parseInt(value, 10);
        return Number.isNaN(parsed) ? '' : parsed;
    };

    const parseDecimalInput = (value: string) => {
        if (value === '') return '';
        const parsed = parseFloat(value);
        return Number.isNaN(parsed) ? '' : parsed;
    };

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        if (isSubmitting) return;
        setError(null);

        // A synced item sends exactly what was typed in "Adjust by"; its count is never re-derived.
        const adjust = adjustBy.trim() === '' ? 0 : parseAdjustInput(adjustBy);
        if (isSynced && adjust === null) {
            setError('Adjust by must be a whole number');
            return;
        }

        const normalizedQuantity = formData.quantity === '' ? 1 : formData.quantity;
        const normalizedPrice = formData.price === '' ? 0 : formData.price;
        const normalizedCompareAtPrice = formData.compare_at_price === '' ? null : formData.compare_at_price;

        if (!formData.consignor_id) {
            setError('Please select a consignor');
            return;
        }
        if (!formData.name.trim()) {
            setError('Name is required');
            return;
        }
        if (normalizedPrice <= 0) {
            setError('Price must be greater than 0');
            return;
        }
        if (normalizedCompareAtPrice !== null && normalizedCompareAtPrice <= normalizedPrice) {
            setError('Compare-at price must be higher than the actual price');
            return;
        }

        setIsSubmitting(true);
        const submission = buildItemSubmission(item, {
            ...formData,
            quantity: normalizedQuantity,
            price: normalizedPrice,
            compare_at_price: normalizedCompareAtPrice,
        }, adjust ?? 0, pendingAdjustment.current);
        pendingAdjustment.current = submission.adjustment ?? null;
        const result = await onSubmit(
            submission.fields as Partial<ItemInput>,
            submission.adjustment !== undefined ? { adjustment: submission.adjustment } : undefined
        );
        if (!result.error) pendingAdjustment.current = null;
        setIsSubmitting(false);

        // Reset once the save went through; keep what was typed after a failure so it can be retried.
        setAdjustBy(nextAdjustInput(result, adjustBy));
        if (result.error) {
            setError(result.error);
        }
    };

    const updateField = <K extends keyof ItemFormData>(field: K, value: ItemFormData[K]) => {
        setFormData((prev) => ({ ...prev, [field]: value }));
    };

    const consignorOptions = consignors.map((c) => ({
        value: c.id,
        label: `${c.consignor_number} - ${c.name}`,
    }));

    const categoryOptions = categories.map((name) => ({
        value: name,
        label: name,
    }));

    return (
        <form onSubmit={handleSubmit} className="space-y-4">
            {error && (
                <div className="p-3 rounded-lg bg-[var(--color-danger-bg)] text-[var(--color-danger)] text-sm">
                    {error}
                </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                {/* Column 1: Item Details */}
                <div className="space-y-3">
                    {!hideConsignor && (
                        <Select
                            label="Consignor"
                            options={consignorOptions}
                            value={formData.consignor_id}
                            onChange={(e) => updateField('consignor_id', e.target.value)}
                            placeholder="Select..."
                            required
                        />
                    )}
                    <Input
                        label="Item Name"
                        value={formData.name}
                        onChange={(e) => updateField('name', limitProductTitle(e.target.value))}
                        placeholder="Vintage Jacket"
                        maxLength={PRODUCT_TITLE_MAX_LENGTH}
                        required
                    />
                    <Input
                        label="Variant/Summary"
                        value={formData.variant_summary}
                        onChange={(e) => updateField('variant_summary', e.target.value.slice(0, 25))}
                        placeholder="Size M, Blue"
                        maxLength={25}
                    />
                    <Input
                        label="Other Details 1"
                        value={formData.other_details_1}
                        onChange={(e) => updateField('other_details_1', e.target.value.slice(0, 60))}
                        placeholder="Additional info"
                        maxLength={60}
                    />
                    <Input
                        label="Other Details 2"
                        value={formData.other_details_2}
                        onChange={(e) => updateField('other_details_2', e.target.value.slice(0, 50))}
                        placeholder="More details"
                        maxLength={50}
                    />
                </div>

                {/* Column 2: Pricing & Inventory */}
                <div className="space-y-3">
                    <Select
                        label="Category"
                        options={categoryOptions}
                        value={formData.category}
                        onChange={(e) => updateField('category', e.target.value)}
                    />
                    <div className="grid grid-cols-2 gap-3">
                        {isSynced && item ? (
                            <SyncedQuantityFields
                                quantity={item.quantity}
                                packSize={item.pack_of_item_id && item.pack_size && singleName ? item.pack_size : undefined}
                                singleName={item.pack_of_item_id && item.pack_size && singleName ? singleName : undefined}
                                adjustBy={adjustBy}
                                onAdjustByChange={setAdjustBy}
                            />
                        ) : (
                            <Input
                                label="Qty"
                                type="number"
                                min="0"
                                value={formData.quantity}
                                onChange={(e) => updateField('quantity', parseIntegerInput(e.target.value))}
                                onBlur={() => {
                                    if (formData.quantity === '') {
                                        updateField('quantity', 1);
                                    }
                                }}
                            />
                        )}
                        <Input
                            label="Price"
                            type="number"
                            min="0"
                            step="0.01"
                            value={formData.price}
                            onChange={(e) => updateField('price', parseDecimalInput(e.target.value))}
                            onBlur={() => {
                                if (formData.price === '') {
                                    updateField('price', 0);
                                }
                            }}
                            leftIcon={<span className="text-[var(--color-muted)]">$</span>}
                            required
                        />
                    </div>
                    <Input
                        label="Compare-at Price"
                        type="number"
                        min="0"
                        step="0.01"
                        value={formData.compare_at_price}
                        onChange={(e) => updateField('compare_at_price', parseDecimalInput(e.target.value))}
                        onBlur={() => {
                            if (formData.compare_at_price === 0) {
                                updateField('compare_at_price', '');
                            }
                        }}
                        leftIcon={<span className="text-[var(--color-muted)]">$</span>}
                        hint="Optional. Shows as a slashed value on labels when higher than price."
                    />
                    <Input
                        label="SKU"
                        value={formData.sku}
                        onChange={(e) => updateField('sku', e.target.value)}
                        placeholder="Auto if empty"
                        className="font-mono"
                    />
                </div>

                {/* Column 3: Image Upload */}
                {formData.consignor_id && (
                    <div className="space-y-2">
                        <label className="block text-sm font-medium text-[var(--color-foreground)]">
                            Photo
                        </label>
                        <ImageUpload
                            value={formData.image_url}
                            onChange={(url) => updateField('image_url', url)}
                            consignorId={formData.consignor_id}
                            itemId={item?.id}
                        />
                    </div>
                )}
            </div>

            <div className="flex items-center justify-end gap-3 pt-4 border-t border-[var(--color-border)]">
                <Button type="button" variant="ghost" onClick={onCancel}>
                    Cancel
                </Button>
                <Button type="submit" isLoading={isSubmitting} disabled={isSubmitting}>
                    {item ? 'Save Changes' : 'Add Item'}
                </Button>
            </div>
        </form>
    );
}
