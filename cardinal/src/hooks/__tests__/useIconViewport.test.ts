import { act, renderHook } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { decodeIndices } from '../../utils/searchResponse';
import { useIconViewport } from '../useIconViewport';
import type { DataLoaderCache } from '../useDataLoader';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('refreshes unchanged ranges after sorting and reuses only icons still in the cache', () => {
  vi.useFakeTimers();
  const results = decodeIndices(new Uint32Array([11, 12, 13]).buffer);
  const cache: DataLoaderCache = new Map([[results[1], { path: '/a', icon: 'type' }]]);
  const { rerender, unmount } = renderHook(
    ({ version, cache }) =>
      useIconViewport({ results, resultsVersion: version, start: 0, end: 1, cache }),
    { initialProps: { version: 1, cache } },
  );
  act(() => vi.advanceTimersToNextFrame());
  expect(invoke).toHaveBeenLastCalledWith('update_icon_viewport', {
    viewport: [11, 12],
    cached: [12],
  });
  rerender({ version: 2, cache: new Map() });
  act(() => vi.advanceTimersToNextFrame());
  expect(invoke).toHaveBeenLastCalledWith('update_icon_viewport', {
    viewport: [11, 12],
    cached: [],
  });
  unmount();
  expect(invoke).toHaveBeenLastCalledWith('update_icon_viewport', { viewport: [], cached: [] });
});
