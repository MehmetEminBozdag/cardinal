import { useCallback, useRef, useEffect, useLayoutEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { subscribeIconUpdate } from '../runtime/tauriEventRuntime';
import type { NodeInfoResponse, SearchResultItem } from '../types/search';
import type { ResultIds, SlabIndex } from '../types/slab';
import type { IconUpdatePayload } from '../types/ipc';

export type DataLoaderCache = Map<SlabIndex, SearchResultItem>;
type IconOverrideValue = string | undefined;
const ROW_CACHE_LIMIT = 512;

// A slow response from a previous viewport must never displace visible rows.
function trimRows(cache: DataLoaderCache, visible: Set<SlabIndex>, stale: Set<SlabIndex>) {
  const limit = Math.max(ROW_CACHE_LIMIT, visible.size);
  for (const id of cache.keys()) {
    if (cache.size <= limit) break;
    if (visible.has(id)) continue;
    cache.delete(id);
    stale.delete(id);
  }
}

const fromNodeInfo = (node: NodeInfoResponse): SearchResultItem => ({
  path: node.path,
  metadata: node.metadata ?? undefined,
  size: node.size ?? node.metadata?.size,
  mtime: node.mtime ?? node.metadata?.mtime,
  ctime: node.ctime ?? node.metadata?.ctime,
  icon: node.icon ?? undefined,
  folderSize: node.folderSize ?? undefined,
  cloud: node.cloud ?? undefined,
});

// Data-only loader for visible rows. It owns row metadata caching and stale-request rejection;
// VirtualList handles any temporary frozen-view rendering during result-set swaps.
// `refreshKey` changes when row data that does not come from the index changed (folder sizes
// after a size scan): rows are re-fetched as they are shown, keeping the old values on screen
// until the new ones arrive, unlike `dataResultsVersion` which clears the cache.
export function useDataLoader(
  results: ResultIds,
  dataResultsVersion: number,
  refreshKey: string | number = 0,
) {
  const staleRef = useRef<Set<SlabIndex>>(new Set());
  const loadingRef = useRef<Set<SlabIndex>>(new Set());
  // Monotonic epoch for range-load requests. A new search result-set bumps this value so
  // late `get_nodes_info` responses from the previous result-set can be ignored safely.
  const versionRef = useRef(0);
  const cacheRef = useRef<DataLoaderCache>(new Map());
  const visibleRef = useRef(new Set<SlabIndex>());
  const iconOverridesRef = useRef<Map<SlabIndex, IconOverrideValue>>(new Map());
  const [cache, setCache] = useState<DataLoaderCache>(() => {
    const initial = new Map<SlabIndex, SearchResultItem>();
    cacheRef.current = initial;
    return initial;
  });
  const resultsRef = useRef<ResultIds>([]);
  resultsRef.current = results;

  // Reset cache state whenever the backing result-set changes so slab-index reuse in the
  // backend cannot surface stale row data for a newer search result-set.
  useLayoutEffect(() => {
    versionRef.current += 1;
    loadingRef.current.clear();
    staleRef.current.clear();
    visibleRef.current.clear();
    iconOverridesRef.current.clear();
    const nextCache = new Map<SlabIndex, SearchResultItem>();
    cacheRef.current = nextCache;
    setCache(nextCache);
  }, [dataResultsVersion]);

  const refreshKeyRef = useRef(refreshKey);
  useLayoutEffect(() => {
    if (refreshKeyRef.current === refreshKey) return;
    refreshKeyRef.current = refreshKey;
    versionRef.current += 1;
    loadingRef.current.clear();
    staleRef.current = new Set(cacheRef.current.keys());
  }, [refreshKey]);

  useEffect(() => {
    const unlistenIconUpdate = subscribeIconUpdate((updates: readonly IconUpdatePayload[]) => {
      if (updates.length === 0) {
        return;
      }

      setCache((prev) => {
        let nextCache: DataLoaderCache | null = null;

        updates.forEach((update) => {
          const slabIndex = update.slabIndex;
          const nextIcon = update.icon;
          // Keep overrides only for the active viewport, including updates before row data.
          if (visibleRef.current.has(slabIndex)) {
            iconOverridesRef.current.set(slabIndex, nextIcon);
          }
          const current = (nextCache ?? prev).get(slabIndex);
          if (!current || current.icon === nextIcon) {
            return;
          }

          if (nextCache === null) {
            nextCache = new Map(prev);
          }

          nextCache.set(slabIndex, { ...current, icon: nextIcon });
        });

        if (nextCache === null) {
          return prev;
        }

        cacheRef.current = nextCache;
        return nextCache;
      });
    });
    return unlistenIconUpdate;
  }, []);

  const ensureRangeLoaded = useCallback(async (start: number, end: number) => {
    const list = resultsRef.current;
    const total = list.length;
    if (start < 0 || end < start || total === 0) return;
    const visible = visibleRef.current;
    visible.clear();
    const needLoading: SlabIndex[] = [];
    for (let i = start; i <= end && i < total; i++) {
      const slabIndex = list[i];
      visible.add(slabIndex);
      // Request only cache misses in the active window.
      const miss = !cacheRef.current.has(slabIndex) || staleRef.current.has(slabIndex);
      if (miss && !loadingRef.current.has(slabIndex)) {
        needLoading.push(slabIndex);
        loadingRef.current.add(slabIndex);
      }
    }
    for (const id of iconOverridesRef.current.keys()) {
      if (!visible.has(id)) iconOverridesRef.current.delete(id);
    }
    if (needLoading.length === 0) {
      // An unusually large viewport may have shrunk since the last request.
      if (cacheRef.current.size > Math.max(ROW_CACHE_LIMIT, visible.size)) {
        setCache((prev) => {
          const next = new Map(prev);
          trimRows(next, visibleRef.current, staleRef.current);
          cacheRef.current = next;
          return next;
        });
      }
      return;
    }
    const versionAtRequest = versionRef.current;
    let fetched: NodeInfoResponse[];
    try {
      fetched = await invoke<NodeInfoResponse[]>('get_nodes_info', {
        results: needLoading,
        deferIcons: true,
      });
    } catch (error) {
      if (versionRef.current === versionAtRequest) {
        needLoading.forEach((id) => {
          loadingRef.current.delete(id);
          iconOverridesRef.current.delete(id);
        });
        console.error('Failed to load rows:', error);
      }
      return;
    }
    // The newer epoch owns its in-flight markers, even for identical IDs.
    if (versionRef.current !== versionAtRequest) return;
    setCache((prev) => {
      if (versionRef.current !== versionAtRequest) return prev;
      let nextCache: DataLoaderCache | null = null;

      for (const [idx, slabIndex] of needLoading.entries()) {
        const fetchedItem = fetched[idx];
        loadingRef.current.delete(slabIndex);
        if (!fetchedItem) {
          iconOverridesRef.current.delete(slabIndex);
          continue;
        }
        staleRef.current.delete(slabIndex);

        const normalizedItem = fromNodeInfo(fetchedItem);
        const existing = prev.get(slabIndex);
        const hasOverride = iconOverridesRef.current.has(slabIndex);
        // Preserve newer icon updates that may have arrived after the node snapshot was read.
        const preferredIcon = hasOverride
          ? iconOverridesRef.current.get(slabIndex)
          : (existing?.icon ?? normalizedItem.icon);
        const mergedItem =
          preferredIcon === normalizedItem.icon
            ? normalizedItem
            : { ...normalizedItem, icon: preferredIcon };

        if (nextCache === null) {
          nextCache = new Map(prev);
        }

        nextCache.set(slabIndex, mergedItem);
      }

      if (nextCache === null) {
        return prev;
      }

      trimRows(nextCache, visibleRef.current, staleRef.current);
      cacheRef.current = nextCache;
      return nextCache;
    });
  }, []);

  return { cache, ensureRangeLoaded };
}
