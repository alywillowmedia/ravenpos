// Pure, web-standard helpers for the worker's auth decision (unit-tested under Node).

/** Extracts the token from `Bearer <token>`; null when the scheme is wrong or the token is empty. */
export function parseBearer(header: string | null | undefined): string | null {
    if (!header) return null;
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m) return null;
    const token = m[1].trim();
    return token ? token : null;
}

/** Compares without early exit on content. An unset or empty expected secret never matches. */
export function secretMatches(provided: string, expected: string | null | undefined): boolean {
    if (!expected || !provided) return false;
    const enc = new TextEncoder();
    const a = enc.encode(provided);
    const b = enc.encode(expected);
    let diff = a.length ^ b.length;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
    return diff === 0;
}
