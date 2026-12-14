import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import type { SizeListing, SizeStatus } from '../../hooks/useFolderSizes';
import { SizesPanel } from '../SizesPanel';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(null),
}));

const status: SizeStatus = {
  phase: 'ready',
  rootPath: '/',
  scanningPath: null,
  scannedFiles: 0,
  scannedDirs: 0,
  scannedBytes: 0,
  totalSize: 1,
  totalFiles: 1,
  unreadableCount: 282,
  scannedAt: 0,
  lastScanMs: 1,
  fromSnapshot: false,
  idleScan: false,
  pendingUpdates: 0,
  outdatedFolders: 0,
  version: 1,
  trashSize: null,
};

const sizes = {
  status,
  home: '/Users/me',
  currentPath: '/',
  listing: null,
  suggestions: [],
  volume: null,
  cloudFolders: [] as { name: string; path: string }[],
  mode: 'list' as const,
  setMode: vi.fn(),
  error: null,
  scan: vi.fn(),
  rescanCurrent: vi.fn(),
  cancel: vi.fn(),
  refreshFolderSizes: vi.fn(),
  navigate: vi.fn(),
  goUp: vi.fn(),
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
);

describe('SizesPanel unreadable folders notice', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
  });

  it('lists unreadable folders with their reason when Full Disk Access is granted', async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === 'get_unreadable_folders'
        ? Promise.resolve({
            total: 2,
            items: [
              {
                path: '/private/var/run/mds',
                errno: 13,
                reason: 'permission',
                owner: 'root',
                mode: 'drwx------',
              },
              {
                path: '/private/var/db/locked',
                errno: 1,
                reason: 'protected',
                owner: 'root',
                mode: 'drwxr-xr-x',
              },
            ],
          })
        : Promise.resolve(null),
    );
    const onRequestFullDiskAccess = vi.fn();
    render(
      <SizesPanel
        sizes={sizes}
        filterQuery=""
        onItemContextMenu={vi.fn()}
        onRequestFullDiskAccess={onRequestFullDiskAccess}
        fullDiskAccessGranted
      />,
      { wrapper },
    );

    expect(screen.queryByText(/grant Full Disk Access/i)).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: /282 protected folders could not be read/ }),
    );

    const dialog = await screen.findByRole('dialog', { name: 'Folders that could not be read' });
    await waitFor(() => expect(dialog.textContent).toContain('/private/var/run/mds'));
    expect(dialog.textContent).toContain('Owner only (1)');
    expect(dialog.textContent).toContain('Protected by macOS (1)');
    expect(dialog.textContent).toContain('root · drwx------');
    expect(onRequestFullDiskAccess).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '/private/var/run/mds' }));
    expect(invoke).toHaveBeenCalledWith('open_in_finder', { path: '/private/var/run/mds' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('locks only folders that are unreadable themselves and fades cloud items', () => {
    const listing: SizeListing = {
      path: '/',
      rootPath: '/',
      size: 300,
      logicalSize: 300,
      cloudOnlyCount: 0,
      fileCount: 3,
      unreadableCount: 1,
      cloud: { '/Drive': 'online' },
      items: [
        {
          name: 'Users',
          path: '/Users',
          kind: 'dir',
          size: 200,
          logicalSize: 200,
          fileCount: 2,
          unreadableCount: 1,
          unreadable: false,
          cloudOnly: false,
          cloudOnlyCount: 0,
        },
        {
          name: 'locked',
          path: '/locked',
          kind: 'dir',
          size: 0,
          logicalSize: 0,
          fileCount: 0,
          unreadableCount: 1,
          unreadable: true,
          cloudOnly: false,
          cloudOnlyCount: 0,
        },
        {
          name: 'Drive',
          path: '/Drive',
          kind: 'dir',
          size: 100,
          logicalSize: 100,
          fileCount: 1,
          unreadableCount: 0,
          unreadable: false,
          cloudOnly: false,
          cloudOnlyCount: 0,
        },
      ],
    };
    render(
      <SizesPanel
        sizes={{ ...sizes, listing }}
        filterQuery=""
        onItemContextMenu={vi.fn()}
        onRequestFullDiskAccess={vi.fn()}
        fullDiskAccessGranted
      />,
      { wrapper },
    );

    const row = (name: string) => screen.getByText(name).closest('[role="row"]') as HTMLElement;
    expect(row('Users').querySelector('.sizes-lock')).toBeNull();
    expect(row('locked').querySelector('.sizes-lock')).not.toBeNull();
    expect(row('Drive').className).toContain('is-cloud-online');
    expect(row('Users').className).not.toContain('is-cloud');
  });

  it('offers Full Disk Access when it is missing', () => {
    const onRequestFullDiskAccess = vi.fn();
    render(
      <SizesPanel
        sizes={sizes}
        filterQuery=""
        onItemContextMenu={vi.fn()}
        onRequestFullDiskAccess={onRequestFullDiskAccess}
        fullDiskAccessGranted={false}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole('button', { name: /grant Full Disk Access/i }));
    expect(onRequestFullDiskAccess).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/protected folders/)).toBeNull();
  });

  it('offers cloud folders and shows disk and cloud sizes with a sort toggle', () => {
    const drive = '/Users/me/Library/CloudStorage/GoogleDrive-a';
    const listing: SizeListing = {
      path: drive,
      rootPath: drive,
      size: 10,
      logicalSize: 1000,
      cloudOnlyCount: 0,
      fileCount: 2,
      unreadableCount: 0,
      cloud: {},
      items: [
        {
          name: 'Local',
          path: `${drive}/Local`,
          kind: 'dir',
          size: 9,
          logicalSize: 100,
          fileCount: 1,
          unreadableCount: 0,
          unreadable: false,
          cloudOnly: false,
          cloudOnlyCount: 0,
        },
        {
          name: 'Archive',
          path: `${drive}/Archive`,
          kind: 'dir',
          size: 1,
          logicalSize: 900,
          fileCount: 1,
          unreadableCount: 0,
          unreadable: false,
          cloudOnly: false,
          cloudOnlyCount: 0,
        },
      ],
    };
    const scan = vi.fn();
    render(
      <SizesPanel
        sizes={{
          ...sizes,
          scan,
          currentPath: drive,
          listing,
          cloudFolders: [{ name: 'Google Drive (a)', path: drive }],
        }}
        filterQuery=""
        onItemContextMenu={vi.fn()}
        onRequestFullDiskAccess={vi.fn()}
        fullDiskAccessGranted
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole('button', { name: '☁ Google Drive (a)' }));
    expect(scan).toHaveBeenCalledWith(drive);
    expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
      'Name',
      'On disk',
      'In cloud',
      'Share',
      'Files',
    ]);
    const names = () =>
      Array.from(
        document.querySelectorAll('.sizes-row:not(.sizes-row--header) .sizes-name__text'),
      ).map((cell) => cell.textContent);
    expect(names()).toEqual(['Local', 'Archive']);
    fireEvent.click(screen.getByRole('button', { name: 'In cloud' }));
    expect(names()).toEqual(['Archive', 'Local']);
  });

  it('offers Rescan for folders in the context menu', () => {
    const listing: SizeListing = {
      path: '/',
      rootPath: '/',
      size: 100,
      logicalSize: 100,
      cloudOnlyCount: 0,
      fileCount: 1,
      unreadableCount: 0,
      cloud: {},
      items: [
        {
          name: 'Projects',
          path: '/Projects',
          kind: 'dir',
          size: 100,
          logicalSize: 100,
          fileCount: 1,
          unreadableCount: 0,
          unreadable: false,
          cloudOnly: false,
          cloudOnlyCount: 0,
        },
      ],
    };
    const scan = vi.fn();
    const onItemContextMenu = vi.fn();
    render(
      <SizesPanel
        sizes={{ ...sizes, scan, listing }}
        filterQuery=""
        onItemContextMenu={onItemContextMenu}
        onRequestFullDiskAccess={vi.fn()}
        fullDiskAccessGranted
      />,
      { wrapper },
    );

    fireEvent.contextMenu(screen.getByText('Projects'));
    const [, paths, extra] = onItemContextMenu.mock.calls[0];
    expect(paths).toEqual(['/Projects']);
    expect(extra[0].text).toBe('Rescan (Including Subfolders)');
    extra[0].action();
    expect(scan).toHaveBeenCalledWith('/Projects', { force: true });
  });
});
