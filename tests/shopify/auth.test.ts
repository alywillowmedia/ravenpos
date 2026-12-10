import { describe, expect, it } from 'vitest';
import { parseBearer, secretMatches } from '../../supabase/functions/_shared/shopifySync/auth.ts';

describe('secretMatches', () => {
    it('matches an equal secret', () => expect(secretMatches('s3cret', 's3cret')).toBe(true));
    it('rejects a different secret', () => expect(secretMatches('s3creT', 's3cret')).toBe(false));
    it('rejects unequal lengths, including prefixes', () => {
        expect(secretMatches('s3cre', 's3cret')).toBe(false);
        expect(secretMatches('s3cret!', 's3cret')).toBe(false);
    });
    it('never matches when the expected secret is unset or empty', () => {
        expect(secretMatches('', '')).toBe(false);
        expect(secretMatches('anything', '')).toBe(false);
        expect(secretMatches('anything', undefined)).toBe(false);
        expect(secretMatches('anything', null)).toBe(false);
    });
    it('never matches an empty provided token', () => expect(secretMatches('', 's3cret')).toBe(false));
});

describe('parseBearer', () => {
    it('extracts the token', () => expect(parseBearer('Bearer abc.def')).toBe('abc.def'));
    it('is case-insensitive on the scheme', () => expect(parseBearer('bearer abc')).toBe('abc'));
    it('rejects the wrong scheme', () => {
        expect(parseBearer('Basic abc')).toBeNull();
        expect(parseBearer('abc')).toBeNull();
    });
    it('rejects missing or empty tokens', () => {
        expect(parseBearer(null)).toBeNull();
        expect(parseBearer(undefined)).toBeNull();
        expect(parseBearer('')).toBeNull();
        expect(parseBearer('Bearer')).toBeNull();
        expect(parseBearer('Bearer    ')).toBeNull();
    });
});
