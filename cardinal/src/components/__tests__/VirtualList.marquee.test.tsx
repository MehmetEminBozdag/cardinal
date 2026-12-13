import React from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VirtualList } from '../VirtualList';
import type { SearchResultItem } from '../../types/search';
import type { SlabIndex } from '../../types/slab';

vi.mock('../../hooks/useDataLoader', () => ({
  useDataLoader: (results: SlabIndex[]) => ({
    cache: new Map(results.map((slab) => [slab, { path: `/file-${slab}` } as SearchResultItem])),
    ensureRangeLoaded: vi.fn(),
  }),
}));

vi.mock('../../hooks/useIconViewport', () => ({
  useIconViewport: vi.fn(),
}));

vi.mock('../Scrollbar', () => ({
  __esModule: true,
  default: () => null,
}));

const ROW_HEIGHT = 20;

const renderRow = (
  rowIndex: number,
  item: SearchResultItem | undefined,
  style: React.CSSProperties,
) => (
  <div key={rowIndex} className="row" style={style} data-testid={`row-${rowIndex}`}>
    <div className="filename-column" data-testid={`name-${rowIndex}`}>
      {item?.path}
    </div>
    <span className="path-text" data-testid={`path-${rowIndex}`}>
      dir
    </span>
  </div>
);

const renderList = (rowCount: number, callbacks = {}) => {
  const results = Array.from({ length: rowCount }, (_, index) => index as SlabIndex);
  return render(
    <VirtualList
      results={results}
      dataResultsVersion={1}
      displayedResultsVersion={1}
      rowHeight={ROW_HEIGHT}
      overscan={0}
      renderRow={renderRow}
      onScrollSync={vi.fn()}
      {...callbacks}
    />,
  );
};

describe('VirtualList marquee selection', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 200,
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      left: 0,
      right: 400,
      bottom: 200,
      width: 400,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  });

  it('selects every row the rectangle crosses and swallows the row mouseup', () => {
    const onMarqueeStart = vi.fn();
    const onMarqueeChange = vi.fn();
    const rowMouseUp = vi.fn();
    const { container, getByTestId } = renderList(8, { onMarqueeStart, onMarqueeChange });
    getByTestId('path-3').addEventListener('mouseup', rowMouseUp);

    fireEvent.mouseDown(getByTestId('path-1'), { button: 0, clientX: 200, clientY: 25 });
    fireEvent.mouseMove(window, { buttons: 1, clientX: 202, clientY: 26 });
    expect(onMarqueeStart).not.toHaveBeenCalled();

    fireEvent.mouseMove(window, { buttons: 1, clientX: 260, clientY: 75 });
    expect(onMarqueeStart).toHaveBeenCalledTimes(1);
    expect(onMarqueeChange).toHaveBeenLastCalledWith({ anchorRow: 1, currentRow: 3 }, false);
    expect(container.querySelector('.virtual-list-marquee')).not.toBeNull();

    fireEvent.mouseUp(getByTestId('path-3'), { button: 0, clientX: 260, clientY: 75 });
    expect(rowMouseUp).not.toHaveBeenCalled();
    expect(container.querySelector('.virtual-list-marquee')).toBeNull();
  });

  it('marks the gesture additive when a modifier is held', () => {
    const onMarqueeChange = vi.fn();
    const { getByTestId } = renderList(8, { onMarqueeChange });

    fireEvent.mouseDown(getByTestId('path-4'), {
      button: 0,
      clientX: 200,
      clientY: 95,
      metaKey: true,
    });
    fireEvent.mouseMove(window, { buttons: 1, clientX: 200, clientY: 30 });

    expect(onMarqueeChange).toHaveBeenLastCalledWith({ anchorRow: 4, currentRow: 1 }, true);
  });

  it('leaves presses on the filename cell to native file dragging', () => {
    const onMarqueeStart = vi.fn();
    const { getByTestId } = renderList(8, { onMarqueeStart });

    fireEvent.mouseDown(getByTestId('name-2'), { button: 0, clientX: 20, clientY: 45 });
    fireEvent.mouseMove(window, { buttons: 1, clientX: 80, clientY: 120 });

    expect(onMarqueeStart).not.toHaveBeenCalled();
  });

  it('clears on a background press and reports an empty range below the last row', () => {
    const onBackgroundMouseDown = vi.fn();
    const onMarqueeChange = vi.fn();
    const { container } = renderList(3, { onBackgroundMouseDown, onMarqueeChange });
    const viewport = container.querySelector('.virtual-list-viewport') as HTMLElement;

    fireEvent.mouseDown(viewport, { button: 0, clientX: 100, clientY: 150 });
    expect(onBackgroundMouseDown).toHaveBeenCalledTimes(1);

    fireEvent.mouseMove(window, { buttons: 1, clientX: 140, clientY: 120 });
    expect(onMarqueeChange).toHaveBeenLastCalledWith(null, false);

    fireEvent.mouseMove(window, { buttons: 1, clientX: 140, clientY: 30 });
    expect(onMarqueeChange).toHaveBeenLastCalledWith({ anchorRow: 2, currentRow: 1 }, false);

    act(() => {
      fireEvent.mouseUp(window, { button: 0 });
    });
  });
});
