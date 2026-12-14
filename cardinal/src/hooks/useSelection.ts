import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { VirtualListHandle } from '../components/VirtualList';
import type { MarqueeRange } from './useMarqueeSelection';
import type { NodeInfoResponse } from '../types/search';
import type { ResultIds, SlabIndex } from '../types/slab';

type RowSelectOptions = {
  isShift: boolean;
  isMeta: boolean;
  isCtrl: boolean;
};

export type SelectionController = {
  selectedIndices: number[];
  selectedIndicesRef: MutableRefObject<number[]>;
  activeRowIndex: number | null;
  shiftAnchorIndex: number | null;
  selectedPaths: string[];
  handleRowSelect: (rowIndex: number, options: RowSelectOptions) => void;
  selectSingleRow: (rowIndex: number) => void;
  clearSelection: () => void;
  moveSelection: (delta: 1 | -1, options?: { extend?: boolean }) => void;
  // Rubber-band selection: snapshot the current selection, then replace (or extend) it with
  // the inclusive row range between the drag anchor and the pointer row.
  beginMarqueeSelection: () => void;
  updateMarqueeSelection: (range: MarqueeRange, additive: boolean) => void;
};

type SelectionSnapshot = {
  selected: number[];
  active: number | null;
  anchor: number | null;
};

// Map row indexes from one result array to another by slab identity. Only the slabs that
// back the given rows are looked up, and the scan stops as soon as every one is found.
const remapRows = (
  previous: ResultIds,
  next: ResultIds,
  rows: readonly number[],
): Map<number, number> => {
  const wanted = new Map<SlabIndex, number[]>();
  rows.forEach((row) => {
    const slab = previous[row];
    if (slab === undefined) return;
    const bucket = wanted.get(slab);
    if (bucket) {
      bucket.push(row);
    } else {
      wanted.set(slab, [row]);
    }
  });

  const mapping = new Map<number, number>();
  let remaining = wanted.size;
  for (let index = 0; index < next.length && remaining > 0; index += 1) {
    const oldRows = wanted.get(next[index]);
    if (!oldRows) continue;
    oldRows.forEach((oldRow) => mapping.set(oldRow, index));
    wanted.delete(next[index]);
    remaining -= 1;
  }
  return mapping;
};

const buildRange = (from: number, to: number): number[] => {
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const range: number[] = [];
  for (let index = start; index <= end; index += 1) {
    range.push(index);
  }
  return range;
};

/**
 * Manages virtualized row selection. Keeps indexes/anchors in sync with the rendered list,
 * exposes helpers for shift/meta selection, and remaps selections when the backing data changes.
 * The hook also tracks the concrete paths backing the selection so consumers can interact with
 * context menus, Quick Look, etc. without reimplementing bookkeeping.
 * `resetVersion` should bump whenever the user starts a new result-set (new query) so stale
 * selection is cleared. Live refreshes and re-sorts only change `displayedResults`; the
 * selection then follows the same files to their new rows.
 */
export const useSelection = (
  displayedResults: ResultIds,
  resetVersion: number,
  virtualListRef: RefObject<VirtualListHandle | null>,
): SelectionController => {
  const [selectedIndices, setSelectedIndices] = useState<number[]>([]);
  const [activeRowIndex, setActiveRowIndex] = useState<number | null>(null);
  const [shiftAnchorIndex, setShiftAnchorIndex] = useState<number | null>(null);
  const selectedIndicesRef = useRef<number[]>([]);
  const snapshotRef = useRef<SelectionSnapshot>({ selected: [], active: null, anchor: null });
  snapshotRef.current = {
    selected: selectedIndices,
    active: activeRowIndex,
    anchor: shiftAnchorIndex,
  };
  const marqueeBaseRef = useRef<number[]>([]);

  const handleRowSelect = useCallback(
    (rowIndex: number, options: RowSelectOptions) => {
      const { isShift, isMeta, isCtrl } = options;
      const isCmdOrCtrl = isMeta || isCtrl;

      if (isShift && shiftAnchorIndex !== null) {
        setSelectedIndices(buildRange(shiftAnchorIndex, rowIndex));
      } else if (isCmdOrCtrl) {
        setSelectedIndices((prevIndices) => {
          const isDeselecting = prevIndices.includes(rowIndex);
          const nextIndices = isDeselecting
            ? prevIndices.filter((index) => index !== rowIndex)
            : [...prevIndices, rowIndex];

          // Handle shift anchor updates
          if (isDeselecting) {
            // If deselecting, find the next closest selected item below it as the new anchor
            let newAnchor: number | null = null;
            for (let i = rowIndex + 1; i < displayedResults.length; i += 1) {
              if (nextIndices.includes(i)) {
                newAnchor = i;
                break;
              }
            }
            // If nothing below, look upward
            if (newAnchor === null) {
              for (let i = rowIndex - 1; i >= 0; i -= 1) {
                if (nextIndices.includes(i)) {
                  newAnchor = i;
                  break;
                }
              }
            }
            setShiftAnchorIndex(newAnchor);
          } else {
            // Only update anchor when adding (not removing) an item
            setShiftAnchorIndex(rowIndex);
          }

          return nextIndices;
        });
      } else {
        setSelectedIndices([rowIndex]);
        setShiftAnchorIndex(rowIndex);
      }

      setActiveRowIndex(rowIndex);
    },
    [shiftAnchorIndex, displayedResults.length],
  );

  const selectSingleRow = useCallback((rowIndex: number) => {
    setSelectedIndices([rowIndex]);
    setActiveRowIndex(rowIndex);
    setShiftAnchorIndex(rowIndex);
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIndices((prev) => (prev.length === 0 ? prev : []));
    setActiveRowIndex((prev) => (prev === null ? prev : null));
    setShiftAnchorIndex((prev) => (prev === null ? prev : null));
  }, []);

  const moveSelection = useCallback(
    (delta: 1 | -1, options?: { extend?: boolean }) => {
      if (displayedResults.length === 0) {
        return;
      }

      const fallbackIndex = delta > 0 ? -1 : displayedResults.length;
      const baseIndex = activeRowIndex ?? fallbackIndex;
      const nextIndex = Math.min(Math.max(baseIndex + delta, 0), displayedResults.length - 1);

      if (nextIndex === activeRowIndex) {
        return;
      }

      const item = virtualListRef.current?.getItem(nextIndex);
      if (!item) {
        return;
      }

      handleRowSelect(nextIndex, {
        isShift: options?.extend ?? false,
        isMeta: false,
        isCtrl: false,
      });
    },
    [activeRowIndex, displayedResults.length, handleRowSelect],
  );

  const beginMarqueeSelection = useCallback(() => {
    marqueeBaseRef.current = snapshotRef.current.selected;
  }, []);

  const updateMarqueeSelection = useCallback(
    (marquee: MarqueeRange, additive: boolean) => {
      const lastRow = displayedResults.length - 1;
      const base = additive ? marqueeBaseRef.current : [];
      if (!marquee || lastRow < 0) {
        setSelectedIndices((prev) =>
          prev.length === base.length && prev.every((value, index) => value === base[index])
            ? prev
            : base,
        );
        return;
      }
      const from = Math.max(0, Math.min(marquee.anchorRow, lastRow));
      const to = Math.max(0, Math.min(marquee.currentRow, lastRow));
      const range = buildRange(from, to);
      let next = range;
      if (base.length > 0) {
        const inRange = new Set(range);
        next = [...base.filter((row) => !inRange.has(row)), ...range];
      }
      setSelectedIndices((prev) =>
        prev.length === next.length && prev.every((value, index) => value === next[index])
          ? prev
          : next,
      );
      setActiveRowIndex(to);
      setShiftAnchorIndex(from);
    },
    [displayedResults.length],
  );

  useEffect(() => {
    selectedIndicesRef.current = selectedIndices;
  }, [selectedIndices]);

  // Follow the same files when the backing rows change without a reset (live refresh after a
  // filesystem change, or a re-sort). Files that disappeared simply drop out of the selection.
  const previousResultsRef = useRef<ResultIds>(displayedResults);
  useEffect(() => {
    const previous = previousResultsRef.current;
    previousResultsRef.current = displayedResults;
    if (previous === displayedResults) {
      return;
    }

    const { selected, active, anchor } = snapshotRef.current;
    if (selected.length === 0 && active === null && anchor === null) {
      return;
    }

    const rows = [...selected];
    if (active !== null) rows.push(active);
    if (anchor !== null) rows.push(anchor);
    const mapping = remapRows(previous, displayedResults, rows);

    const nextSelected = selected
      .map((row) => mapping.get(row))
      .filter((row): row is number => row !== undefined);
    const nextActive = active === null ? null : (mapping.get(active) ?? null);
    const nextAnchor =
      anchor === null ? null : (mapping.get(anchor) ?? nextActive ?? nextSelected[0] ?? null);

    setSelectedIndices((prev) =>
      prev.length === nextSelected.length &&
      prev.every((value, index) => value === nextSelected[index])
        ? prev
        : nextSelected,
    );
    setActiveRowIndex(nextActive);
    setShiftAnchorIndex(nextAnchor);
  }, [displayedResults]);

  useEffect(() => {
    clearSelection();
  }, [resetVersion, clearSelection]);

  // Rows outside the hydrated viewport (e.g. a shift-click or marquee range spanning thousands
  // of rows) have no cached path yet. Resolve those separately so actions such as Move to
  // Trash or Copy always operate on the full selection, not only on rows that happened to load.
  // Cache by identity without retaining a previous multi-million-row IPC buffer.
  const resultKey = useMemo(() => Symbol(), [displayedResults]);
  const [resolvedPaths, setResolvedPaths] = useState<{
    results: symbol;
    paths: Map<SlabIndex, string>;
  }>(() => ({ results: resultKey, paths: new Map() }));
  const resolveRequestRef = useRef(0);

  useEffect(() => {
    const list = virtualListRef.current;
    if (!list || selectedIndices.length === 0) {
      return;
    }
    const known = resolvedPaths.results === resultKey ? resolvedPaths.paths : null;
    const missing: SlabIndex[] = [];
    selectedIndices.forEach((row) => {
      if (list.getItem(row)) return;
      const slab = displayedResults[row];
      if (slab === undefined || known?.has(slab)) return;
      missing.push(slab);
    });
    if (missing.length === 0) {
      return;
    }

    const requestId = resolveRequestRef.current + 1;
    resolveRequestRef.current = requestId;
    const resultsAtRequest = resultKey;
    void invoke<NodeInfoResponse[]>('get_nodes_info', { results: missing, includeIcons: false })
      .then((nodes) => {
        if (resolveRequestRef.current !== requestId) return;
        setResolvedPaths((prev) => {
          const base = prev.results === resultsAtRequest ? prev.paths : new Map();
          const paths = new Map(base);
          missing.forEach((slab, index) => {
            const path = nodes[index]?.path;
            if (path) paths.set(slab, path);
          });
          return { results: resultsAtRequest, paths };
        });
      })
      .catch((error) => {
        console.error('Failed to resolve selected paths', error);
      });
  }, [displayedResults, resultKey, resolvedPaths, selectedIndices, virtualListRef]);

  const selectedPaths = useMemo(() => {
    const list = virtualListRef.current;
    if (!list) {
      return [];
    }
    const resolved = resolvedPaths.results === resultKey ? resolvedPaths.paths : null;
    const paths: string[] = [];
    selectedIndices.forEach((index) => {
      const item = list.getItem(index);
      if (item) {
        if (item.path) paths.push(item.path);
        return;
      }
      const slab = displayedResults[index];
      const path = slab === undefined ? undefined : resolved?.get(slab);
      if (path) paths.push(path);
    });
    return paths;
  }, [displayedResults, resultKey, resolvedPaths, selectedIndices, virtualListRef]);

  return {
    selectedIndices,
    selectedIndicesRef,
    activeRowIndex,
    shiftAnchorIndex,
    selectedPaths,
    handleRowSelect,
    selectSingleRow,
    clearSelection,
    moveSelection,
    beginMarqueeSelection,
    updateMarqueeSelection,
  };
};
