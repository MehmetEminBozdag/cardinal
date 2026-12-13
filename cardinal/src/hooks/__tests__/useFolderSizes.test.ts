import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFolderSizes } from '../useFolderSizes';

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/path', () => ({ homeDir: () => Promise.resolve('/Users/test/') }));

const listingOf = (path?: string) => ({ path, rootPath: '/', size: 1, items: [], cloud: {} });

describe('size view native activity', () => {
  beforeEach(() => {
    mocks.invoke.mockReset().mockImplementation((command: string) => {
      if (command === 'get_size_status')
        return Promise.resolve({ phase: 'ready', rootPath: '/Users/test', version: 1 });
      return Promise.resolve(null);
    });
  });

  it('deactivates native scans immediately on tab switch and unmount', async () => {
    const hook = renderHook(({ active }) => useFolderSizes(active), {
      initialProps: { active: true },
    });
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('set_size_view_active', { active: true }),
    );
    hook.rerender({ active: false });
    expect(mocks.invoke).toHaveBeenCalledWith('set_size_view_active', { active: false });
    mocks.invoke.mockClear();
    hook.unmount();
    expect(mocks.invoke).toHaveBeenCalledWith('set_size_view_active', { active: false });
  });

  it('does not start a home scan before native tab activation completes', async () => {
    let activate!: () => void;
    mocks.invoke.mockImplementation((command: string, args?: { active?: boolean }) => {
      if (command === 'set_size_view_active' && args?.active)
        return new Promise<void>((resolve) => {
          activate = resolve;
        });
      if (command === 'get_size_status') return Promise.resolve({ phase: 'idle', version: 0 });
      return Promise.resolve(null);
    });
    const hook = renderHook(() => useFolderSizes(true));
    await waitFor(() => expect(activate).toBeDefined());
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'start_size_scan')).toBe(false);
    activate();
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('start_size_scan', {
        path: '/Users/test',
        force: false,
      }),
    );
    hook.unmount();
  });

  it('lets the backend decide reuse and opens the folder either way', async () => {
    mocks.invoke.mockImplementation((command: string, args?: { path?: string }) => {
      if (command === 'get_size_status')
        return Promise.resolve({ phase: 'ready', rootPath: '/', version: 3 });
      if (command === 'start_size_scan') return Promise.resolve('reused');
      if (command === 'get_size_listing') return Promise.resolve(listingOf(args?.path));
      return Promise.resolve(null);
    });
    const { result } = renderHook(() => useFolderSizes(true));
    await waitFor(() => expect(result.current.status?.rootPath).toBe('/'));

    await act(() => result.current.scan('/Users/test'));
    expect(mocks.invoke).toHaveBeenCalledWith('start_size_scan', {
      path: '/Users/test',
      force: false,
    });
    expect(result.current.currentPath).toBe('/Users/test');
  });

  it('keeps the view when a subfolder is rescanned from its menu', async () => {
    mocks.invoke.mockImplementation((command: string, args?: { path?: string }) => {
      if (command === 'get_size_status')
        return Promise.resolve({ phase: 'ready', rootPath: '/Users/test', version: 3 });
      if (command === 'start_size_scan') return Promise.resolve('started');
      if (command === 'get_size_listing') return Promise.resolve(listingOf(args?.path));
      return Promise.resolve(null);
    });
    const { result } = renderHook(() => useFolderSizes(true));
    await waitFor(() => expect(result.current.currentPath).toBe('/Users/test'));

    await act(() => result.current.scan('/Users/test/Projects', { force: true }));
    expect(mocks.invoke).toHaveBeenCalledWith('start_size_scan', {
      path: '/Users/test/Projects',
      force: true,
    });
    expect(result.current.currentPath).toBe('/Users/test');

    // A root button (no force) opens the folder, also while its scan runs.
    await act(() => result.current.scan('/Users/test/Library/CloudStorage/GoogleDrive-x'));
    expect(result.current.currentPath).toBe('/Users/test/Library/CloudStorage/GoogleDrive-x');
  });
});
