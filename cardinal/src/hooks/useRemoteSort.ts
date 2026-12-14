import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { SortDirection, SortKey, SortState } from '../types/sort';
import { decodeIndices, ipcIds } from '../utils/searchResponse';
import type { ResultIds, SlabIndex } from '../types/slab';

const SORT_THRESHOLD_STORAGE_KEY = 'cardinal.sortThreshold';
export const DEFAULT_SORTABLE_RESULT_THRESHOLD = 20000;
// First click: names and paths A→Z, sizes largest first, dates newest first; the second
// click reverses, the third clears.
export const FIRST_SORT_DIRECTION: Record<SortKey, SortDirection> = {
  filename: 'asc',
  fullPath: 'asc',
  size: 'desc',
  mtime: 'desc',
  ctime: 'desc',
};

const FAST_METADATA_SORT_KEYS = new Set<SortKey>(['size', 'mtime', 'ctime']);

const clampSortThreshold = (value: number): number => {
  if (!Number.isFinite(value)) {
    return DEFAULT_SORTABLE_RESULT_THRESHOLD;
  }
  const rounded = Math.round(value);
  return Math.max(1, rounded);
};

const readStoredSortThreshold = (): number => {
  if (typeof window === 'undefined') {
    return DEFAULT_SORTABLE_RESULT_THRESHOLD;
  }
  const stored = window.localStorage.getItem(SORT_THRESHOLD_STORAGE_KEY);
  if (stored == null) {
    return DEFAULT_SORTABLE_RESULT_THRESHOLD;
  }
  const parsed = Number.parseInt(stored, 10);
  if (Number.isNaN(parsed)) {
    return DEFAULT_SORTABLE_RESULT_THRESHOLD;
  }
  return clampSortThreshold(parsed);
};

const persistSortThreshold = (value: number): void => {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(SORT_THRESHOLD_STORAGE_KEY, String(value));
  } catch {
    // Ignore storage failures.
  }
};

export type RemoteSortControls = {
  sortState: SortState;
  displayedResults: ResultIds;
  // Monotonic token for consumers that must invalidate when visible rows/order changes.
  displayedResultsVersion: number;
  sortThreshold: number;
  setSortThreshold: (value: number) => void;
  canSort: boolean;
  isSorting: boolean;
  sortDisabledTooltip: string | null;
  sortButtonsDisabled: boolean;
  isSortKeyDisabled: (key: SortKey) => boolean;
  showNewest: () => void;
  cancelSort: () => void;
  handleSortToggle: (key: SortKey) => void;
};

export const useRemoteSort = (
  results: ResultIds,
  resultsVersion: number,
  locale: string,
  formatDisabledTooltip: (limit: string) => string | null,
  snapshotId?: number,
  folderSizeRevision?: string,
): RemoteSortControls => {
  const [sortState, setSortState] = useState<SortState>(null);
  const sizeRevision = sortState?.key === 'size' ? folderSizeRevision : undefined;
  const [sortedResults, setSortedResults] = useState<{
    source: ResultIds;
    ordered: ResultIds;
  } | null>(null);
  const [sortThreshold, setSortThresholdState] = useState<number>(() => readStoredSortThreshold());
  const [isSorting, setIsSorting] = useState(false);
  const sortRequestRef = useRef(0);
  // Separate from backend `resultsVersion`: also bumps when sorted/non-sorted projection flips.
  const [displayedResultsVersion, bumpDisplayedResultsVersion] = useReducer(
    (version: number) => version + 1,
    0,
  );

  const isSortKeyDisabled = useCallback(
    (key: SortKey) => results.length > sortThreshold && !FAST_METADATA_SORT_KEYS.has(key),
    [results.length, sortThreshold],
  );
  const canSort = !sortState || !isSortKeyDisabled(sortState.key);
  const shouldUseSortedResults = Boolean(sortState && canSort);
  const displayedResults =
    shouldUseSortedResults && sortedResults?.source === results ? sortedResults.ordered : results;

  const setSortThreshold = useCallback((value: number) => {
    const normalized = clampSortThreshold(value);
    setSortThresholdState(normalized);
    persistSortThreshold(normalized);
  }, []);

  const handleSortToggle = useCallback(
    (nextKey: SortKey) => {
      if (isSortKeyDisabled(nextKey)) {
        return;
      }
      setSortState((prev) => {
        const first = FIRST_SORT_DIRECTION[nextKey];
        if (!prev || prev.key !== nextKey) {
          return { key: nextKey, direction: first };
        }
        if (prev.direction === first) {
          return { key: nextKey, direction: first === 'asc' ? 'desc' : 'asc' };
        }
        return null;
      });
    },
    [isSortKeyDisabled],
  );

  const showNewest = useCallback(() => {
    setSortState((current) =>
      current?.key === 'mtime' && current.direction === 'desc'
        ? null
        : { key: 'mtime', direction: 'desc' },
    );
  }, []);

  const cancelSort = useCallback(() => {
    sortRequestRef.current += 1;
    setSortState(null);
    setIsSorting(false);
    void invoke('cancel_sort');
  }, []);

  useEffect(() => {
    if (!canSort && sortState) {
      setSortState(null);
    }
  }, [canSort, sortState]);

  useEffect(() => {
    const requestId = sortRequestRef.current + 1;
    sortRequestRef.current = requestId;

    if (!sortState || !canSort || results.length === 0) {
      setIsSorting(false);
      setSortedResults(null);
      return;
    }

    setIsSorting(true);

    void (async () => {
      try {
        const sort = sizeRevision === undefined ? sortState : { ...sortState, folderSizes: true };
        let ordered: ResultIds | undefined;
        if (snapshotId !== undefined && FAST_METADATA_SORT_KEYS.has(sortState.key)) {
          try {
            const bytes = await invoke<ArrayBuffer>('get_sorted_view', {
              snapshotId,
              sort,
            });
            if (sortRequestRef.current !== requestId) return;
            ordered = decodeIndices(bytes);
          } catch (error) {
            // Another search may have replaced the one retained snapshot.
            if (error !== 'snapshot_expired') throw error;
            if (sortRequestRef.current !== requestId) return;
          }
        }
        ordered ??= await invoke<SlabIndex[]>('get_sorted_view', {
          results: ipcIds(results),
          sort,
        });
        if (sortRequestRef.current !== requestId) return;
        if (ordered.length !== results.length) {
          setSortState(null);
          return;
        }
        setSortedResults({ source: results, ordered });
        bumpDisplayedResultsVersion();
      } catch (error) {
        if (sortRequestRef.current === requestId) {
          console.error('Sort failed:', error);
          setSortState(null);
        }
      } finally {
        if (sortRequestRef.current === requestId) {
          setIsSorting(false);
        }
      }
    })();
  }, [results, snapshotId, sortState, sizeRevision, canSort, bumpDisplayedResultsVersion]);

  useEffect(() => {
    bumpDisplayedResultsVersion();
  }, [resultsVersion, shouldUseSortedResults]);

  const sortLimitLabel = useMemo(
    () => new Intl.NumberFormat(locale).format(sortThreshold),
    [locale, sortThreshold],
  );
  const sortDisabledTooltip = canSort ? null : formatDisabledTooltip(sortLimitLabel);
  const sortButtonsDisabled = isSorting;

  return {
    sortState,
    displayedResults,
    displayedResultsVersion,
    sortThreshold,
    setSortThreshold,
    canSort,
    isSorting,
    sortDisabledTooltip,
    sortButtonsDisabled,
    isSortKeyDisabled,
    showNewest,
    cancelSort,
    handleSortToggle,
  };
};
