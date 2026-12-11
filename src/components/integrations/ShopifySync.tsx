import { useNavigate } from 'react-router-dom';
import { Button } from '../ui/Button';
import { Card, CardContent } from '../ui/Card';

/** The Shopify card on the Integrations page: the setup, rollout and monitoring live on their own page. */
export function ShopifySync() {
    const navigate = useNavigate();
    return (
        <Card>
            <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-[var(--color-muted)]">
                    Keep inventory counts in step between RavenPOS and your Shopify store. Connect the store, link items, turn sync on step by step, and undo it if needed.
                </p>
                <Button variant="secondary" className="shrink-0" onClick={() => navigate('/admin/shopify-setup')}>
                    Open Shopify sync
                </Button>
            </CardContent>
        </Card>
    );
}
