import { useCallback, useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { DataLoaderCache } from './useDataLoader';
import { ipcIds } from '../utils/searchResponse';
import type { ResultIds, SlabIndex } from '../types/slab';

type UseIconViewportProps = {
  results: ResultIds;
  cache: DataLoaderCache;
  resultsVersion: number;
  start: number;
  end: number;
};

// Deduplicates and throttles icon viewport updates to the backend.
export function useIconViewport({
  results,
  resultsVersion,
  start,
  end,
  cache,
}: UseIconViewportProps) {
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  const lastRangeRef = useRef<{ start: number; end: number } | null>(null);
  const pendingRef = useRef<SlabIndex[] | null>(null);
  const rafRef = useRef<number | null>(null);

  const flushIconViewport = useCallback(() => {
    rafRef.current = null;
    const viewport = pendingRef.current;
    if (!viewport) return;
    pendingRef.current = null;
    // A cached type icon may still need its Quick Look thumbnail after scrolling.
    const cached = viewport.filter((id) => cacheRef.current.get(id)?.icon);
    void invoke('update_icon_viewport', { viewport, cached });
  }, []);

  const scheduleIconViewport = useCallback(
    (viewport: SlabIndex[]) => {
      pendingRef.current = viewport;
      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(flushIconViewport);
      }
    },
    [flushIconViewport],
  );

  useEffect(() => {
    // Reset tracking when the source list identity changes.
    lastRangeRef.current = null;
  }, [resultsVersion]);

  useEffect(() => {
    const clampedStart = Math.max(0, start);
    const clampedEnd = Math.min(end, results.length - 1);
    const hasRange = results.length > 0 && end >= start && clampedEnd >= clampedStart;

    // Nothing to send; emit a clear once per empty state.
    if (!hasRange) {
      if (!lastRangeRef.current || lastRangeRef.current.start !== -1) {
        lastRangeRef.current = { start: -1, end: -1 };
        scheduleIconViewport([]);
      }
      return;
    }

    const last = lastRangeRef.current;
    if (last && last.start === clampedStart && last.end === clampedEnd) {
      return; // viewport unchanged; skip IPC
    }

    lastRangeRef.current = { start: clampedStart, end: clampedEnd };
    // The loader replaces its cache on a new search. Defer consulting it to
    // the animation frame so IDs reused by that search get fresh icons.
    scheduleIconViewport(ipcIds(results, clampedStart, clampedEnd + 1));
  }, [results, resultsVersion, start, end, scheduleIconViewport]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
      pendingRef.current = [];
      flushIconViewport();
    },
    [flushIconViewport],
  );
}
