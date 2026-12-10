import { Header } from '../components/layout/Header';
import { Card, CardContent } from '../components/ui/Card';

export function ShopifySetup() {
    return (
        <div className="p-6 max-w-2xl mx-auto">
            <Header
                title="Shopify Store Setup"
                description="Connect a Shopify store to sync inventory"
            />
            <Card className="mt-6">
                <CardContent className="p-6">
                    <p className="text-[var(--color-muted)]">Shopify sync is being upgraded</p>
                </CardContent>
            </Card>
        </div>
    );
}
