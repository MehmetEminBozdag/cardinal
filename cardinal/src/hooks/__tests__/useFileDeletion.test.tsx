import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import { useFileDeletion } from '../useFileDeletion';

const mocks = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invokeMock,
}));

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
);

describe('useFileDeletion', () => {
  beforeEach(async () => {
    mocks.invokeMock.mockReset();
    // `confirm_dialog` resolving to a non-boolean falls back to window.confirm.
    mocks.invokeMock.mockResolvedValue(undefined);
    await i18n.changeLanguage('en-US');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('deletes immediately only after a confirmation that says it cannot be undone', async () => {
    const confirmMock = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onFileOperation = vi.fn();
    const { result } = renderHook(() => useFileDeletion(onFileOperation), { wrapper });

    await act(() => result.current.deleteImmediately(['/a', '', '/b']));

    expect(confirmMock).toHaveBeenCalledWith(
      "Delete 2 selected items immediately? This can't be undone.",
    );
    expect(mocks.invokeMock).toHaveBeenCalledWith('delete_permanently', { paths: ['/a', '/b'] });
    expect(mocks.invokeMock).not.toHaveBeenCalledWith('move_to_trash', expect.anything());
    expect(onFileOperation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'delete', state: 'running', itemCount: 2 }),
    );
    expect(onFileOperation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'delete', state: 'completed', itemCount: 2 }),
    );
  });

  it('does nothing when the confirmation is cancelled', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onFileOperation = vi.fn();
    const { result } = renderHook(() => useFileDeletion(onFileOperation), { wrapper });

    await act(() => result.current.deleteImmediately(['/a']));

    expect(mocks.invokeMock).not.toHaveBeenCalledWith('delete_permanently', expect.anything());
    expect(onFileOperation).not.toHaveBeenCalled();
  });

  it('reports a failed delete', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.invokeMock.mockImplementation((command: string) =>
      command === 'delete_permanently' ? Promise.reject(new Error('denied')) : Promise.resolve(),
    );
    const onFileOperation = vi.fn();
    const { result } = renderHook(() => useFileDeletion(onFileOperation), { wrapper });

    await act(() => result.current.deleteImmediately(['/a']));

    expect(onFileOperation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'delete', state: 'failed', itemCount: 1 }),
    );
    expect(consoleError).toHaveBeenCalledWith('Failed to delete files', expect.any(Error));
  });

  it('opens only one confirmation at a time', async () => {
    let resolveConfirm: (value: boolean) => void = () => {};
    mocks.invokeMock.mockImplementation((command: string) =>
      command === 'confirm_dialog'
        ? new Promise<boolean>((resolve) => {
            resolveConfirm = resolve;
          })
        : Promise.resolve(),
    );
    const { result } = renderHook(() => useFileDeletion(), { wrapper });

    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.moveToTrash(['/a']);
      void result.current.moveToTrash(['/a']);
    });
    resolveConfirm(true);
    await act(() => first);

    const confirmCalls = mocks.invokeMock.mock.calls.filter(([cmd]) => cmd === 'confirm_dialog');
    const trashCalls = mocks.invokeMock.mock.calls.filter(([cmd]) => cmd === 'move_to_trash');
    expect(confirmCalls).toHaveLength(1);
    expect(trashCalls).toHaveLength(1);
  });

  it.each(['moveToTrash', 'deleteImmediately'] as const)(
    'warns about both local and cloud items in one %s confirmation',
    async (action) => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      const { result } = renderHook(() => useFileDeletion(), { wrapper });
      const cloud = '/Users/me/Library/CloudStorage/GoogleDrive-a/My Drive/';
      await act(() => result.current[action](['/a', '/b', cloud + 'x.pdf']));
      expect(confirm).toHaveBeenCalledTimes(1);
      const message = confirm.mock.calls[0][0];
      expect(message).toContain('2 selected items');
      expect(message).toContain('selected cloud item');
      expect(mocks.invokeMock).not.toHaveBeenCalledWith('delete_permanently', expect.anything());
      expect(mocks.invokeMock).not.toHaveBeenCalledWith('move_to_trash', expect.anything());
    },
  );

  it('warns that trashing cloud items removes them from the cloud too', async () => {
    const confirmMock = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { result } = renderHook(() => useFileDeletion(), { wrapper });

    await act(() =>
      result.current.moveToTrash(['/Users/me/Library/CloudStorage/GoogleDrive-a/My Drive/x.pdf']),
    );

    expect(confirmMock.mock.calls[0][0]).toContain('from this Mac and from the cloud');
  });
});
