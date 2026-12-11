// The alert e-mail sender (Resend). Plain TypeScript: the key, the address and fetch are injected, so
// Vitest runs it under Node; the Deno wrapper (_shared/shopifyAlertEmail.ts) reads them from the environment.

/** A hung e-mail must not eat the worker's time budget: the request is aborted after this long. */
export const ALERT_EMAIL_TIMEOUT_MS = 8000;

export type ResendSenderOptions = {
    apiKey: string | undefined;
    to: string | undefined;
    fetch: typeof fetch;
    timeoutMs?: number;
};

/** Returns a sender that logs and skips when the key or the address is unset. Throws on an error status or a timeout. */
export function createResendSender(opts: ResendSenderOptions): (subject: string, text: string) => Promise<void> {
    const timeoutMs = opts.timeoutMs ?? ALERT_EMAIL_TIMEOUT_MS;
    return async (subject, text) => {
        if (!opts.apiKey || !opts.to) {
            console.error('Alert email not configured; skipping email');
            return;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let res: Response;
        try {
            res = await opts.fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${opts.apiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    from: 'RavenPOS <email@ravenlia.com>',
                    to: [opts.to],
                    subject,
                    text,
                }),
                signal: controller.signal,
            });
        } catch (e) {
            if (controller.signal.aborted) throw new Error(`Alert email timed out after ${timeoutMs} ms`);
            throw e;
        } finally {
            clearTimeout(timer);
        }
        if (!res.ok) throw new Error(`Resend responded ${res.status}`);
    };
}
