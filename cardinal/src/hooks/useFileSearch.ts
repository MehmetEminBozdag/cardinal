import { useReducer, useRef, useCallback, useEffect, useState } from 'react';
import type { MutableRefObject } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { decodeSearchResponse } from '../utils/searchResponse';
import { SEARCH_DEBOUNCE_MS } from '../constants';
import { subscribeFSEventsBatch, subscribeIndexRebuilt } from '../runtime/tauriEventRuntime';
import { getUserSettings } from '../utils/userSettings';
import {
  SearchStatusCode,
  type AppLifecycleStatus,
  type SearchResponsePayload,
} from '../types/ipc';
import type { ResultIds } from '../types/slab';

type SearchError = string | Error | null;

type SearchState = {
  results: ResultIds;
  snapshotId?: number;
  // Bumps whenever `results` changes (user search or live refresh); resets row data caches.
  resultsVersion: number;
  // Bumps only for user-initiated searches; drives scroll-to-top and selection reset so a live
  // refresh after a filesystem change does not throw away the user's place in the list.
  viewResetVersion: number;
  scannedFiles: number;
  processedEvents: number;
  rescanErrors: number;
  currentQuery: string;
  currentDirectoryQuery: string;
  highlightTerms: string[];
  showLoadingUI: boolean;
  initialFetchCompleted: boolean;
  durationMs: number | null;
  resultCount: number;
  searchError: SearchError;
  lifecycleState: AppLifecycleStatus;
};

type SearchParams = {
  query: string;
  filterQuery: string;
  directoryQuery: string;
  directoryScopeOpen: boolean;
  caseSensitive: boolean;
};

export type SearchPreset = SearchParams;

export const DIRECTORY_SCOPE_OPEN_STORAGE_KEY = 'cardinal.search.directoryScopeOpen';

type QueueSearchOptions = {
  immediate?: boolean;
  onSearchCommitted?: () => void;
};

type SearchAction =
  | {
      type: 'STATUS_UPDATE';
      payload: { scannedFiles: number; processedEvents: number; rescanErrors: number };
    }
  | { type: 'SEARCH_REQUEST'; payload: { immediate: boolean } }
  | { type: 'INDEX_REBUILT' }
  | { type: 'SEARCH_LOADING_DELAY' }
  | {
      type: 'SEARCH_SUCCESS';
      payload: {
        results: ResultIds;
        snapshotId?: number;
        query: string;
        directoryQuery: string;
        duration: number;
        count: number;
        highlightTerms: string[];
        refresh?: boolean;
      };
    }
  | {
      type: 'SEARCH_FAILURE';
      payload: {
        error: SearchError;
        duration: number;
      };
    }
  | { type: 'SEARCH_CANCELLED' }
  | { type: 'SET_LIFECYCLE_STATE'; payload: { status: AppLifecycleStatus } };

const initialSearchState: SearchState = {
  results: [],
  resultsVersion: 0,
  viewResetVersion: 0,
  scannedFiles: 0,
  processedEvents: 0,
  rescanErrors: 0,
  currentQuery: '',
  currentDirectoryQuery: '',
  highlightTerms: [],
  showLoadingUI: false,
  initialFetchCompleted: false,
  durationMs: null,
  resultCount: 0,
  searchError: null,
  lifecycleState: 'Initializing',
};

const initialSearchParams: SearchParams = {
  query: '',
  filterQuery: '',
  directoryQuery: '',
  directoryScopeOpen: false,
  caseSensitive: false,
};

const readStoredDirectoryScopeOpen = (): boolean => {
  if (typeof window === 'undefined') {
    return initialSearchParams.directoryScopeOpen;
  }
  try {
    return window.localStorage.getItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY) === 'true';
  } catch {
    return initialSearchParams.directoryScopeOpen;
  }
};

const persistDirectoryScopeOpen = (open: boolean): void => {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY, open ? 'true' : 'false');
  } catch {
    // Ignore storage failures.
  }
};

const cancelTimer = (timerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>) => {
  if (timerRef.current) {
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }
};

const sameResults = (a: ResultIds, b: ResultIds): boolean => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
};

const sameTerms = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((term, index) => term === b[index]);

// Filesystem events arrive in bursts (downloads, builds). Coalesce them into one trailing
// refresh and never refresh more than once per interval.
export const LIVE_REFRESH_DELAY_MS = 250;
export const LIVE_REFRESH_MIN_INTERVAL_MS = 1000;
const LIVE_REFRESH_MAX_INTERVAL_MS = 8000;

// Keep reducer pure and colocated so useReducer stays predictable.
function reducer(state: SearchState, action: SearchAction): SearchState {
  switch (action.type) {
    case 'STATUS_UPDATE':
      return {
        ...state,
        scannedFiles: action.payload.scannedFiles,
        processedEvents: action.payload.processedEvents,
        rescanErrors: action.payload.rescanErrors,
      };
    case 'INDEX_REBUILT':
      return {
        ...state,
        results: [],
        snapshotId: undefined,
        resultsVersion: state.resultsVersion + 1,
        viewResetVersion: state.viewResetVersion + 1,
        resultCount: 0,
        highlightTerms: [],
        durationMs: null,
        showLoadingUI: false,
        searchError: null,
      };
    case 'SEARCH_REQUEST':
      return {
        ...state,
        searchError: null,
        showLoadingUI: action.payload.immediate ? true : state.showLoadingUI,
      };
    case 'SEARCH_LOADING_DELAY':
      return {
        ...state,
        showLoadingUI: true,
      };
    case 'SEARCH_SUCCESS': {
      const { refresh } = action.payload;
      if (
        refresh &&
        state.searchError === null &&
        state.snapshotId === action.payload.snapshotId &&
        sameResults(state.results, action.payload.results) &&
        sameTerms(state.highlightTerms, action.payload.highlightTerms)
      ) {
        // Nothing visible changed; keep the state identity so the list does not re-render.
        return state;
      }
      return {
        ...state,
        results: action.payload.results,
        snapshotId: action.payload.snapshotId,
        resultsVersion: state.resultsVersion + 1,
        viewResetVersion: refresh ? state.viewResetVersion : state.viewResetVersion + 1,
        currentQuery: action.payload.query,
        currentDirectoryQuery: action.payload.directoryQuery,
        highlightTerms: action.payload.highlightTerms,
        showLoadingUI: false,
        initialFetchCompleted: true,
        durationMs: action.payload.duration,
        resultCount: action.payload.count,
        searchError: null,
      };
    }
    case 'SEARCH_FAILURE':
      return {
        ...state,
        showLoadingUI: false,
        searchError: action.payload.error,
        initialFetchCompleted: true,
        durationMs: action.payload.duration,
        resultCount: 0,
        highlightTerms: [],
      };
    case 'SEARCH_CANCELLED':
      return {
        ...state,
        showLoadingUI: false,
        initialFetchCompleted: true,
      };
    case 'SET_LIFECYCLE_STATE':
      return {
        ...state,
        lifecycleState: action.payload.status,
      };
    default:
      return state;
  }
}

const searchParamsReducer = (prev: SearchParams, patch: Partial<SearchParams>): SearchParams => {
  return { ...prev, ...patch };
};

const searchParamOrNull = (value: string): string | null => (value.length > 0 ? value : null);

const activeDirectoryQuery = ({ directoryQuery, directoryScopeOpen }: SearchParams): string =>
  directoryScopeOpen ? directoryQuery : '';

const canRefresh = () =>
  typeof document === 'undefined' || (document.visibilityState !== 'hidden' && document.hasFocus());

const hasLiveQuery = (search: SearchParams) =>
  Boolean(search.query || search.filterQuery || activeDirectoryQuery(search));

type UseFileSearchResult = {
  state: SearchState;
  searchParams: SearchParams;
  updateSearchParams: (patch: Partial<SearchParams>) => void;
  queueSearch: (query: string, options?: QueueSearchOptions) => void;
  queueFilterSearch: (filterQuery: string, options?: QueueSearchOptions) => void;
  queueDirectorySearch: (directoryQuery: string, options?: QueueSearchOptions) => void;
  queueDirectoryScopeOpen: (directoryScopeOpen: boolean) => void;
  handleStatusUpdate: (scannedFiles: number, processedEvents: number, rescanErrors: number) => void;
  setLifecycleState: (status: AppLifecycleStatus) => void;
  requestRescan: () => Promise<void>;
  applySearchPreset: (preset: SearchPreset) => void;
  indexingPaused: boolean;
  toggleIndexingPaused: () => Promise<void>;
  cancelCurrentSearch: () => Promise<void>;
};

export function useFileSearch(): UseFileSearchResult {
  const [initialSearchParamsForHook] = useState<SearchParams>(() => ({
    ...initialSearchParams,
    directoryScopeOpen: readStoredDirectoryScopeOpen(),
  }));
  const [state, dispatch] = useReducer(reducer, initialSearchState);
  const [indexingPaused, setIndexingPaused] = useState(false);
  const latestSearchRef = useRef<SearchParams>(initialSearchParamsForHook);
  // `search-cancellation` maintains an atomic counter
  // and will auto-increment for each search request
  // so this only serves as a defence-in-depth
  const searchVersionRef = useRef(0);
  const hasInitialSearchRunRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadingDelayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Version of the user-initiated search that is still awaiting a response, if any.
  const userSearchInFlightRef = useRef<number | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRefreshAtRef = useRef(0);
  const refreshIntervalRef = useRef(LIVE_REFRESH_MIN_INTERVAL_MS);
  const refreshInFlightRef = useRef<number | null>(null);
  const refreshDeferredRef = useRef(false);
  const indexRebuiltRef = useRef(false);

  const [searchParams, patchSearchParams] = useReducer(
    searchParamsReducer,
    initialSearchParamsForHook,
  );

  const updateSearchParams = useCallback((patch: Partial<SearchParams>) => {
    latestSearchRef.current = { ...latestSearchRef.current, ...patch };
    if (patch.directoryScopeOpen !== undefined) {
      persistDirectoryScopeOpen(patch.directoryScopeOpen);
    }
    patchSearchParams(patch);
  }, []);

  const handleStatusUpdate = useCallback(
    (scannedFiles: number, processedEvents: number, rescanErrors: number) => {
      dispatch({
        type: 'STATUS_UPDATE',
        payload: { scannedFiles, processedEvents, rescanErrors },
      });
    },
    [],
  );

  const setLifecycleState = useCallback((status: AppLifecycleStatus) => {
    dispatch({ type: 'SET_LIFECYCLE_STATE', payload: { status } });
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const status = await invoke<AppLifecycleStatus>('get_app_status');
        if (!cancelled) {
          setLifecycleState(status);
        }
      } catch (error) {
        console.error('Failed to fetch app lifecycle status:', error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setLifecycleState]);

  const cancelPendingSearches = useCallback(() => {
    cancelTimer(debounceTimerRef);
    cancelTimer(loadingDelayTimerRef);
  }, []);

  const handleSearch = useCallback(
    async (overrides: Partial<SearchParams> = {}, mode: { refresh?: boolean } = {}) => {
      // Slab IDs from a replaced index no longer identify the same files.
      const refresh = mode.refresh === true && !indexRebuiltRef.current;
      indexRebuiltRef.current = false;
      const nextSearch = { ...latestSearchRef.current, ...overrides };
      latestSearchRef.current = nextSearch;
      // the backend already has search version cancellation
      // but we keep the check at frontend to make sure that
      // the UI always reflects the latest request
      const requestVersion = searchVersionRef.current + 1;
      searchVersionRef.current = requestVersion;

      const { query, filterQuery, caseSensitive } = nextSearch;
      const backendQuery = filterQuery ? `${query}${query ? ' ' : ''}${filterQuery}` : query;
      const directoryQuery = activeDirectoryQuery(nextSearch);
      const startTs = performance.now();
      const isInitial = !hasInitialSearchRunRef.current;
      if (refresh) {
        refreshInFlightRef.current = requestVersion;
      } else {
        refreshIntervalRef.current = LIVE_REFRESH_MIN_INTERVAL_MS;
        lastRefreshAtRef.current = 0;
        userSearchInFlightRef.current = requestVersion;
      }

      if (!refresh) {
        dispatch({ type: 'SEARCH_REQUEST', payload: { immediate: isInitial } });
      }

      if (!refresh && !isInitial) {
        cancelTimer(loadingDelayTimerRef);
        loadingDelayTimerRef.current = setTimeout(() => {
          dispatch({ type: 'SEARCH_LOADING_DELAY' });
          loadingDelayTimerRef.current = null;
        }, 150);
      }

      try {
        const response = await invoke<SearchResponsePayload | ArrayBuffer>('search', {
          query: searchParamOrNull(backendQuery),
          directoryQuery: searchParamOrNull(directoryQuery),
          options: {
            caseInsensitive: !caseSensitive,
          },
        });

        if (searchVersionRef.current !== requestVersion) {
          return;
        }

        const rawResults = decodeSearchResponse(response);
        if (rawResults.statusCode === SearchStatusCode.CANCELLED) {
          if (refresh) {
            return;
          }
          cancelTimer(loadingDelayTimerRef);
          dispatch({ type: 'SEARCH_CANCELLED' });
          return;
        }

        const searchResults = rawResults.results;
        const highlightTerms = Array.isArray(rawResults.highlights)
          ? rawResults.highlights.filter((term): term is string => typeof term === 'string')
          : [];

        if (!refresh) {
          cancelTimer(loadingDelayTimerRef);
        }

        const endTs = performance.now();
        const duration = endTs - startTs;
        if (refresh) {
          // Sustained disk activity should not make a large query run continuously.
          // Adapt to its actual cost without delaying user-initiated searches.
          refreshIntervalRef.current = Math.min(
            LIVE_REFRESH_MAX_INTERVAL_MS,
            Math.max(LIVE_REFRESH_MIN_INTERVAL_MS, Math.ceil(duration * 20)),
          );
        }

        dispatch({
          type: 'SEARCH_SUCCESS',
          payload: {
            results: searchResults,
            snapshotId: rawResults.snapshotId,
            query,
            directoryQuery,
            duration,
            count: searchResults.length,
            highlightTerms,
            refresh,
          },
        });
      } catch (error) {
        console.error('Search failed:', error);

        if (searchVersionRef.current !== requestVersion || refresh) {
          // A failed background refresh keeps the last good results on screen.
          return;
        }

        cancelTimer(loadingDelayTimerRef);

        const endTs = performance.now();
        const duration = endTs - startTs;

        const normalisedError =
          error instanceof Error ? error : error ? String(error) : 'An unknown error occurred.';

        dispatch({
          type: 'SEARCH_FAILURE',
          payload: {
            error: normalisedError,
            duration,
          },
        });
      } finally {
        if (refreshInFlightRef.current === requestVersion) {
          refreshInFlightRef.current = null;
        }
        if (userSearchInFlightRef.current === requestVersion) {
          userSearchInFlightRef.current = null;
        }
        if (!refresh) {
          hasInitialSearchRunRef.current = true;
        }
      }
    },
    [],
  );

  const queueSearchParams = useCallback(
    (patch: Partial<SearchParams>, options?: QueueSearchOptions) => {
      updateSearchParams(patch);
      cancelPendingSearches();
      if (options?.immediate) {
        options.onSearchCommitted?.();
        void handleSearch(patch);
        return;
      }

      debounceTimerRef.current = setTimeout(() => {
        // Clear the handle once it fires: live refresh treats a non-null handle as "the user
        // is still typing" and would otherwise postpone itself forever after the first edit.
        debounceTimerRef.current = null;
        options?.onSearchCommitted?.();
        handleSearch(patch);
      }, SEARCH_DEBOUNCE_MS);
    },
    [cancelPendingSearches, handleSearch, updateSearchParams],
  );

  const queueSearch = useCallback(
    (query: string, options?: QueueSearchOptions) => {
      queueSearchParams({ query }, options);
    },
    [queueSearchParams],
  );

  const queueFilterSearch = useCallback(
    (filterQuery: string, options?: QueueSearchOptions) => {
      queueSearchParams({ filterQuery }, options);
    },
    [queueSearchParams],
  );

  const queueDirectorySearch = useCallback(
    (directoryQuery: string, options?: QueueSearchOptions) => {
      queueSearchParams({ directoryQuery }, options);
    },
    [queueSearchParams],
  );

  const queueDirectoryScopeOpen = useCallback(
    (directoryScopeOpen: boolean) => {
      queueSearchParams({ directoryScopeOpen }, { immediate: true });
    },
    [queueSearchParams],
  );

  useEffect(() => cancelPendingSearches, [cancelPendingSearches]);

  useEffect(() => {
    if (!hasInitialSearchRunRef.current) {
      void handleSearch({ query: '' });
      return;
    }

    const nextSearch = latestSearchRef.current;
    if (!nextSearch.query && !nextSearch.filterQuery && !activeDirectoryQuery(nextSearch)) {
      return;
    }

    void handleSearch();
  }, [handleSearch, searchParams.caseSensitive]);

  // Live refresh: when the index changes underneath an active query (a file is created,
  // renamed or removed), re-run the same query in the background so new matches appear
  // without the user editing the search text.
  const runLiveRefresh = useCallback(() => {
    refreshTimerRef.current = null;
    refreshDeferredRef.current = false;
    if (
      !hasInitialSearchRunRef.current ||
      !getUserSettings().liveSearchRefresh ||
      !hasLiveQuery(latestSearchRef.current)
    )
      return;
    if (!canRefresh()) {
      refreshDeferredRef.current = true;
      return;
    }
    if (
      debounceTimerRef.current ||
      userSearchInFlightRef.current !== null ||
      refreshInFlightRef.current !== null
    ) {
      // An outstanding refresh must finish before issuing the next one.
      refreshTimerRef.current = setTimeout(runLiveRefresh, LIVE_REFRESH_DELAY_MS);
      return;
    }
    const remaining = refreshIntervalRef.current - (Date.now() - lastRefreshAtRef.current);
    if (remaining > 0) {
      refreshTimerRef.current = setTimeout(runLiveRefresh, remaining);
      return;
    }
    lastRefreshAtRef.current = Date.now();
    void handleSearch({}, { refresh: true });
  }, [handleSearch]);

  const scheduleLiveRefresh = useCallback(() => {
    if (refreshTimerRef.current || !getUserSettings().liveSearchRefresh) {
      return;
    }
    // Don't wake WebKit on a timer for every batch when showing the full index.
    if (!hasLiveQuery(latestSearchRef.current)) {
      refreshDeferredRef.current = false;
      return;
    }
    if (!canRefresh()) {
      refreshDeferredRef.current = true;
      return;
    }
    const sinceLast = Date.now() - lastRefreshAtRef.current;
    const delay = Math.max(LIVE_REFRESH_DELAY_MS, refreshIntervalRef.current - sinceLast);
    refreshTimerRef.current = setTimeout(runLiveRefresh, delay);
  }, [runLiveRefresh]);

  useEffect(() => {
    const unsubscribe = subscribeFSEventsBatch(scheduleLiveRefresh);
    const refreshRebuiltIndex = () => {
      indexRebuiltRef.current = true;
      refreshDeferredRef.current = false;
      cancelTimer(refreshTimerRef);
      // A pending user query will use the replacement index itself.
      if (canRefresh() && !debounceTimerRef.current) void handleSearch();
    };
    const unsubscribeRebuilt = subscribeIndexRebuilt(() => {
      // Invalidate outstanding searches immediately, even if the reload has to
      // wait for focus or the next user query. Old IDs can refer to other files.
      searchVersionRef.current++;
      userSearchInFlightRef.current = null;
      refreshInFlightRef.current = null;
      cancelTimer(loadingDelayTimerRef);
      dispatch({ type: 'INDEX_REBUILT' });
      refreshRebuiltIndex();
    });
    const handleVisibility = () => {
      if (indexRebuiltRef.current && canRefresh()) {
        refreshRebuiltIndex();
        return;
      }
      if (!canRefresh() && refreshTimerRef.current) {
        cancelTimer(refreshTimerRef);
        refreshDeferredRef.current = true;
      } else if (refreshDeferredRef.current && canRefresh()) {
        scheduleLiveRefresh();
      }
    };
    // A visible window behind another app need not be marked hidden by WKWebView.
    window.addEventListener('focus', handleVisibility);
    window.addEventListener('blur', handleVisibility);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      unsubscribe();
      unsubscribeRebuilt();
      window.removeEventListener('focus', handleVisibility);
      window.removeEventListener('blur', handleVisibility);
      document.removeEventListener('visibilitychange', handleVisibility);
      cancelTimer(refreshTimerRef);
    };
  }, [handleSearch, scheduleLiveRefresh]);

  const requestRescan = useCallback(async () => {
    await invoke('trigger_rescan');
  }, []);

  const applySearchPreset = useCallback(
    (preset: SearchPreset) => {
      queueSearchParams(preset, { immediate: true });
    },
    [queueSearchParams],
  );

  const toggleIndexingPaused = useCallback(async () => {
    const next = !indexingPaused;
    await invoke('set_indexing_paused', { paused: next });
    setIndexingPaused(next);
  }, [indexingPaused]);

  const cancelCurrentSearch = useCallback(async () => {
    searchVersionRef.current += 1;
    cancelPendingSearches();
    await invoke('cancel_search');
    dispatch({ type: 'SEARCH_CANCELLED' });
  }, [cancelPendingSearches]);

  return {
    state,
    searchParams,
    updateSearchParams,
    queueSearch,
    queueFilterSearch,
    queueDirectorySearch,
    queueDirectoryScopeOpen,
    handleStatusUpdate,
    setLifecycleState,
    requestRescan,
    applySearchPreset,
    indexingPaused,
    toggleIndexingPaused,
    cancelCurrentSearch,
  };
}
