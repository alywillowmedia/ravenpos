import { Header } from '../components/layout/Header';
import { Button } from '../components/ui/Button';
import { LoadingSpinner } from '../components/ui/LoadingSpinner';
import { ActivitySection } from '../components/integrations/shopify/ActivitySection';
import { AlertsSection } from '../components/integrations/shopify/AlertsSection';
import { PacksSection } from '../components/integrations/shopify/PacksSection';
import { QueueSection } from '../components/integrations/shopify/QueueSection';
import { ResumeSection } from '../components/integrations/shopify/ResumeSection';
import { RolloutSection } from '../components/integrations/shopify/RolloutSection';
import { StatusSection } from '../components/integrations/shopify/StatusSection';
import { UndoSection } from '../components/integrations/shopify/UndoSection';
import { useShopifySync } from '../hooks/useShopifySync';

// Admin only: the route sits under ProtectedRoute requiredRole="admin" in App.tsx, and the data comes from admin-only
// functions and tables. The page reads tables and calls one admin function; it never writes a table or talks to Shopify.
export function ShopifySetup() {
    const sync = useShopifySync();

    return (
        <div className="mx-auto w-full max-w-4xl p-4 sm:p-6">
            <Header
                title="Shopify sync"
                description="Keep inventory counts in step between RavenPOS and your Shopify store."
                actions={
                    <Button variant="secondary" size="sm" onClick={() => void sync.refresh()} disabled={sync.busy !== null || sync.isLoading}>
                        Refresh
                    </Button>
                }
            />

            {sync.isLoading ? (
                <div className="flex items-center gap-3 py-10 text-sm text-[var(--color-muted)]">
                    <LoadingSpinner size={20} />
                    Loading sync status
                </div>
            ) : (
                <div className="space-y-6">
                    {sync.error && (
                        <p role="alert" className="rounded-lg bg-[var(--color-danger-bg)] px-3 py-2 text-sm text-[var(--color-danger)]">
                            {sync.error}
                        </p>
                    )}
                    {sync.busy !== null && (
                        <p role="status" className="rounded-lg bg-[var(--color-info-bg)] px-3 py-2 text-sm text-[var(--color-foreground)]">
                            Working. Other buttons are locked until this finishes.
                        </p>
                    )}
                    <StatusSection sync={sync} />
                    <PacksSection sync={sync} />
                    <AlertsSection sync={sync} />
                    <RolloutSection sync={sync} />
                    <QueueSection sync={sync} />
                    <ResumeSection sync={sync} />
                    <UndoSection sync={sync} />
                    <ActivitySection sync={sync} />
                </div>
            )}
        </div>
    );
}
