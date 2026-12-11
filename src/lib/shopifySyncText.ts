// Server messages are shown as the server wrote them, except that the few phrases that use internal words
// ("outbox", "reconcile", "delta", "snapshot") are said in the page's own words ("queue", "check against Shopify",
// "change", "recovery point"). One function, used for every server message the page shows.

const KNOWN: [RegExp, string | ((m: RegExpMatchArray) => string)][] = [
    [/Outbox row not found(?::\s*\S+)?/i, 'Change not found'],
    [/Outbox row is not awaiting review(?::\s*\S+)?/i, 'This change is not waiting for review'],
    [/Outbox row cannot be retried(?::\s*\S+)?/i, 'This change cannot be tried again'],
    [/Outbox row is voided(?::\s*\S+)?/i, 'This change was discarded'],
    [/Reconcile found (\d+) mismatched items/i, (m) => `A check against Shopify found ${m[1]} mismatched items`],
    [/Snapshot batch not found/i, 'Recovery point not found'],
    [/Snapshot required before linking/i, 'Save a recovery point before linking'],
    [/Item is not in the snapshot batch(?::\s*\S+)?/i, 'Item is not in the recovery point'],
];

/** The text with internal words replaced; text that has none is returned unchanged. */
export function plainServerText(text: string): string {
    let out = text;
    for (const [pattern, replacement] of KNOWN) {
        out = out.replace(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`), (...args) => {
            if (typeof replacement === 'string') return replacement;
            const groups = args.slice(0, -2).map(String);
            return replacement(groups as unknown as RegExpMatchArray);
        });
    }
    return out
        .replace(/\boutbox\b/gi, 'queue')
        .replace(/\breconcil\w*/gi, 'check against Shopify')
        .replace(/\bdeltas\b/gi, 'changes')
        .replace(/\bdelta\b/gi, 'change')
        .replace(/\bsnapshots?\b/gi, 'recovery point');
}
