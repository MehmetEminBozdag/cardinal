import { describe, expect, it } from 'vitest';
import { isCloudPath } from '../cloud';

describe('isCloudPath', () => {
  it('matches items inside cloud provider folders only', () => {
    expect(isCloudPath('/Users/me/Library/CloudStorage/GoogleDrive-a/My Drive/x.pdf')).toBe(true);
    expect(isCloudPath('/Users/me/Library/Mobile Documents/com~apple~CloudDocs/notes.txt')).toBe(
      true,
    );
    expect(isCloudPath('/Users/me/Library/CloudStorage/GoogleDrive-a')).toBe(false);
    expect(isCloudPath('/Users/me/Downloads/x.pdf')).toBe(false);
  });
});
