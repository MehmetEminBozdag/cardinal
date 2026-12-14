import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import { useContextMenu } from '../useContextMenu';

const mocks = vi.hoisted(() => ({
  menuNewMock: vi.fn(),
  invokeMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/menu', () => ({
  Menu: {
    new: mocks.menuNewMock,
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invokeMock,
}));

vi.mock('../../utils/openResultPath', () => ({
  openResultPath: vi.fn(),
}));

mocks.menuNewMock.mockResolvedValue({ rid: 42 });

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
);

const createEvent = () =>
  ({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  }) as Pick<
    React.MouseEvent<HTMLElement>,
    'preventDefault' | 'stopPropagation'
  > as React.MouseEvent<HTMLElement>;

describe('useContextMenu', () => {
  beforeEach(async () => {
    mocks.menuNewMock.mockClear();
    mocks.invokeMock.mockReset().mockResolvedValue(undefined);
    await i18n.changeLanguage('en-US');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps a single menu across views during Open With lookup and native tracking', async () => {
    const fileView = renderHook(() => useContextMenu(), { wrapper });
    const otherView = renderHook(() => useContextMenu(vi.fn()), { wrapper });
    let finishLookup!: () => void;
    let dismiss!: () => void;
    mocks.invokeMock
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finishLookup = resolve)))
      .mockImplementationOnce(() => new Promise<void>((resolve) => (dismiss = resolve)));
    fileView.result.current.showContextMenu(createEvent(), ['/first']);
    otherView.result.current.showContextMenu(createEvent(), ['/second']);
    expect(mocks.invokeMock).toHaveBeenCalledTimes(1);
    expect(mocks.invokeMock).toHaveBeenCalledWith('list_open_with_apps', { path: '/first' });
    finishLookup();
    await waitFor(() =>
      expect(mocks.invokeMock).toHaveBeenCalledWith('popup_context_menu', { rid: 42 }),
    );
    otherView.result.current.showHeaderContextMenu(createEvent());
    otherView.result.current.showContextMenu(createEvent(), ['/third']);
    expect(mocks.invokeMock).toHaveBeenCalledTimes(2);
    dismiss();
    await Promise.resolve();
    otherView.result.current.showHeaderContextMenu(createEvent());
    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalledTimes(2));
    expect(mocks.menuNewMock.mock.calls.map(([options]) => options.id)).toEqual([
      'context_menu.popup',
      'context_menu.popup',
    ]);
    expect(mocks.menuNewMock.mock.calls[1][0].items[0].id).toBe('context_menu.reset_column_widths');
  });

  it('allows another popup after the native command fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useContextMenu(vi.fn()), { wrapper });
    mocks.invokeMock.mockRejectedValueOnce('popup failed');
    result.current.showHeaderContextMenu(createEvent());
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith('Failed to show context menu', 'popup failed'),
    );
    result.current.showHeaderContextMenu(createEvent());
    await waitFor(() => expect(mocks.invokeMock).toHaveBeenCalledTimes(2));
  });

  it('uses plural Copy Paths label and shortcut when multiple paths are selected', async () => {
    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['/a', '/b']);

    await waitFor(() => {
      expect(mocks.menuNewMock).toHaveBeenCalled();
    });

    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
      accelerator?: string;
    }>;
    const copyPaths = items.find((item) => item.id === 'context_menu.copy_paths');
    expect(copyPaths?.text).toBe('Copy Paths');
    expect(copyPaths?.accelerator).toBe('Cmd+Shift+C');
  });

  it('uses singular Copy Path label when a single path is targeted', async () => {
    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['/a']);

    await waitFor(() => {
      expect(mocks.menuNewMock).toHaveBeenCalled();
    });

    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
      accelerator?: string;
    }>;
    const copyPaths = items.find((item) => item.id === 'context_menu.copy_paths');
    expect(copyPaths?.text).toBe('Copy Path');
  });

  it('uses provided target paths and ignores empty entries', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['', '/clicked']);

    await waitFor(() => {
      expect(mocks.menuNewMock).toHaveBeenCalled();
    });

    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
      action?: () => void;
    }>;
    const copyPaths = items.find((item) => item.id === 'context_menu.copy_paths');
    expect(copyPaths?.text).toBe('Copy Path');
    copyPaths?.action?.();

    expect(writeText).toHaveBeenCalledWith('/clicked');
  });

  it('copies all selected paths to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['/a', '/b']);

    await waitFor(() => {
      expect(mocks.menuNewMock).toHaveBeenCalled();
    });

    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      action?: () => void;
    }>;
    const copyPaths = items.find((item) => item.id === 'context_menu.copy_paths');
    copyPaths?.action?.();

    expect(writeText).toHaveBeenCalledWith('/a\n/b');
  });

  it('asks for confirmation before moving selected files to Trash', async () => {
    const confirmMock = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onFileOperation = vi.fn();
    const { result } = renderHook(() => useContextMenu(null, undefined, onFileOperation), {
      wrapper,
    });

    result.current.showContextMenu(createEvent(), ['/a', '/b']);

    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalled());
    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      text?: string;
      action?: () => void;
    }>;
    const trashItem = items.find((item) => item.id === 'context_menu.move_to_trash');

    expect(trashItem?.text).toBe('Move 2 Items to Trash…');
    // Delete Immediately is keyboard-only (Cmd+Option+Backspace), as in Finder.
    expect(items.some((item) => /delete/i.test(item.id) || /delete/i.test(item.text ?? ''))).toBe(
      false,
    );
    trashItem?.action?.();
    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith('Move 2 selected items to Trash?'),
    );
    await waitFor(() =>
      expect(mocks.invokeMock).toHaveBeenCalledWith('move_to_trash', { paths: ['/a', '/b'] }),
    );
    expect(onFileOperation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'trash', state: 'running', itemCount: 2 }),
    );
    await waitFor(() =>
      expect(onFileOperation).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'trash', state: 'completed', itemCount: 2 }),
      ),
    );
  });

  it('defers Trash confirmation until the native context-menu action has returned', async () => {
    vi.useFakeTimers();
    const confirmMock = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['/a', '/b']);
    await vi.waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalled());
    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id: string;
      action?: () => void;
    }>;

    items.find((item) => item.id === 'context_menu.move_to_trash')?.action?.();

    expect(confirmMock).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(confirmMock).toHaveBeenCalledWith('Move 2 selected items to Trash?');
    expect(mocks.invokeMock).not.toHaveBeenCalledWith('move_to_trash', expect.anything());
  });

  it('offers Open With apps, default first, and opens the selection with the chosen app', async () => {
    mocks.invokeMock.mockImplementation((command: string) =>
      command === 'list_open_with_apps'
        ? Promise.resolve([
            { name: 'Preview', path: '/Applications/Preview.app', isDefault: true },
            { name: 'Acrobat', path: '/Applications/Acrobat.app', isDefault: false },
          ])
        : Promise.resolve(undefined),
    );
    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), ['/a.pdf', '/b.pdf']);

    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalled());
    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id?: string;
      text?: string;
      items?: Array<{ text: string; action: () => void }>;
    }>;
    const openWith = items.find((item) => item.id === 'context_menu.open_with');
    expect(openWith?.text).toBe('Open With');
    expect(openWith?.items?.map((app) => app.text)).toEqual(['Preview (default)', 'Acrobat']);
    openWith?.items?.[1].action();
    expect(mocks.invokeMock).toHaveBeenCalledWith('open_with', {
      paths: ['/a.pdf', '/b.pdf'],
      appPath: '/Applications/Acrobat.app',
    });
    mocks.invokeMock.mockReset();
    mocks.invokeMock.mockResolvedValue(undefined);
  });

  it('offers Remove Download and Delete Everywhere for cloud items only', async () => {
    const drive = '/Users/me/Library/CloudStorage/GoogleDrive-a/My Drive';
    mocks.invokeMock.mockImplementation((command: string) =>
      command === 'evict_local_copies'
        ? Promise.resolve({ evicted: 1, failed: [] })
        : Promise.resolve(undefined),
    );
    const { result } = renderHook(() => useContextMenu(null), { wrapper });

    result.current.showContextMenu(createEvent(), [`${drive}/movie.mp4`]);
    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalledTimes(1));
    const cloudItems = mocks.menuNewMock.mock.calls[0][0].items as Array<{
      id?: string;
      text?: string;
      action?: () => void;
    }>;
    const remove = cloudItems.find((item) => item.id === 'context_menu.remove_download');
    expect(remove?.text).toBe('Remove Download (Keep in Cloud)');
    expect(cloudItems.find((item) => item.id === 'context_menu.move_to_trash')?.text).toBe(
      'Delete Everywhere (to Cloud Trash)…',
    );
    remove?.action?.();
    expect(mocks.invokeMock).toHaveBeenCalledWith('evict_local_copies', {
      paths: [`${drive}/movie.mp4`],
    });

    result.current.showContextMenu(createEvent(), ['/Users/me/Downloads/movie.mp4']);
    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalledTimes(2));
    const localItems = mocks.menuNewMock.mock.calls[1][0].items as Array<{
      id?: string;
      text?: string;
    }>;
    expect(localItems.some((item) => item.id === 'context_menu.remove_download')).toBe(false);
    expect(localItems.find((item) => item.id === 'context_menu.move_to_trash')?.text).toBe(
      'Move to Trash…',
    );
    mocks.invokeMock.mockReset();
    mocks.invokeMock.mockResolvedValue(undefined);
  });

  it('shows extra items first, separated from the file items', async () => {
    const { result } = renderHook(() => useContextMenu(null), { wrapper });
    const rescan = { id: 'context_menu.rescan_folder', text: 'Rescan', action: vi.fn() };

    result.current.showContextMenu(createEvent(), ['/a'], [rescan]);

    await waitFor(() => expect(mocks.menuNewMock).toHaveBeenCalled());
    const items = mocks.menuNewMock.mock.calls[0][0].items as Array<{ id?: string; item?: string }>;
    expect(items[0].id).toBe('context_menu.rescan_folder');
    expect(items[1].item).toBe('Separator');
    expect(items[2].id).toBe('context_menu.open_item');
  });
});
