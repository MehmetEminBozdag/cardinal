import { render } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import { FileRow } from '../FileRow';

const dirItem = {
  path: '/Users/me/Projects',
  metadata: { type: 1, size: 0, mtime: 0, ctime: 0 },
};

describe('FileRow folder sizes and cloud items', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en-US');
  });

  it('shows a scanned folder size, with an hourglass only when it is stale', () => {
    const { container, rerender } = render(
      <FileRow
        rowIndex={0}
        item={{
          ...dirItem,
          folderSize: { size: 5_000_000, stale: false, incomplete: false },
        }}
        onSelect={vi.fn()}
      />,
    );
    const size = () => container.querySelector('.size-text') as HTMLElement;
    expect(size().textContent).toMatch(/^5(\.00?)? MB$/);
    expect(container.querySelector('.size-stale')).toBeNull();

    rerender(
      <FileRow
        rowIndex={0}
        item={{ ...dirItem, folderSize: { size: 5_000_000, stale: true, incomplete: true } }}
        onSelect={vi.fn()}
      />,
    );
    expect(container.querySelector('.size-stale')?.textContent).toContain('⏳');
    expect(size().getAttribute('title')).toContain('changed since the last size scan');
    expect(size().getAttribute('title')).toContain('could not be read');
  });

  it('keeps folders without a scanned size as a dash', () => {
    const { container } = render(<FileRow rowIndex={0} item={dirItem} onSelect={vi.fn()} />);
    expect(container.querySelector('.size-text')?.textContent).toBe('—');
  });

  it('fades cloud-only items and explains why in the tooltip', () => {
    const { container } = render(
      <FileRow
        rowIndex={0}
        item={{
          path: '/Users/me/Library/CloudStorage/GoogleDrive-x/My Drive/report.pdf',
          metadata: { type: 0, size: 4096, mtime: 0, ctime: 0 },
          cloud: 'online',
        }}
        onSelect={vi.fn()}
      />,
    );
    const row = container.querySelector('.columns') as HTMLElement;
    expect(row.className).toContain('row-cloud-online');
    expect(row.getAttribute('title')).toContain('In the cloud only');
  });
});
