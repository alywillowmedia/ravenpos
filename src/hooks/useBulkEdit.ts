import { useState, useCallback, useMemo } from 'react';
import type { ItemInput } from '../types';
import { QUANTITY_ADJUST_FIELD, splitStagedChanges, stagedAdjustRequestId, type QuantityAdjustment } from '../lib/syncedQuantity';

export interface StagedChange {
    field: keyof ItemInput | typeof QUANTITY_ADJUST_FIELD;
    originalValue: unknown;
    newValue: unknown;
    /** For a synced row's "Adjust by" amount: the request id of this change, kept while the amount is unchanged (a retry reuses it). */
    requestId?: string;
}

export interface BulkEditState {
    isActive: boolean;
    selectedIds: Set<string>;
    lastSelectedId: string | null;
    stagedChanges: Map<string, Map<string, StagedChange>>;
}

export interface UseBulkEditReturn {
    // State
    isActive: boolean;
    selectedIds: Set<string>;
    selectedCount: number;
    hasChanges: boolean;

    // Mode controls
    toggleBulkEditMode: () => void;
    exitBulkEditMode: (force?: boolean) => boolean;

    // Selection controls
    selectItem: (id: string) => void;
    deselectItem: (id: string) => void;
    toggleSelection: (id: string, options?: { shiftKey?: boolean; visibleIds?: string[] }) => void;
    selectAll: (ids: string[]) => void;
    deselectAll: () => void;
    isSelected: (id: string) => boolean;

    // Change management
    stageChange: (itemId: string, field: keyof ItemInput | typeof QUANTITY_ADJUST_FIELD, newValue: unknown, originalValue: unknown) => void;
    getStagedChanges: (itemId: string) => Map<string, StagedChange> | undefined;
    getAllStagedChanges: () => Map<string, Map<string, StagedChange>>;
    getChangeSummary: () => Array<{
        itemId: string;
        changes: Array<{ field: string; from: unknown; to: unknown }>;
    }>;
    hasItemChanges: (itemId: string) => boolean;
    clearChanges: () => void;
    replaceStagedChanges: (next: Map<string, Map<string, StagedChange>>) => void;
    discardItemChanges: (itemId: string) => void;

    // Prepare updates for commit
    prepareUpdates: () => Array<{ id: string; changes: Partial<ItemInput>; adjustment?: QuantityAdjustment }>;
}

export function useBulkEdit(): UseBulkEditReturn {
    const [state, setState] = useState<BulkEditState>({
        isActive: false,
        selectedIds: new Set(),
        lastSelectedId: null,
        stagedChanges: new Map(),
    });

    // Derived state
    const selectedCount = state.selectedIds.size;
    const hasChanges = state.stagedChanges.size > 0;

    // Mode controls
    const toggleBulkEditMode = useCallback(() => {
        setState((prev) => ({
            ...prev,
            isActive: !prev.isActive,
            // Clear selection when exiting
            selectedIds: prev.isActive ? new Set() : prev.selectedIds,
            lastSelectedId: prev.isActive ? null : prev.lastSelectedId,
            stagedChanges: prev.isActive ? new Map() : prev.stagedChanges,
        }));
    }, []);

    const exitBulkEditMode = useCallback((force = false): boolean => {
        if (!force && state.stagedChanges.size > 0) {
            // Return false to indicate there are unsaved changes
            return false;
        }
        setState({
            isActive: false,
            selectedIds: new Set(),
            lastSelectedId: null,
            stagedChanges: new Map(),
        });
        return true;
    }, [state.stagedChanges.size]);

    // Selection controls
    const selectItem = useCallback((id: string) => {
        setState((prev) => {
            const newSelected = new Set(prev.selectedIds);
            newSelected.add(id);
            return { ...prev, selectedIds: newSelected, lastSelectedId: id };
        });
    }, []);

    const deselectItem = useCallback((id: string) => {
        setState((prev) => {
            const newSelected = new Set(prev.selectedIds);
            newSelected.delete(id);
            // Also clear staged changes for this item
            const newChanges = new Map(prev.stagedChanges);
            newChanges.delete(id);
            return { ...prev, selectedIds: newSelected, stagedChanges: newChanges, lastSelectedId: id };
        });
    }, []);

    const toggleSelection = useCallback((id: string, options?: { shiftKey?: boolean; visibleIds?: string[] }) => {
        setState((prev) => {
            const shiftKey = options?.shiftKey ?? false;
            const visibleIds = options?.visibleIds ?? [];
            const newSelected = new Set(prev.selectedIds);
            const newChanges = new Map(prev.stagedChanges);

            if (shiftKey && prev.lastSelectedId && visibleIds.length > 0) {
                const startIndex = visibleIds.indexOf(prev.lastSelectedId);
                const endIndex = visibleIds.indexOf(id);

                if (startIndex !== -1 && endIndex !== -1) {
                    const rangeStart = Math.min(startIndex, endIndex);
                    const rangeEnd = Math.max(startIndex, endIndex);
                    const rangeIds = visibleIds.slice(rangeStart, rangeEnd + 1);
                    const shouldSelectRange = !prev.selectedIds.has(id);

                    rangeIds.forEach((rangeId) => {
                        if (shouldSelectRange) {
                            newSelected.add(rangeId);
                            return;
                        }

                        newSelected.delete(rangeId);
                        newChanges.delete(rangeId);
                    });

                    return { ...prev, selectedIds: newSelected, stagedChanges: newChanges, lastSelectedId: id };
                }
            }

            if (newSelected.has(id)) {
                newSelected.delete(id);
                // Also clear staged changes for this item
                newChanges.delete(id);
                return { ...prev, selectedIds: newSelected, stagedChanges: newChanges, lastSelectedId: id };
            } else {
                newSelected.add(id);
                return { ...prev, selectedIds: newSelected, lastSelectedId: id };
            }
        });
    }, []);

    const selectAll = useCallback((ids: string[]) => {
        setState((prev) => ({
            ...prev,
            selectedIds: new Set(ids),
            lastSelectedId: null,
        }));
    }, []);

    const deselectAll = useCallback(() => {
        setState((prev) => ({
            ...prev,
            selectedIds: new Set(),
            lastSelectedId: null,
            stagedChanges: new Map(),
        }));
    }, []);

    const isSelected = useCallback((id: string): boolean => {
        return state.selectedIds.has(id);
    }, [state.selectedIds]);

    // Change management
    const stageChange = useCallback((
        itemId: string,
        field: keyof ItemInput | typeof QUANTITY_ADJUST_FIELD,
        newValue: unknown,
        originalValue: unknown
    ) => {
        setState((prev) => {
            const newChanges = new Map(prev.stagedChanges);
            const itemChanges = new Map(newChanges.get(itemId) || new Map());

            // If new value equals original, remove the change
            if (newValue === originalValue) {
                itemChanges.delete(field);
                if (itemChanges.size === 0) {
                    newChanges.delete(itemId);
                } else {
                    newChanges.set(itemId, itemChanges);
                }
            } else {
                if (field === QUANTITY_ADJUST_FIELD) {
                    // One request id per staged amount: re-staging the same amount keeps it, a new amount gets a new one.
                    const requestId = stagedAdjustRequestId(itemChanges.get(field), newValue);
                    itemChanges.set(field, { field, originalValue, newValue, requestId });
                } else {
                    itemChanges.set(field, { field, originalValue, newValue });
                }
                newChanges.set(itemId, itemChanges);
            }

            return { ...prev, stagedChanges: newChanges };
        });
    }, []);

    const getStagedChanges = useCallback((itemId: string) => {
        return state.stagedChanges.get(itemId);
    }, [state.stagedChanges]);

    const getAllStagedChanges = useCallback(() => {
        return state.stagedChanges;
    }, [state.stagedChanges]);

    const getChangeSummary = useCallback(() => {
        const summary: Array<{
            itemId: string;
            changes: Array<{ field: string; from: unknown; to: unknown }>;
        }> = [];

        state.stagedChanges.forEach((itemChanges, itemId) => {
            const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
            itemChanges.forEach((change, field) => {
                changes.push({
                    field,
                    from: change.originalValue,
                    to: change.newValue,
                });
            });
            if (changes.length > 0) {
                summary.push({ itemId, changes });
            }
        });

        return summary;
    }, [state.stagedChanges]);

    const hasItemChanges = useCallback((itemId: string): boolean => {
        const changes = state.stagedChanges.get(itemId);
        return !!changes && changes.size > 0;
    }, [state.stagedChanges]);

    const clearChanges = useCallback(() => {
        setState((prev) => ({
            ...prev,
            stagedChanges: new Map(),
        }));
    }, []);

    const replaceStagedChanges = useCallback((next: Map<string, Map<string, StagedChange>>) => {
        setState((prev) => ({ ...prev, stagedChanges: next }));
    }, []);

    const discardItemChanges = useCallback((itemId: string) => {
        setState((prev) => {
            const newChanges = new Map(prev.stagedChanges);
            newChanges.delete(itemId);
            return { ...prev, stagedChanges: newChanges };
        });
    }, []);

    // Prepare updates for database commit
    const prepareUpdates = useCallback(() => {
        const updates: Array<{ id: string; changes: Partial<ItemInput>; adjustment?: QuantityAdjustment }> = [];

        state.stagedChanges.forEach((itemChanges, itemId) => {
            // A synced row's typed "Adjust by" amount stays a delta; everything else is a field value.
            const { changes, adjustment } = splitStagedChanges(itemChanges);
            if (Object.keys(changes).length > 0 || adjustment !== undefined) {
                updates.push({ id: itemId, changes: changes as Partial<ItemInput>, adjustment });
            }
        });

        return updates;
    }, [state.stagedChanges]);

    return useMemo(() => ({
        // State
        isActive: state.isActive,
        selectedIds: state.selectedIds,
        selectedCount,
        hasChanges,

        // Mode controls
        toggleBulkEditMode,
        exitBulkEditMode,

        // Selection controls
        selectItem,
        deselectItem,
        toggleSelection,
        selectAll,
        deselectAll,
        isSelected,

        // Change management
        stageChange,
        getStagedChanges,
        getAllStagedChanges,
        getChangeSummary,
        hasItemChanges,
        clearChanges,
        replaceStagedChanges,
        discardItemChanges,

        // Prepare updates
        prepareUpdates,
    }), [
        state.isActive,
        state.selectedIds,
        selectedCount,
        hasChanges,
        toggleBulkEditMode,
        exitBulkEditMode,
        selectItem,
        deselectItem,
        toggleSelection,
        selectAll,
        deselectAll,
        isSelected,
        stageChange,
        getStagedChanges,
        getAllStagedChanges,
        getChangeSummary,
        hasItemChanges,
        clearChanges,
        replaceStagedChanges,
        discardItemChanges,
        prepareUpdates,
    ]);
}
