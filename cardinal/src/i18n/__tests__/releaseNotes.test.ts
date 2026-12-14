import { describe, expect, it } from 'vitest';
import original from '../../../../docs/release-notes/0.1.24.md?raw';
import latest from '../../../../docs/release-notes/0.1.24-fork.4.md?raw';
import { LANGUAGE_OPTIONS } from '../config';

describe('localized release notes', () => {
  it.each(LANGUAGE_OPTIONS)('contains release notes for $code', ({ code }) => {
    expect(original).toContain(`## ${code}`);
    const sections = latest.split(/^## /m).filter((section) => section.startsWith(`${code}\n`));
    expect(sections).toHaveLength(1);
    expect(sections[0].trim().length).toBeGreaterThan(code.length);
  });
});
