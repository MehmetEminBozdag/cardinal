import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { subscribeIconUpdate } from '../../runtime/tauriEventRuntime';
import type { SlabIndex } from '../../types/slab';
import { useDataLoader } from '../useDataLoader';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('../../runtime/tauriEventRuntime', () => ({
  subscribeIconUpdate: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedSubscribeIconUpdate = vi.mocked(subscribeIconUpdate);
type HookProps = { results: SlabIndex[]; version: number };

const buildNodeInfo = (slabIndex: SlabIndex) => ({
  path: `/tmp/file-${slabIndex}`,
  icon: null,
  metadata: null,
  size: null,
  mtime: null,
  ctime: null,
});
type BuiltNodeInfo = ReturnType<typeof buildNodeInfo>;

const renderDataLoader = (initialProps: HookProps) =>
  renderHook(({ results, version }: HookProps) => useDataLoader(results, version), {
    initialProps,
  });

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe('useDataLoader', () => {
  const iconUpdateUnlisten = vi.fn();

  beforeEach(() => {
    mockedSubscribeIconUpdate.mockImplementation(() => iconUpdateUnlisten);
    mockedInvoke.mockImplementation((command: string, payload?: unknown) => {
      if (command !== 'get_nodes_info') {
        return Promise.resolve(null);
      }

      const slabIndices = (payload as { results: SlabIndex[] }).results;
      return Promise.resolve(slabIndices.map((slabIndex) => buildNodeInfo(slabIndex)));
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('does not clear cache when only results reference changes', async () => {
    const slab11 = 11 as SlabIndex;
    const slab22 = 22 as SlabIndex;
    const first = [slab11, slab22];
    const { result, rerender } = renderDataLoader({ results: first, version: 1 });

    await act(async () => {
      await result.current.ensureRangeLoaded(0, 1);
    });

    await waitFor(() => {
      expect(result.current.cache.get(slab11)?.path).toBe('/tmp/file-11');
      expect(result.current.cache.get(slab22)?.path).toBe('/tmp/file-22');
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);

    rerender({ results: [...first], version: 1 });

    await act(async () => {
      await result.current.ensureRangeLoaded(0, 1);
    });

    expect(result.current.cache.get(slab11)?.path).toBe('/tmp/file-11');
    expect(result.current.cache.get(slab22)?.path).toBe('/tmp/file-22');
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
  });

  it('resets cache when results version changes', async () => {
    const first = [33 as SlabIndex, 44 as SlabIndex];
    const { result, rerender } = renderDataLoader({ results: first, version: 1 });

    await act(async () => {
      await result.current.ensureRangeLoaded(0, 1);
    });

    await waitFor(() => expect(result.current.cache.size).toBe(2));
    expect(mockedInvoke).toHaveBeenCalledTimes(1);

    rerender({ results: first, version: 2 });

    await waitFor(() => expect(result.current.cache.size).toBe(0));

    await act(async () => {
      await result.current.ensureRangeLoaded(0, 1);
    });

    await waitFor(() => expect(result.current.cache.size).toBe(2));
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
  });

  it('ignores stale node info responses after the results version changes', async () => {
    const slab11 = 11 as SlabIndex;
    const slab22 = 22 as SlabIndex;
    const deferred = createDeferred<BuiltNodeInfo[]>();
    let getNodesInfoCalls = 0;

    mockedInvoke.mockImplementation((command: string, payload?: unknown) => {
      if (command !== 'get_nodes_info') {
        return Promise.resolve(null);
      }

      getNodesInfoCalls += 1;
      const slabIndices = (payload as { results: SlabIndex[] }).results;
      if (getNodesInfoCalls === 1) {
        return deferred.promise;
      }
      return Promise.resolve(slabIndices.map((slabIndex) => buildNodeInfo(slabIndex)));
    });

    const { result, rerender } = renderDataLoader({ results: [slab11], version: 1 });

    act(() => {
      void result.current.ensureRangeLoaded(0, 0);
    });

    rerender({ results: [slab22], version: 2 });

    await act(async () => {
      await result.current.ensureRangeLoaded(0, 0);
    });

    await waitFor(() => {
      expect(result.current.cache.get(slab22)?.path).toBe('/tmp/file-22');
    });

    await act(async () => {
      deferred.resolve([buildNodeInfo(slab11)]);
      await deferred.promise;
    });

    expect(result.current.cache.get(slab11)).toBeUndefined();
    expect(result.current.cache.get(slab22)?.path).toBe('/tmp/file-22');
  });

  it('cleans up icon update subscription on unmount', async () => {
    const { unmount } = renderDataLoader({ results: [11 as SlabIndex], version: 1 });
    unmount();

    expect(iconUpdateUnlisten).toHaveBeenCalled();
  });

  it('bounds rows and releases evicted icons even if late icon updates arrive', async () => {
    const results = Array.from({ length: 600 }, (_, i) => i as SlabIndex);
    const { result } = renderDataLoader({ results, version: 1 });
    const sendIcons = mockedSubscribeIconUpdate.mock.calls[0][0];
    await act(async () => result.current.ensureRangeLoaded(0, 99));
    act(() => sendIcons([{ slabIndex: results[0], icon: 'first' }]));
    expect(result.current.cache.get(results[0])?.icon).toBe('first');
    for (let start = 100; start < results.length; start += 100) {
      await act(async () => result.current.ensureRangeLoaded(start, start + 99));
    }
    expect(result.current.cache.size).toBeLessThanOrEqual(512);
    expect(result.current.cache.has(results[0])).toBe(false);
    act(() => sendIcons([{ slabIndex: results[0], icon: 'late' }]));
    await act(async () => result.current.ensureRangeLoaded(0, 0));
    expect(result.current.cache.get(results[0])?.path).toBe('/tmp/file-0');
    expect(result.current.cache.get(results[0])?.icon).toBeUndefined();
  });

  it('pins the latest cached viewport when older ranges finish out of order', async () => {
    const results = Array.from({ length: 600 }, (_, i) => i as SlabIndex);
    const { result } = renderDataLoader({ results, version: 1 });
    await act(async () => result.current.ensureRangeLoaded(0, 99));
    const old = createDeferred<BuiltNodeInfo[]>();
    mockedInvoke.mockReturnValueOnce(old.promise);
    const pending = result.current.ensureRangeLoaded(100, 599);
    await act(async () => result.current.ensureRangeLoaded(0, 99));
    await act(async () => {
      old.resolve(results.slice(100).map(buildNodeInfo));
      await pending;
    });
    expect(result.current.cache.size).toBeLessThanOrEqual(512);
    expect(results.slice(0, 100).every((id) => result.current.cache.has(id))).toBe(true);
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
  });

  it('keeps every visible row and early icon in an oversized viewport, then shrinks', async () => {
    const results = Array.from({ length: 600 }, (_, i) => i as SlabIndex);
    const { result } = renderDataLoader({ results, version: 1 });
    const sendIcons = mockedSubscribeIconUpdate.mock.calls[0][0];
    const pending = createDeferred<BuiltNodeInfo[]>();
    mockedInvoke.mockReturnValueOnce(pending.promise);
    const request = result.current.ensureRangeLoaded(0, 599);
    act(() => sendIcons([{ slabIndex: results[0], icon: 'early' }]));
    await act(async () => {
      pending.resolve(results.map(buildNodeInfo));
      await request;
    });
    expect(result.current.cache.size).toBe(600);
    await act(async () => result.current.ensureRangeLoaded(0, 10));
    expect(result.current.cache.size).toBeLessThanOrEqual(512);
    expect(result.current.cache.get(results[0])?.icon).toBe('early');
  });

  it('re-fetches loaded rows after a refresh key change while keeping the old data shown', async () => {
    const slab = 7 as SlabIndex;
    let folderSize = 100;
    mockedInvoke.mockImplementation((command: string, payload?: unknown) => {
      if (command !== 'get_nodes_info') return Promise.resolve(null);
      const slabIndices = (payload as { results: SlabIndex[] }).results;
      return Promise.resolve(
        slabIndices.map((index) => ({
          ...buildNodeInfo(index),
          folderSize: { size: folderSize, stale: false, incomplete: false },
        })),
      );
    });
    const { result, rerender } = renderHook(
      ({ refreshKey }: { refreshKey: string }) => useDataLoader([slab], 1, refreshKey),
      { initialProps: { refreshKey: 'a' } },
    );
    await act(async () => {
      await result.current.ensureRangeLoaded(0, 0);
    });
    await waitFor(() => expect(result.current.cache.get(slab)?.folderSize?.size).toBe(100));

    // Same key: cached rows are not requested again.
    const callsBefore = mockedInvoke.mock.calls.length;
    await act(async () => {
      await result.current.ensureRangeLoaded(0, 0);
    });
    expect(mockedInvoke.mock.calls.length).toBe(callsBefore);

    folderSize = 200;
    rerender({ refreshKey: 'b' });
    expect(result.current.cache.get(slab)?.folderSize?.size).toBe(100);
    await act(async () => {
      await result.current.ensureRangeLoaded(0, 0);
    });
    await waitFor(() => expect(result.current.cache.get(slab)?.folderSize?.size).toBe(200));
  });

  it('releases failed requests so visible rows can be fetched again', async () => {
    const id = 10 as SlabIndex;
    const { result } = renderDataLoader({ results: [id], version: 1 });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockedInvoke.mockRejectedValueOnce(new Error('offline'));
    try {
      await act(async () => result.current.ensureRangeLoaded(0, 0));
      await act(async () => result.current.ensureRangeLoaded(0, 0));
      expect(result.current.cache.get(id)?.path).toBe('/tmp/file-10');
      expect(mockedInvoke).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  it('keeps an in-flight marker when a stale request for the same ID finishes', async () => {
    const id = 11 as SlabIndex;
    const old = createDeferred<BuiltNodeInfo[]>();
    const fresh = createDeferred<BuiltNodeInfo[]>();
    mockedInvoke.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const { result, rerender } = renderDataLoader({ results: [id], version: 1 });
    const first = result.current.ensureRangeLoaded(0, 0);
    rerender({ results: [id], version: 2 });
    const second = result.current.ensureRangeLoaded(0, 0);
    old.resolve([buildNodeInfo(id)]);
    await first;
    await act(async () => result.current.ensureRangeLoaded(0, 0));
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
    await act(async () => {
      fresh.resolve([{ ...buildNodeInfo(id), path: '/new' }]);
      await second;
    });
    expect(result.current.cache.get(id)?.path).toBe('/new');
  });
});
