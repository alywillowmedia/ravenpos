import { Header } from '../components/layout/Header';
import { ShopifySync } from '../components/integrations/ShopifySync';

export function Integrations() {
    return (
        <div className="p-6">
            <Header
                title="Integrations"
                description="Connect RavenPOS with external platforms"
            />

            <div className="mt-6 max-w-4xl">
                <section>
                    <div className="flex items-center justify-between mb-4">
                        <h2 className="text-xl font-semibold text-[var(--color-foreground)] flex items-center gap-2">
                            <ShopifyBrandIcon />
                            Shopify
                        </h2>
                    </div>

                    <ShopifySync />
                </section>
            </div>
        </div>
    );
}

function ShopifyBrandIcon() {
    return (
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
            <path
                d="M15.5 3.5c-.1 0-.2 0-.3-.1-.1 0-.2-.1-.2-.2 0-.1-.1-.2-.1-.3 0-.2.1-.4.3-.5.1-.1.3-.2.5-.2l.5.1c.2 0 .4.2.4.4l.6 4.1c0 .2-.1.4-.3.5l-1 .3c-.2.1-.4 0-.5-.1-.2-.1-.2-.3-.2-.5l.3-3.5z"
                fill="#95BF47"
            />
            <path
                d="M21 6.2l-3.6-.6-.7 3.3c0 .2-.2.3-.4.4l-2.7.5c-.2 0-.4 0-.5-.2-.1-.1-.1-.3-.1-.5l1.2-3-2.3-.4c-.2 0-.3-.2-.4-.3l-.8-2.1c-.1-.2-.1-.4.1-.5.1-.2.3-.2.5-.2l8.1 1.2c.4.1.8.4.8.9v.9c-.1.3-.2.5-.4.6h.2zM14 10.6l.6 3.9c0 .2 0 .4-.2.5-.1.1-.3.1-.5.1l-2.5-1.1-3.8 3.1c-.1.1-.3.1-.5.1-.2-.1-.3-.2-.3-.4l-.6-5.2 5.6-1.1c.2 0 .4 0 .5.2.1.1.2.3.1.5l-.2.9 1.8.5zM4.6 10.7l-.5 4.3c0 .2 0 .4.2.5.1.1.3.1.5.1l2.2-.9 1.8 1.4c.1.1.3.1.5.1.2-.1.3-.2.3-.4l.5-4.3-5.5-.8z"
                fill="#5E8E3E"
            />
        </svg>
    );
}
