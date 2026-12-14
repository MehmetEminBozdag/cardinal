import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { decodeIndices } from '../../utils/searchResponse';
import type { SlabIndex } from '../../types/slab';
import { useRemoteSort } from '../useRemoteSort';
import { FIRST_SORT_DIRECTION } from '../useRemoteSort';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

const toSlabIndices = (values: number[]): SlabIndex[] => values.map((value) => value as SlabIndex);

const createDeferred = () => {
  let resolve: (value: SlabIndex[]) => void = () => {};
  const promise = new Promise<SlabIndex[]>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

describe('useRemoteSort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();

    mockedInvoke.mockImplementation((command: string) => {
      if (command === 'get_sorted_view') {
        return Promise.resolve(toSlabIndices([2, 1, 0]));
      }
      return Promise.resolve(null);
    });
  });

  it('bumps displayedResultsVersion when sort projection changes without backend version changes', async () => {
    const results = toSlabIndices([0, 1, 2]);
    const { result } = renderHook(() => useRemoteSort(results, 1, 'en-US', () => null));

    await waitFor(() => {
      expect(result.current.displayedResultsVersion).toBeGreaterThan(0);
    });
    const beforeSortVersion = result.current.displayedResultsVersion;

    act(() => {
      result.current.handleSortToggle('filename');
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('get_sorted_view', {
        results,
        sort: { key: 'filename', direction: 'asc' },
      });
    });
    await waitFor(() => {
      expect(result.current.displayedResultsVersion).toBeGreaterThan(beforeSortVersion);
    });
  });

  it('bumps displayedResultsVersion when backend resultsVersion increments', async () => {
    const first = toSlabIndices([0, 1, 2]);
    const next = toSlabIndices([10, 11, 12]);

    const { result, rerender } = renderHook(
      ({ items, version }: { items: SlabIndex[]; version: number }) =>
        useRemoteSort(items, version, 'en-US', () => null),
      {
        initialProps: {
          items: first,
          version: 1,
        },
      },
    );

    await waitFor(() => {
      expect(result.current.displayedResultsVersion).toBeGreaterThan(0);
    });
    const beforeRefreshVersion = result.current.displayedResultsVersion;

    act(() => {
      rerender({
        items: next,
        version: 2,
      });
    });

    await waitFor(() => {
      expect(result.current.displayedResultsVersion).toBeGreaterThan(beforeRefreshVersion);
    });
    expect(result.current.displayedResults).toEqual(next);
  });

  it('does not sort remotely when the result count exceeds threshold', async () => {
    window.localStorage.setItem('cardinal.sortThreshold', '2');
    const results = toSlabIndices([0, 1, 2]);
    const { result } = renderHook(() => useRemoteSort(results, 1, 'en-US', () => null));

    act(() => {
      result.current.handleSortToggle('filename');
    });

    await waitFor(() => {
      expect(result.current.sortState).toBeNull();
    });
    expect(mockedInvoke).not.toHaveBeenCalledWith(
      'get_sorted_view',
      expect.objectContaining({ results }),
    );
    expect(result.current.displayedResults).toEqual(results);
  });

  it('allows fast metadata sorting when the result count exceeds the text sort threshold', async () => {
    window.localStorage.setItem('cardinal.sortThreshold', '2');
    const results = toSlabIndices([0, 1, 2]);
    const { result } = renderHook(() => useRemoteSort(results, 1, 'en-US', () => null));

    act(() => {
      result.current.handleSortToggle('mtime');
    });

    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'mtime', direction: 'desc' });
    });
    expect(mockedInvoke).toHaveBeenCalledWith('get_sorted_view', {
      results,
      sort: { key: 'mtime', direction: 'desc' },
    });
  });

  it('shows newest files in one action even above the text sort threshold', async () => {
    window.localStorage.setItem('cardinal.sortThreshold', '2');
    const results = toSlabIndices([0, 1, 2]);
    const { result } = renderHook(() => useRemoteSort(results, 1, 'en-US', () => null));

    act(() => {
      result.current.showNewest();
    });

    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'mtime', direction: 'desc' });
    });
    expect(mockedInvoke).toHaveBeenCalledWith('get_sorted_view', {
      results,
      sort: { key: 'mtime', direction: 'desc' },
    });
  });

  it('turns newest sorting off when the active button is clicked again', async () => {
    const results = toSlabIndices([0, 1, 2]);
    const { result } = renderHook(() => useRemoteSort(results, 1, 'en-US', () => null));

    act(() => {
      result.current.showNewest();
    });
    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'mtime', direction: 'desc' });
    });

    act(() => {
      result.current.showNewest();
    });

    expect(result.current.sortState).toBeNull();
    expect(result.current.displayedResults).toEqual(results);
  });

  it('cancels the active backend sort when the operation is cancelled', async () => {
    const results = toSlabIndices([0, 1, 2]);
    const pending = createDeferred();
    mockedInvoke.mockImplementation((command: string) => {
      if (command === 'get_sorted_view') return pending.promise;
      return Promise.resolve(null);
    });
    const { result } = renderHook(() => useRemoteSort(results, 1, 'en-US', () => null));

    act(() => result.current.showNewest());
    await waitFor(() => expect(result.current.isSorting).toBe(true));
    act(() => result.current.cancelSort());

    expect(mockedInvoke).toHaveBeenCalledWith('cancel_sort');
    expect(result.current.isSorting).toBe(false);
  });

  it('preserves current sort state when result count stays within threshold (including empty results)', async () => {
    const initial = toSlabIndices([0, 1, 2]);

    const { result, rerender } = renderHook(
      ({ items, version }: { items: SlabIndex[]; version: number }) =>
        useRemoteSort(items, version, 'en-US', () => null),
      {
        initialProps: {
          items: initial,
          version: 1,
        },
      },
    );

    act(() => {
      result.current.handleSortToggle('filename');
    });

    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'filename', direction: 'asc' });
    });

    act(() => {
      rerender({
        items: [],
        version: 2,
      });
    });

    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'filename', direction: 'asc' });
    });
    expect(result.current.displayedResults).toEqual([]);
  });

  it('allows toggling sort state for empty results without remote sorting', async () => {
    const empty: SlabIndex[] = [];
    const { result } = renderHook(() => useRemoteSort(empty, 1, 'en-US', () => null));

    expect(result.current.sortButtonsDisabled).toBe(false);

    act(() => {
      result.current.handleSortToggle('filename');
    });

    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'filename', direction: 'asc' });
    });
    expect(result.current.displayedResults).toEqual(empty);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it('clears current sort state when result count exceeds threshold', async () => {
    window.localStorage.setItem('cardinal.sortThreshold', '2');
    const initial = toSlabIndices([0, 1]);
    const overLimit = toSlabIndices([0, 1, 2]);

    const { result, rerender } = renderHook(
      ({ items, version }: { items: SlabIndex[]; version: number }) =>
        useRemoteSort(items, version, 'en-US', () => null),
      {
        initialProps: {
          items: initial,
          version: 1,
        },
      },
    );

    act(() => {
      result.current.handleSortToggle('filename');
    });

    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'filename', direction: 'asc' });
    });

    act(() => {
      rerender({
        items: overLimit,
        version: 2,
      });
    });

    await waitFor(() => {
      expect(result.current.sortState).toBeNull();
    });
  });

  it('bumps displayedResultsVersion when switching sorted projection on then off', async () => {
    const results = toSlabIndices([0, 1, 2]);
    const { result } = renderHook(() => useRemoteSort(results, 1, 'en-US', () => null));

    await waitFor(() => {
      expect(result.current.displayedResultsVersion).toBeGreaterThan(0);
    });
    const initialVersion = result.current.displayedResultsVersion;

    act(() => {
      result.current.handleSortToggle('filename');
    });
    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'filename', direction: 'asc' });
    });
    await waitFor(() => {
      expect(result.current.displayedResultsVersion).toBeGreaterThan(initialVersion);
    });
    const sortedVersion = result.current.displayedResultsVersion;

    act(() => {
      result.current.handleSortToggle('filename');
    });
    await waitFor(() => {
      expect(result.current.sortState).toEqual({ key: 'filename', direction: 'desc' });
    });

    act(() => {
      result.current.handleSortToggle('filename');
    });
    await waitFor(() => {
      expect(result.current.sortState).toBeNull();
    });
    await waitFor(() => {
      expect(result.current.displayedResultsVersion).toBeGreaterThan(sortedVersion);
    });
  });

  it('ignores stale remote sort responses and applies only the latest request', async () => {
    const results = toSlabIndices([0, 1, 2]);
    const firstRequest = createDeferred();
    const secondRequest = createDeferred();

    mockedInvoke.mockReset();
    mockedInvoke
      .mockImplementationOnce((command: string) => {
        if (command === 'get_sorted_view') return firstRequest.promise;
        return Promise.resolve(null);
      })
      .mockImplementationOnce((command: string) => {
        if (command === 'get_sorted_view') return secondRequest.promise;
        return Promise.resolve(null);
      });

    const { result } = renderHook(() => useRemoteSort(results, 1, 'en-US', () => null));

    act(() => {
      result.current.handleSortToggle('filename');
    });
    act(() => {
      result.current.handleSortToggle('filename');
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(2);
    });

    act(() => {
      firstRequest.resolve(toSlabIndices([2, 1, 0]));
    });
    await Promise.resolve();

    act(() => {
      secondRequest.resolve(toSlabIndices([1, 2, 0]));
    });

    await waitFor(() => {
      expect(result.current.displayedResults).toEqual(toSlabIndices([1, 2, 0]));
    });
  });

  it('sorts names and paths A to Z and sizes and dates largest/newest first on the first click', () => {
    expect(FIRST_SORT_DIRECTION).toEqual({
      filename: 'asc',
      fullPath: 'asc',
      size: 'desc',
      mtime: 'desc',
      ctime: 'desc',
    });
  });

  it('sorts a large snapshot without uploading IDs, respecting measured size preferences', async () => {
    const results = toSlabIndices([9, 2, 5]);
    mockedInvoke.mockResolvedValue(new Uint32Array([5, 2, 9]).buffer);
    const { result, rerender } = renderHook(
      ({ revision }: { revision: string | undefined }) =>
        useRemoteSort(results, 1, 'tr', () => null, 75, revision),
      { initialProps: { revision: 'scan1' as string | undefined } },
    );
    act(() => result.current.handleSortToggle('size'));
    await waitFor(() =>
      expect(result.current.displayedResults).toEqual(new Uint32Array([5, 2, 9])),
    );
    expect(mockedInvoke).toHaveBeenCalledWith('get_sorted_view', {
      snapshotId: 75,
      sort: { key: 'size', direction: 'desc', folderSizes: true },
    });
    mockedInvoke.mockResolvedValue(new Uint32Array([2, 5, 9]).buffer);
    rerender({ revision: undefined });
    await waitFor(() =>
      expect(result.current.displayedResults).toEqual(new Uint32Array([2, 5, 9])),
    );
    expect(mockedInvoke).toHaveBeenLastCalledWith('get_sorted_view', {
      snapshotId: 75,
      sort: { key: 'size', direction: 'desc' },
    });
  });

  it('falls back to the original IDs if the snapshot expired', async () => {
    const results = decodeIndices(new Uint32Array([3, 2, 9]).buffer);
    mockedInvoke.mockRejectedValueOnce('snapshot_expired').mockResolvedValueOnce([9, 2, 3]);
    const { result } = renderHook(() => useRemoteSort(results, 1, 'tr', () => null, 42));
    act(() => result.current.handleSortToggle('ctime'));
    await waitFor(() => expect(result.current.displayedResults).toEqual([9, 2, 3]));
    expect(mockedInvoke).toHaveBeenLastCalledWith('get_sorted_view', {
      results: [3, 2, 9],
      sort: { key: 'ctime', direction: 'desc' },
    });
  });

  it('never displays a previous query after a failed sort', async () => {
    const first = toSlabIndices([1, 2, 3]);
    const second = toSlabIndices([4, 5, 6]);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { result, rerender } = renderHook(
        (items) => useRemoteSort(items, 1, 'tr', () => null),
        { initialProps: first },
      );
      act(() => result.current.handleSortToggle('mtime'));
      await waitFor(() => expect(result.current.displayedResults).toEqual([2, 1, 0]));
      mockedInvoke.mockRejectedValueOnce('disconnected');
      rerender(second);
      expect(result.current.displayedResults).toBe(second);
      await waitFor(() => expect(result.current.sortState).toBeNull());
      expect(result.current.isSorting).toBe(false);
    } finally {
      log.mockRestore();
    }
  });
});
