import { describe, expect, it } from 'vitest';
import i18n, { LANGUAGE_OPTIONS } from '../config';
import enUS from '../resources/en-US.json';

function entries(value: unknown, prefix = ''): [string, string][] {
  if (typeof value === 'string') return [[prefix, value]];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid translation at ${prefix}`);
  }
  return Object.entries(value).flatMap(([key, child]) =>
    entries(child, prefix ? `${prefix}.${key}` : key),
  );
}

const reference = new Map(entries(enUS));
const variables = (text: string) => (text.match(/{{[^{}]+}}/g) ?? []).sort();

describe('translation resources', () => {
  it.each(LANGUAGE_OPTIONS)('$code has every UI string with matching variables', ({ code }) => {
    // Read the bundle directly so the English fallback cannot hide missing strings.
    const translations = new Map(entries(i18n.getResourceBundle(code, 'translation')));
    const rules = new Intl.PluralRules(code);
    for (const [key, source] of reference) {
      const translated = translations.get(key) ?? '';
      expect(translated.trim(), key).not.toBe('');
      // Russian and Ukrainian also use "one" for 21, 31, etc. Show the actual count.
      const expected =
        key.endsWith('_one') && rules.select(21) === 'one'
          ? (reference.get(key.replace(/_one$/, '_other')) ?? source)
          : source;
      expect(variables(translated), key).toEqual(variables(expected));
    }
  });

  it.each(LANGUAGE_OPTIONS)(
    '$code resolves plural forms locally and preserves counts',
    ({ code }) => {
      for (const [key, source] of reference) {
        if (!key.endsWith('_other')) continue;
        const base = key.slice(0, -6);
        for (const count of [0, 1, 2, 3, 5, 11, 21, 1_000_000]) {
          const result = i18n.t(base, {
            lng: code,
            count,
            formatted: String(count),
            returnDetails: true,
          });
          const label = `${base} (${count})`;
          expect(result.usedLng, label).toBe(code);
          if (count !== 1) {
            expect(result.res, label).toContain(String(count));
            const local = i18n.getResource(code, 'translation', result.exactUsedKey);
            expect(variables(local), label).toEqual(variables(source));
          }
        }
      }
    },
  );
});
