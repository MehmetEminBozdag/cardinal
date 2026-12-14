import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { SlabIndex } from '../../types/slab';
import { DIRECTORY_SCOPE_OPEN_STORAGE_KEY, useFileSearch } from '../useFileSearch';
import { SearchStatusCode } from '../../types/ipc';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const rebuiltListeners = vi.hoisted(() => new Set<() => void>());
const fsEventListeners = vi.hoisted(() => new Set<(payload: unknown) => void>());

vi.mock('../../runtime/tauriEventRuntime', () => ({
  subscribeIndexRebuilt: (listener: () => void) => {
    rebuiltListeners.add(listener);
    return () => rebuiltListeners.delete(listener);
  },
  subscribeFSEventsBatch: (listener: (payload: unknown) => void) => {
    fsEventListeners.add(listener);
    return () => fsEventListeners.delete(listener);
  },
}));

const emitFSEvents = () => {
  fsEventListeners.forEach((listener) =>
    listener([{ path: '/Users/me/Downloads/new.txt', flagBits: 0, eventId: 1, timestamp: 1 }]),
  );
};

const mockedInvoke = vi.mocked(invoke);

const searchResponse = (results: SlabIndex[] = []) => ({
  results,
  highlights: [],
  statusCode: SearchStatusCode.OK,
});

const mockSearchSuccess = (results: SlabIndex[] = []) => {
  mockedInvoke.mockImplementation((command: string) => {
    if (command === 'get_app_status') {
      return Promise.resolve('Ready');
    }
    if (command === 'search') {
      return Promise.resolve(searchResponse(results));
    }
    return Promise.resolve(null);
  });
};

const mockSearchCancelled = () => {
  mockedInvoke.mockImplementation((command: string) => {
    if (command === 'get_app_status') {
      return Promise.resolve('Ready');
    }
    if (command === 'search') {
      return Promise.resolve({
        results: [],
        highlights: [],
        statusCode: SearchStatusCode.CANCELLED,
      });
    }
    return Promise.resolve(null);
  });
};

const renderReadySearchHook = async () => {
  const rendered = renderHook(() => useFileSearch());
  await waitFor(() => expect(rendered.result.current.state.initialFetchCompleted).toBe(true));
  return rendered;
};

describe('useFileSearch', () => {
  beforeEach(() => {
    window.localStorage.setItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY, 'false');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('reuses backend results array without copying', async () => {
    const backendResults = [1, 2, 3] as SlabIndex[];
    mockSearchSuccess(backendResults);
    const { result } = await renderReadySearchHook();

    expect(result.current.state.results).toBe(backendResults);
    expect(result.current.state.resultCount).toBe(backendResults.length);
  });

  it('ignores results when backend returns CANCELLED status', async () => {
    const initialResults = [1, 2, 3] as SlabIndex[];
    mockSearchSuccess(initialResults);
    const { result } = await renderReadySearchHook();
    expect(result.current.state.results).toBe(initialResults);

    mockSearchCancelled();

    act(() => {
      result.current.queueSearch('new query', { immediate: true });
    });

    // Cancelled results should not overwrite state, and loading should settle.
    await waitFor(() => {
      expect(result.current.state.results).toBe(initialResults);
      expect(result.current.state.currentQuery).toBe(''); // Query doesn't update on cancelled search
      expect(result.current.state.showLoadingUI).toBe(false);
      expect(result.current.state.initialFetchCompleted).toBe(true);
    });
  });

  it('does not send directory scope while the scope input is inactive', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();
    mockedInvoke.mockClear();

    act(() => {
      result.current.queueDirectorySearch('Projects', { immediate: true });
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('search', {
        query: null,
        directoryQuery: null,
        options: {
          caseInsensitive: true,
        },
      });
    });
  });

  it('re-runs search when directory scope is toggled and controls the directory payload', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();

    act(() => {
      result.current.queueDirectorySearch('Projects', { immediate: true });
    });
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: null,
        options: {
          caseInsensitive: true,
        },
      });
    });

    mockedInvoke.mockClear();
    act(() => {
      result.current.queueDirectoryScopeOpen(true);
    });
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: 'Projects',
        options: {
          caseInsensitive: true,
        },
      });
      expect(result.current.state.currentDirectoryQuery).toBe('Projects');
      expect(window.localStorage.getItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY)).toBe('true');
    });

    mockedInvoke.mockClear();
    act(() => {
      result.current.queueDirectoryScopeOpen(false);
    });
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: null,
        options: {
          caseInsensitive: true,
        },
      });
      expect(result.current.state.currentDirectoryQuery).toBe('');
      expect(window.localStorage.getItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY)).toBe('false');
    });
  });

  it('hydrates persisted directory scope open state', async () => {
    window.localStorage.setItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY, 'true');
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();

    expect(result.current.searchParams.directoryScopeOpen).toBe(true);

    act(() => {
      result.current.queueDirectorySearch('Projects', { immediate: true });
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: 'Projects',
        options: {
          caseInsensitive: true,
        },
      });
    });
  });

  it('passes whitespace directory scope through when the scope is active', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();

    act(() => {
      result.current.queueDirectorySearch('   ', { immediate: true });
    });
    act(() => {
      result.current.queueDirectoryScopeOpen(true);
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: '   ',
        options: {
          caseInsensitive: true,
        },
      });
      expect(result.current.state.currentDirectoryQuery).toBe('   ');
    });
  });

  it('passes whitespace query through to search', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();
    mockedInvoke.mockClear();

    act(() => {
      result.current.queueSearch('   ', { immediate: true });
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: '   ',
        directoryQuery: null,
        options: {
          caseInsensitive: true,
        },
      });
      expect(result.current.state.currentQuery).toBe('   ');
    });
  });

  it('keeps visual filter commands out of the visible search text', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();
    mockedInvoke.mockClear();

    act(() => {
      result.current.queueSearch('holiday', { immediate: true });
    });
    await waitFor(() => expect(result.current.state.currentQuery).toBe('holiday'));

    mockedInvoke.mockClear();
    act(() => {
      result.current.queueFilterSearch('type:picture dm:pastweek', { immediate: true });
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: 'holiday type:picture dm:pastweek',
        directoryQuery: null,
        options: { caseInsensitive: true },
      });
      expect(result.current.searchParams.query).toBe('holiday');
      expect(result.current.state.currentQuery).toBe('holiday');
    });
  });

  describe('live refresh on filesystem changes', () => {
    beforeEach(() => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const countSearchCalls = () =>
      mockedInvoke.mock.calls.filter(([command]) => command === 'search').length;

    it('re-runs the active query and keeps the view position when results change', async () => {
      mockSearchSuccess([1 as SlabIndex]);
      const { result } = await renderReadySearchHook();

      act(() => {
        result.current.queueSearch('report', { immediate: true });
      });
      await waitFor(() => expect(result.current.state.currentQuery).toBe('report'));
      const { resultsVersion, viewResetVersion } = result.current.state;
      const callsBefore = countSearchCalls();

      mockSearchSuccess([1 as SlabIndex, 2 as SlabIndex]);
      act(() => {
        emitFSEvents();
      });

      await waitFor(() => expect(result.current.state.results).toEqual([1, 2]));
      expect(countSearchCalls()).toBe(callsBefore + 1);
      expect(result.current.state.resultsVersion).toBe(resultsVersion + 1);
      expect(result.current.state.viewResetVersion).toBe(viewResetVersion);
      expect(result.current.state.showLoadingUI).toBe(false);
    });

    it('avoids overlapping expensive live searches and keeps manual searches immediate', async () => {
      mockSearchSuccess();
      const { result } = await renderReadySearchHook();
      act(() => result.current.queueSearch('report', { immediate: true }));
      await waitFor(() => expect(result.current.state.currentQuery).toBe('report'));
      const before = countSearchCalls();
      vi.useFakeTimers();
      try {
        mockedInvoke.mockImplementationOnce(
          () => new Promise((resolve) => setTimeout(() => resolve(searchResponse()), 1500)),
        );
        act(emitFSEvents);
        await act(() => vi.advanceTimersByTimeAsync(300));
        act(emitFSEvents);
        await act(() => vi.advanceTimersByTimeAsync(4000));
        expect(countSearchCalls()).toBe(before + 1);
        await act(() => vi.advanceTimersByTimeAsync(4100));
        expect(countSearchCalls()).toBe(before + 2);
        await act(async () => result.current.queueSearch('other', { immediate: true }));
        expect(countSearchCalls()).toBe(before + 3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('defers a pending refresh on blur and refreshes only once when focus returns', async () => {
      mockSearchSuccess([1 as SlabIndex]);
      const { result } = await renderReadySearchHook();
      act(() => result.current.queueSearch('report', { immediate: true }));
      await waitFor(() => expect(result.current.state.currentQuery).toBe('report'));
      const before = countSearchCalls();
      vi.useFakeTimers();
      try {
        act(() => {
          emitFSEvents();
          vi.mocked(document.hasFocus).mockReturnValue(false);
          window.dispatchEvent(new Event('blur'));
          emitFSEvents();
          emitFSEvents();
        });
        await act(() => vi.advanceTimersByTimeAsync(10_000));
        expect(countSearchCalls()).toBe(before);
        act(() => {
          vi.mocked(document.hasFocus).mockReturnValue(true);
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await act(() => vi.advanceTimersByTimeAsync(2_000));
        expect(countSearchCalls()).toBe(before + 1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reloads even an unfiltered list once after a hidden index replacement', async () => {
      mockSearchSuccess([1 as SlabIndex]);
      const { result } = await renderReadySearchHook();
      const before = countSearchCalls();
      const version = result.current.state.resultsVersion;
      vi.mocked(document.hasFocus).mockReturnValue(false);
      act(() => {
        rebuiltListeners.forEach((listener) => listener());
        emitFSEvents();
      });
      expect(countSearchCalls()).toBe(before);
      expect(result.current.state.results).toEqual([]);
      expect(result.current.state.resultsVersion).toBeGreaterThan(version);
      vi.mocked(document.hasFocus).mockReturnValue(true);
      act(() => window.dispatchEvent(new Event('focus')));
      await waitFor(() => expect(result.current.state.results).toEqual([1]));
      expect(countSearchCalls()).toBe(before + 1);
    });

    it('coalesces a burst of events into one refresh and skips unchanged results', async () => {
      mockSearchSuccess([1 as SlabIndex]);
      const { result } = await renderReadySearchHook();

      act(() => {
        result.current.queueSearch('report', { immediate: true });
      });
      await waitFor(() => expect(result.current.state.currentQuery).toBe('report'));
      const stateBefore = result.current.state;
      const callsBefore = countSearchCalls();

      act(() => {
        emitFSEvents();
        emitFSEvents();
        emitFSEvents();
      });

      await waitFor(() => expect(countSearchCalls()).toBe(callsBefore + 1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(result.current.state).toBe(stateBefore);
    });

    it('refreshes a query that was typed (debounced), not only immediate searches', async () => {
      mockSearchSuccess([1 as SlabIndex]);
      const { result } = await renderReadySearchHook();

      act(() => {
        result.current.queueSearch('report');
      });
      await waitFor(() => expect(result.current.state.currentQuery).toBe('report'), {
        timeout: 2000,
      });
      const callsBefore = countSearchCalls();

      mockSearchSuccess([1 as SlabIndex, 2 as SlabIndex]);
      act(() => {
        emitFSEvents();
      });

      await waitFor(() => expect(result.current.state.results).toEqual([1, 2]), {
        timeout: 2000,
      });
      expect(countSearchCalls()).toBe(callsBefore + 1);
    });

    it('does not refresh the unfiltered full-index view', async () => {
      mockSearchSuccess([1 as SlabIndex]);
      await renderReadySearchHook();
      const callsBefore = countSearchCalls();

      act(() => {
        emitFSEvents();
      });
      await new Promise((resolve) => setTimeout(resolve, 400));

      expect(countSearchCalls()).toBe(callsBefore);
    });

    it('keeps the last good results when a background refresh fails', async () => {
      mockSearchSuccess([1 as SlabIndex]);
      const { result } = await renderReadySearchHook();

      act(() => {
        result.current.queueSearch('report', { immediate: true });
      });
      await waitFor(() => expect(result.current.state.currentQuery).toBe('report'));
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockedInvoke.mockImplementation((command: string) =>
        command === 'search' ? Promise.reject(new Error('boom')) : Promise.resolve(null),
      );

      act(() => {
        emitFSEvents();
      });

      await waitFor(() => expect(consoleError).toHaveBeenCalled());
      expect(result.current.state.results).toEqual([1]);
      expect(result.current.state.searchError).toBeNull();
      consoleError.mockRestore();
    });
  });

  it('reads unsigned IDs and UTF-8 highlights from a binary search response', async () => {
    const header = new TextEncoder().encode(
      JSON.stringify({ snapshotId: 78, highlights: ['İş'], statusCode: 0 }),
    );
    const payload = new Uint8Array(16 + header.length);
    payload.set(new Uint8Array(new Uint32Array([3, 0, 0xfffffffe, 29]).buffer));
    payload.set(header, 16);
    mockedInvoke.mockImplementation((cmd) =>
      Promise.resolve(cmd === 'search' ? payload.buffer : 'Ready'),
    );
    const { result } = await renderReadySearchHook();
    expect(result.current.state.results).toEqual(new Uint32Array([0, 0xfffffffe, 29]));
    const ids = result.current.state.results;
    if (!(ids instanceof Uint32Array)) throw new Error('Expected a binary view');
    expect(ids.buffer).toBe(payload.buffer);
    expect(result.current.state.snapshotId).toBe(78);
    expect(result.current.state.highlightTerms).toEqual(['İş']);
  });
});
