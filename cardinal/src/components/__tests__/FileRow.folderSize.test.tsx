import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import { FileRow } from '../FileRow';
import { formatTimestamp } from '../../utils/format';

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
          folderSize: {
            size: 5_000_000,
            stale: false,
            incomplete: false,
            measuredAt: 1_700_000_000,
          },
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
        item={{
          ...dirItem,
          folderSize: { size: 5_000_000, stale: true, incomplete: true, measuredAt: 1_700_000_000 },
        }}
        onSelect={vi.fn()}
      />,
    );
    expect(container.querySelector('.size-stale')?.textContent).toContain('⏳');
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(size());
    const hint = screen.getByRole('tooltip').textContent;
    expect(hint).toContain(`Last scanned: ${formatTimestamp(1_700_000_000)}`);
    expect(hint).toContain('changed since the last size scan');
    expect(hint).toContain('could not be read');
    fireEvent.mouseLeave(size());
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('says how long ago a recent scan was, up to date when pointed at', () => {
    vi.useFakeTimers();
    try {
      const measuredAt = 1_700_000_000;
      vi.setSystemTime((measuredAt + 3 * 3600 + 12 * 60) * 1000);
      const { container } = render(
        <FileRow
          rowIndex={0}
          item={{ ...dirItem, folderSize: { size: 1, stale: true, incomplete: false, measuredAt } }}
          onSelect={vi.fn()}
        />,
      );
      const size = container.querySelector('.size-text') as HTMLElement;
      const hint = () => screen.getByRole('tooltip').textContent;
      fireEvent.mouseEnter(size);
      expect(hint()).toContain('Last scanned: 3 h 12 min ago');
      fireEvent.mouseLeave(size);
      vi.setSystemTime((measuredAt + 5 * 3600) * 1000);
      fireEvent.mouseEnter(size);
      expect(hint()).toContain('Last scanned: 5 hours ago');
    } finally {
      vi.useRealTimers();
    }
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
