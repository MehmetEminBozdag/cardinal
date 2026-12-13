import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import StatusBar, { formatAgo } from '../StatusBar';

const baseProps = {
  scannedFiles: 0,
  processedEvents: 0,
  lifecycleState: 'Ready' as const,
  searchDurationMs: 12,
  resultCount: 3,
  activeTab: 'files' as const,
  onTabChange: vi.fn(),
  onRequestRescan: vi.fn(),
  rescanErrorCount: 0,
  indexingPaused: false,
  onToggleIndexing: vi.fn(),
};

describe('StatusBar folder size scan', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en-US');
  });

  it('formats the time since the last scan', () => {
    const now = 1_000_000_000_000;
    expect(formatAgo(now / 1000 - 30, now, 'en-US')).toBe('this minute');
    expect(formatAgo(now / 1000 - 3 * 3600, now, 'en-US')).toBe('3 hours ago');
    expect(formatAgo(now / 1000 - 2 * 86400, now, 'en-US')).toBe('2 days ago');
  });

  it('shows the scan age next to the search summary and rescans on click', () => {
    const onRefreshFolderSizes = vi.fn();
    render(
      <StatusBar
        {...baseProps}
        folderSizeScan={{ scannedAt: Date.now() / 1000 - 2 * 3600, scanning: false }}
        onRefreshFolderSizes={onRefreshFolderSizes}
      />,
    );
    expect(screen.getByText('Folder sizes:')).toBeTruthy();
    expect(screen.getByText('2 hours ago')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Rescan folder sizes now' }));
    expect(onRefreshFolderSizes).toHaveBeenCalledTimes(1);
  });

  it('disables the refresh while a scan runs', () => {
    render(
      <StatusBar
        {...baseProps}
        folderSizeScan={{ scannedAt: null, scanning: true }}
        onRefreshFolderSizes={vi.fn()}
      />,
    );
    expect(screen.getByText('scanning…')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Rescan folder sizes now' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});
