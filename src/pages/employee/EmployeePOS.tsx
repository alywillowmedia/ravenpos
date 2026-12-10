// Employee POS - Simplified version for employees
// Hides financial details like consignor splits and margins

import { getCashRounding, roundCashAmount } from '../../lib/cashRounding';
import { useState, useRef, useEffect } from 'react';
import { Button } from '../../components/ui/Button';
import { Card, CardContent } from '../../components/ui/Card';
import { Input } from '../../components/ui/Input';
import { Modal } from '../../components/ui/Modal';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import { useInventory } from '../../hooks/useInventory';
import { useInventoryPricingDiscounts } from '../../hooks/useInventoryPricingDiscounts';
import { useCategories } from '../../hooks/useCategories';
import { useCustomers } from '../../hooks/useCustomers';
import { useEmployee } from '../../contexts/EmployeeContext';
import { createCartItem, calculateCartTotals, calculateVendorSubtotal } from '../../lib/tax';
import { createDiscount } from '../../lib/discounts';
import { formatCurrency } from '../../lib/utils';
import { formatSupabaseError } from '../../lib/supabaseError';
import { supabase } from '../../lib/supabase';
import type { CartItem, Customer, CustomerInput, Discount, Item, PaymentMethod } from '../../types';
import { belowZeroWarning, canSellQuantity } from '../../lib/syncedQuantity';

export function EmployeePOS() {
    const scannerRef = useRef<HTMLInputElement>(null);
    const { employee } = useEmployee();
    const { getItemBySku } = useInventory({ autoFetch: false });
    const { getApplicableDiscountForItem } = useInventoryPricingDiscounts();
    const { searchCustomers, createCustomer } = useCustomers();

    // Fetch categories to ensure tax rates are synced from database  
    useCategories();

    const [cart, setCart] = useState<CartItem[]>([]);
    const [scanInput, setScanInput] = useState('');
    const [scanError, setScanError] = useState<string | null>(null);
    const [cashTendered, setCashTendered] = useState<string>('');
    const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
    const [checkNumber, setCheckNumber] = useState('');
    const [isProcessing, setIsProcessing] = useState(false);
    const [completedSale, setCompletedSale] = useState<{ total: number; change: number } | null>(null);

    // Customer state
    const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
    const [customerSearch, setCustomerSearch] = useState('');
    const [customerResults, setCustomerResults] = useState<Customer[]>([]);
    const [isSearchingCustomer, setIsSearchingCustomer] = useState(false);
    const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);
    const [showNewCustomerModal, setShowNewCustomerModal] = useState(false);
    const [isNewCustomerDirty, setIsNewCustomerDirty] = useState(false);
    const [newCustomerData, setNewCustomerData] = useState<CustomerInput>({
        name: '',
        email: null,
        phone: null,
        notes: null,
        accepts_marketing: false,
    });

    const { subtotal, taxTotal, total, discountTotal } = calculateCartTotals(cart);
    const alySubtotal = calculateVendorSubtotal(cart, 'ALY');
    const cashAmount = parseFloat(cashTendered) || 0;
    // Cash is paid in nickels; other payment types stay exact.
    const amountDue = paymentMethod === 'cash' ? roundCashAmount(total) : total;
    const cashRounding = paymentMethod === 'cash' ? getCashRounding(total) : 0;
    const change = roundCashAmount(cashAmount - amountDue);

    // Auto-focus scanner input
    useEffect(() => {
        scannerRef.current?.focus();
    }, []);

    const getAutomaticCatalogDiscount = (item: Item): Discount | undefined => {
        const applicable = getApplicableDiscountForItem(item);
        if (!applicable) return undefined;

        const scopeLabel = applicable.source.scope === 'item'
            ? `item ${item.name}`
            : `category ${item.category}`;
        const titleLabel = applicable.source.title?.trim();
        const reason = titleLabel
            ? `Catalog discount: ${titleLabel}`
            : `Catalog discount: ${Number(applicable.percentOff).toFixed(2)}% off ${scopeLabel}`;

        return {
            ...createDiscount('percentage', applicable.percentOff, 'item', undefined, reason),
            source: 'catalog',
        };
    };

    const getDefaultItemDiscount = (item: Item, existing?: Discount): Discount | undefined => {
        if (existing?.source !== 'catalog') return existing;
        return getAutomaticCatalogDiscount(item);
    };

    // Refocus on click
    useEffect(() => {
        const handleClick = (e: MouseEvent) => {
            if (completedSale) return;
            const target = e.target as HTMLElement;
            const isInteractive =
                target.tagName === 'INPUT' ||
                target.tagName === 'TEXTAREA' ||
                target.tagName === 'BUTTON' ||
                target.tagName === 'A' ||
                target.closest('button') ||
                target.closest('a') ||
                target.closest('[role="button"]');
            if (!isInteractive) {
                scannerRef.current?.focus();
            }
        };
        document.addEventListener('click', handleClick);
        return () => document.removeEventListener('click', handleClick);
    }, [completedSale]);

    const handleScan = async (e: React.FormEvent) => {
        e.preventDefault();
        const sku = scanInput.trim();
        if (!sku) return;

        setScanError(null);

        // Check if item already in cart
        const existingIndex = cart.findIndex((ci) => ci.item.sku === sku);
        if (existingIndex >= 0) {
            const existing = cart[existingIndex];
            if (!canSellQuantity(existing.item, existing.quantity + 1)) {
                setScanError('No more in stock');
                setScanInput('');
                return;
            }
            const updated = createCartItem(
                existing.item,
                existing.quantity + 1,
                getDefaultItemDiscount(existing.item, existing.discount)
            );
            setCart((prev) => prev.map((ci, i) => (i === existingIndex ? updated : ci)));
            setScanInput('');
            return;
        }

        // Fetch item
        const { data: item, error } = await getItemBySku(sku);
        if (error || !item) {
            setScanError('Item not found');
            setScanInput('');
            return;
        }

        if (!canSellQuantity(item, 1)) {
            setScanError('Out of stock');
            setScanInput('');
            return;
        }

        const cartItem = createCartItem(item, 1, getAutomaticCatalogDiscount(item));
        setCart((prev) => [...prev, cartItem]);
        setScanInput('');
    };

    const updateQuantity = (index: number, newQty: number) => {
        if (newQty <= 0) {
            removeItem(index);
            return;
        }
        const item = cart[index];
        if (!canSellQuantity(item.item, newQty)) {
            setScanError(`Only ${item.item.quantity} in stock`);
            return;
        }
        const updated = createCartItem(
            item.item,
            newQty,
            getDefaultItemDiscount(item.item, item.discount)
        );
        setCart((prev) => prev.map((ci, i) => (i === index ? updated : ci)));
    };

    const removeItem = (index: number) => {
        setCart((prev) => prev.filter((_, i) => i !== index));
    };

    const handleCompleteSale = async () => {
        if (cart.length === 0) return;
        if (paymentMethod === 'cash' && cashAmount < amountDue) {
            setScanError('Insufficient cash');
            return;
        }

        setIsProcessing(true);
        setScanError(null);

        try {
            const saleId = crypto.randomUUID();
            const salePayload = {
                id: saleId,
                customer_id: selectedCustomer?.id || null,
                subtotal,
                tax_amount: taxTotal,
                total: amountDue,
                cash_rounding: cashRounding,
                discounts: [],
                discount_total: discountTotal,
                payment_method: paymentMethod,
                cash_tendered: paymentMethod === 'cash' ? cashAmount : null,
                change_given: paymentMethod === 'cash' ? change : null,
                processed_by_employee: employee?.id, // Track which employee processed
                ...(paymentMethod === 'check' ? { check_number: checkNumber.trim() || null } : {}),
            };

            // Insert sale items
            const saleItems = cart.map((ci) => ({
                sale_id: saleId,
                item_id: ci.item.id,
                consignor_id: ci.item.consignor_id,
                sku: ci.item.sku,
                name: ci.item.name,
                price: ci.item.price,
                quantity: ci.quantity,
                commission_split: ci.item.consignor?.commission_split ?? 0.6,
                consignor_pays_card_fee: ci.item.consignor?.consignor_pays_card_fee ?? false,
                discount_type: ci.discount?.type,
                discount_value: ci.discount?.value,
                discount_amount: ci.discount?.calculatedAmount ?? 0,
                discount_reason: ci.discount?.reason,
            }));

            const { data: sale, error: saleError } = await supabase.rpc('create_pos_sale_with_items', {
                p_sale: salePayload,
                p_sale_items: saleItems,
            });

            if (saleError || !sale) {
                console.error('Failed to create sale:', saleError);
                setScanError(formatSupabaseError(saleError, 'Sale could not be completed because its items could not be saved.'));
                setIsProcessing(false);
                return;
            }

            setCompletedSale({ total: amountDue, change: paymentMethod === 'cash' ? change : 0 });
        } catch (err) {
            console.error('Sale error:', err);
            setScanError(formatSupabaseError(err, 'Failed to complete sale'));
        }

        setIsProcessing(false);
    };

    const handleNewSale = () => {
        setCart([]);
        setCashTendered('');
        setPaymentMethod('cash');
        setCheckNumber('');
        setCompletedSale(null);
        setScanError(null);
        setSelectedCustomer(null);
        setCustomerSearch('');
        scannerRef.current?.focus();
    };

    // Customer search  
    useEffect(() => {
        if (customerSearch.length < 2) {
            setCustomerResults([]);
            setShowCustomerDropdown(false);
            return;
        }
        const timer = setTimeout(async () => {
            setIsSearchingCustomer(true);
            const { data } = await searchCustomers(customerSearch);
            setCustomerResults(data);
            setShowCustomerDropdown(true);
            setIsSearchingCustomer(false);
        }, 300);
        return () => clearTimeout(timer);
    }, [customerSearch, searchCustomers]);

    const handleSelectCustomer = (customer: Customer) => {
        setSelectedCustomer(customer);
        setCustomerSearch('');
        setShowCustomerDropdown(false);
    };

    const handleCreateCustomer = async () => {
        if (!newCustomerData.name.trim()) return;
        const { data, error } = await createCustomer(newCustomerData);
        if (!error && data) {
            setSelectedCustomer(data);
            setShowNewCustomerModal(false);
            setIsNewCustomerDirty(false);
            setNewCustomerData({ name: '', email: null, phone: null, notes: null, accepts_marketing: false });
        }
    };

    const openNewCustomerModal = () => {
        setIsNewCustomerDirty(false);
        setShowNewCustomerModal(true);
    };

    const closeNewCustomerModal = () => {
        if (isNewCustomerDirty && !window.confirm('Close this form and discard unsaved changes?')) {
            return;
        }
        setShowNewCustomerModal(false);
        setIsNewCustomerDirty(false);
        setNewCustomerData({ name: '', email: null, phone: null, notes: null, accepts_marketing: false });
    };

    const quickCashAmounts = [1, 5, 10, 20, 50, 100];

    return (
        <div className="animate-fadeIn h-[calc(100vh-7rem)]">
            {/* Header */}
            <div className="flex items-center justify-between mb-6">
                <h1 className="text-2xl font-bold">Point of Sale</h1>
                {cart.length > 0 && (
                    <Button variant="ghost" onClick={handleNewSale}>Clear Cart</Button>
                )}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 h-full">
                {/* Left: Scanner + Cart */}
                <div className="lg:col-span-2 flex flex-col gap-4">
                    {/* Scanner */}
                    <Card variant="outlined">
                        <CardContent>
                            <form onSubmit={handleScan}>
                                <Input
                                    ref={scannerRef}
                                    value={scanInput}
                                    onChange={(e) => setScanInput(e.target.value)}
                                    placeholder="Scan barcode or enter SKU..."
                                    inputSize="lg"
                                    leftIcon={<BarcodeIcon />}
                                    error={scanError || undefined}
                                    autoComplete="off"
                                />
                            </form>
                        </CardContent>
                    </Card>

                    {/* Cart Items */}
                    <Card variant="outlined" className="flex-1 overflow-hidden">
                        <CardContent className="h-full flex flex-col">
                            {cart.length === 0 ? (
                                <div className="flex-1 flex items-center justify-center text-center">
                                    <div>
                                        <ShoppingCartIcon />
                                        <p className="mt-2 text-[var(--color-muted)]">
                                            Scan items to add to cart
                                        </p>
                                    </div>
                                </div>
                            ) : (
                                <div className="flex-1 overflow-y-auto space-y-2">
                                    {cart.map((item, index) => (
                                        <div
                                            key={item.item.id}
                                            className="flex items-center gap-4 p-3 rounded-lg bg-[var(--color-surface-hover)] hover:bg-[var(--color-surface)] transition-colors"
                                        >
                                            <div className="flex-1 min-w-0">
                                                <p className="font-medium truncate">{item.item.name}</p>
                                                {item.item.variant_summary && (
                                                    <p className="text-xs text-[var(--color-muted)]">{item.item.variant_summary}</p>
                                                )}
                                                <p className="text-xs font-mono text-[var(--color-muted)]">{item.item.sku}</p>
                                                {belowZeroWarning(item.item, item.quantity) && (
                                                    <p className="text-xs text-[var(--color-warning)]">
                                                        {belowZeroWarning(item.item, item.quantity)}
                                                    </p>
                                                )}
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <button
                                                    onClick={() => updateQuantity(index, item.quantity - 1)}
                                                    className="w-8 h-8 rounded-lg bg-[var(--color-surface)] hover:bg-[var(--color-border)] font-bold"
                                                >
                                                    −
                                                </button>
                                                <span className="w-8 text-center font-medium">{item.quantity}</span>
                                                <button
                                                    onClick={() => updateQuantity(index, item.quantity + 1)}
                                                    className="w-8 h-8 rounded-lg bg-[var(--color-surface)] hover:bg-[var(--color-border)] font-bold"
                                                >
                                                    +
                                                </button>
                                            </div>
                                            <div className="w-24 text-right">
                                                <p className="font-medium">{formatCurrency(item.lineTotal)}</p>
                                                <p className="text-xs text-[var(--color-muted)]">@ {formatCurrency(Number(item.item.price))}</p>
                                            </div>
                                            <button
                                                onClick={() => removeItem(index)}
                                                className="p-2 text-[var(--color-muted)] hover:text-[var(--color-danger)] transition-colors"
                                            >
                                                <XIcon />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </CardContent>
                    </Card>
                </div>

                {/* Right: Customer + Totals + Tender */}
                <div className="flex flex-col gap-4">
                    {/* Customer Selection */}
                    <Card variant="outlined">
                        <CardContent>
                            <p className="text-sm font-medium mb-2">Customer (Optional)</p>
                            {selectedCustomer ? (
                                <div className="flex items-center justify-between p-3 rounded-lg bg-[var(--color-primary)]/10 border border-[var(--color-primary)]/20">
                                    <div>
                                        <p className="font-medium">{selectedCustomer.name}</p>
                                        <p className="text-xs text-[var(--color-muted)]">
                                            {selectedCustomer.phone || selectedCustomer.email || 'No contact'}
                                        </p>
                                    </div>
                                    <button
                                        onClick={() => setSelectedCustomer(null)}
                                        className="p-1.5 text-[var(--color-muted)] hover:text-[var(--color-danger)] transition-colors"
                                    >
                                        <XIcon />
                                    </button>
                                </div>
                            ) : (
                                <div className="flex gap-2">
                                    <div className="relative flex-1">
                                        <Input
                                            value={customerSearch}
                                            onChange={(e) => setCustomerSearch(e.target.value)}
                                            placeholder="Search customer..."
                                            leftIcon={isSearchingCustomer ? <LoadingSpinner size={16} /> : <SearchIcon />}
                                        />
                                        {showCustomerDropdown && customerResults.length > 0 && (
                                            <div className="absolute top-full left-0 right-0 mt-1 bg-[var(--color-card)] rounded-lg shadow-lg border border-[var(--color-border)] z-50 max-h-48 overflow-y-auto">
                                                {customerResults.map((customer) => (
                                                    <button
                                                        key={customer.id}
                                                        onClick={() => handleSelectCustomer(customer)}
                                                        className="w-full px-3 py-2 text-left hover:bg-[var(--color-surface-hover)] transition-colors"
                                                    >
                                                        <p className="font-medium text-sm">{customer.name}</p>
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                    <Button
                                        variant="secondary"
                                        onClick={openNewCustomerModal}
                                        title="Add Customer"
                                    >
                                        <UserPlusIcon />
                                    </Button>
                                </div>
                            )}
                        </CardContent>
                    </Card>

                    {/* Totals */}
                    <Card variant="elevated">
                        <CardContent className="space-y-3">
                            <div className="flex justify-between text-sm">
                                <span className="text-[var(--color-muted)]">Subtotal</span>
                                <span>{formatCurrency(subtotal)}</span>
                            </div>
                            {alySubtotal > 0 && (
                                <div className="flex justify-between text-sm">
                                    <span className="text-[var(--color-muted)]">Alywillow Subtotal</span>
                                    <span>{formatCurrency(alySubtotal)}</span>
                                </div>
                            )}
                            <div className="flex justify-between text-sm">
                                <span className="text-[var(--color-muted)]">Tax</span>
                                <span>{formatCurrency(taxTotal)}</span>
                            </div>
                            <div className="flex justify-between text-2xl font-bold pt-3 border-t border-[var(--color-border)]">
                                <span>Total</span>
                                <span className="text-[var(--color-primary)]">{formatCurrency(amountDue)}</span>
                            </div>
                        </CardContent>
                    </Card>

                    {/* Payment */}
                    <Card variant="outlined" className="flex-1">
                        <CardContent className="h-full flex flex-col">
                            <div className="flex gap-2 mb-4">
                                <button
                                    onClick={() => setPaymentMethod('cash')}
                                    className={`flex-1 py-2 px-3 rounded-lg text-sm font-medium transition-colors ${paymentMethod === 'cash'
                                        ? 'bg-[var(--color-primary)] text-[var(--color-primary-foreground)]'
                                        : 'bg-[var(--color-surface)] hover:bg-[var(--color-surface-hover)]'
                                        }`}
                                >
                                    Cash
                                </button>
                                <button
                                    onClick={() => setPaymentMethod('check')}
                                    className={`flex-1 py-2 px-3 rounded-lg text-sm font-medium transition-colors ${paymentMethod === 'check'
                                        ? 'bg-[var(--color-primary)] text-[var(--color-primary-foreground)]'
                                        : 'bg-[var(--color-surface)] hover:bg-[var(--color-surface-hover)]'
                                        }`}
                                >
                                    Check
                                </button>
                            </div>

                            {paymentMethod === 'cash' ? (
                                <>
                                    <p className="text-sm font-medium mb-2">Cash Tendered</p>
                                    <Input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={cashTendered}
                                        onChange={(e) => setCashTendered(e.target.value)}
                                        inputSize="lg"
                                        leftIcon={<span className="text-[var(--color-muted)]">$</span>}
                                        placeholder="0.00"
                                    />

                                    <div className="grid grid-cols-3 gap-2 mt-3">
                                        {quickCashAmounts.map((amount) => (
                                            <button
                                                key={amount}
                                                onClick={() => setCashTendered(amount.toString())}
                                                className="py-2 px-3 rounded-lg bg-[var(--color-surface)] hover:bg-[var(--color-surface-hover)] text-sm font-medium transition-colors"
                                            >
                                                ${amount}
                                            </button>
                                        ))}
                                        {amountDue > 0 && (
                                            <button
                                                onClick={() => setCashTendered(Math.ceil(amountDue).toString())}
                                                className="col-span-3 py-2 px-3 rounded-lg bg-[var(--color-primary)]/10 hover:bg-[var(--color-primary)]/20 text-[var(--color-primary)] text-sm font-medium transition-colors"
                                            >
                                                Exact: {formatCurrency(Math.ceil(amountDue))}
                                            </button>
                                        )}
                                    </div>

                                    {cashAmount > 0 && (
                                        <div className={`mt-4 p-4 rounded-xl text-center ${change >= 0 ? 'bg-[var(--color-success-bg)]' : 'bg-[var(--color-danger-bg)]'}`}>
                                            <p className="text-sm text-[var(--color-muted)]">
                                                {change >= 0 ? 'Change Due' : 'Amount Short'}
                                            </p>
                                            <p className={`text-3xl font-bold ${change >= 0 ? 'text-[var(--color-success)]' : 'text-[var(--color-danger)]'}`}>
                                                {formatCurrency(Math.abs(change))}
                                            </p>
                                        </div>
                                    )}
                                </>
                            ) : (
                                <>
                                    <p className="text-sm font-medium mb-2">Check Number (Optional)</p>
                                    <Input
                                        value={checkNumber}
                                        onChange={(e) => setCheckNumber(e.target.value)}
                                        inputSize="lg"
                                        placeholder="Enter check #"
                                    />
                                </>
                            )}

                            {/* Complete Sale Button */}
                            <div className="mt-auto pt-4">
                                <Button
                                    size="xl"
                                    className="w-full"
                                    onClick={handleCompleteSale}
                                    disabled={cart.length === 0 || (paymentMethod === 'cash' && cashAmount < amountDue)}
                                    isLoading={isProcessing}
                                >
                                    {paymentMethod === 'check' ? 'Complete Check Sale' : 'Complete Sale'}
                                </Button>
                            </div>
                        </CardContent>
                    </Card>
                </div>
            </div>

            {/* Sale Complete Modal */}
            <Modal
                isOpen={!!completedSale}
                onClose={handleNewSale}
                title="Sale Complete!"
                size="sm"
            >
                {completedSale && (
                    <div className="text-center py-8">
                        <div style={{ fontSize: '64px', marginBottom: '16px' }}>✓</div>
                        <p className="text-lg font-medium mb-2">Total: {formatCurrency(completedSale.total)}</p>
                        <p className="text-2xl font-bold text-[var(--color-success)] mb-6">
                            Change: {formatCurrency(completedSale.change)}
                        </p>
                        <Button size="lg" onClick={handleNewSale}>New Sale</Button>
                    </div>
                )}
            </Modal>

            {/* New Customer Modal */}
            <Modal
                isOpen={showNewCustomerModal}
                onClose={closeNewCustomerModal}
                title="Add New Customer"
                size="md"
                closeOnOverlayClick={false}
                closeOnEscape={false}
                showCloseButton
            >
                <div className="space-y-4" onChangeCapture={() => setIsNewCustomerDirty(true)}>
                    <Input
                        label="Name *"
                        value={newCustomerData.name}
                        onChange={(e) => setNewCustomerData({ ...newCustomerData, name: e.target.value })}
                        placeholder="Customer name"
                    />
                    <Input
                        label="Phone"
                        value={newCustomerData.phone || ''}
                        onChange={(e) => setNewCustomerData({ ...newCustomerData, phone: e.target.value || null })}
                        placeholder="(555) 123-4567"
                    />
                    <Input
                        label="Email"
                        type="email"
                        value={newCustomerData.email || ''}
                        onChange={(e) => setNewCustomerData({ ...newCustomerData, email: e.target.value || null })}
                        placeholder="customer@example.com"
                    />
                    <label className="flex items-center gap-2 text-sm text-[var(--color-foreground)]">
                        <input
                            type="checkbox"
                            checked={newCustomerData.accepts_marketing}
                            onChange={(e) => setNewCustomerData({ ...newCustomerData, accepts_marketing: e.target.checked })}
                            className="h-4 w-4 rounded border-[var(--color-border)]"
                        />
                        Accepts marketing emails
                    </label>
                    <div className="flex gap-3 pt-4">
                        <Button variant="ghost" onClick={closeNewCustomerModal} className="flex-1">
                            Cancel
                        </Button>
                        <Button onClick={handleCreateCustomer} className="flex-1" disabled={!newCustomerData.name.trim()}>
                            Add Customer
                        </Button>
                    </div>
                </div>
            </Modal>
        </div>
    );
}

function BarcodeIcon() {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 5v14M8 5v14M12 5v14M17 5v14M21 5v14" />
        </svg>
    );
}

function ShoppingCartIcon() {
    return (
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--color-muted-foreground)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="8" cy="21" r="1" />
            <circle cx="19" cy="21" r="1" />
            <path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12" />
        </svg>
    );
}

function XIcon() {
    return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M18 6 6 18M6 6l12 12" />
        </svg>
    );
}

function SearchIcon() {
    return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
        </svg>
    );
}

function UserPlusIcon() {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
            <circle cx="8.5" cy="7" r="4" />
            <line x1="20" y1="8" x2="20" y2="14" />
            <line x1="23" y1="11" x2="17" y2="11" />
        </svg>
    );
}
