import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, RefObject } from 'react';

export type MarqueeRange = { anchorRow: number; currentRow: number } | null;

export type MarqueeCallbacks = {
  // Called once when the pointer has moved far enough for the press to become a marquee.
  onMarqueeStart?: () => void;
  // `null` means the rectangle currently covers no rows (e.g. empty space below the list).
  onMarqueeChange?: (range: MarqueeRange, additive: boolean) => void;
  // Plain press on the empty area below the last row.
  onBackgroundMouseDown?: () => void;
};

export type MarqueeRect = { left: number; top: number; width: number; height: number };

type UseMarqueeSelectionArgs = MarqueeCallbacks & {
  containerRef: RefObject<HTMLElement | null>;
  rowHeight: number;
  rowCount: number;
  scrollTop: number;
  scrollBy: (delta: number) => void;
};

type DragState = {
  // Press position: x relative to the container, y in list-content coordinates.
  startX: number;
  startContentY: number;
  pointerX: number;
  pointerY: number;
  additive: boolean;
  active: boolean;
};

// Pixels the pointer must travel before a press turns into a rubber-band selection, so a
// plain click keeps its normal row-selection behaviour.
export const MARQUEE_ACTIVATION_DISTANCE = 4;
const AUTOSCROLL_MAX_STEP_ROWS = 3;

// Elements that keep their own press semantics: the filename cell starts a native file drag,
// and the scrollbar scrolls.
const MARQUEE_EXCLUDED_SELECTOR = '.filename-column, .virtual-scrollbar';

/**
 * Finder-style rubber-band selection for a virtualized list. All geometry is computed in
 * list-content coordinates (`clientY - containerTop + scrollTop`), so rows that are scrolled
 * out of view, or never rendered, are still covered by the rectangle. Dragging past the top
 * or bottom edge auto-scrolls.
 */
export function useMarqueeSelection({
  containerRef,
  rowHeight,
  rowCount,
  scrollTop,
  scrollBy,
  onMarqueeStart,
  onMarqueeChange,
  onBackgroundMouseDown,
}: UseMarqueeSelectionArgs) {
  const [rect, setRect] = useState<MarqueeRect | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const frameRef = useRef<number | null>(null);
  const latest = useRef({
    rowHeight,
    rowCount,
    scrollTop,
    scrollBy,
    onMarqueeStart,
    onMarqueeChange,
  });
  latest.current = { rowHeight, rowCount, scrollTop, scrollBy, onMarqueeStart, onMarqueeChange };

  const update = useCallback(() => {
    const drag = dragRef.current;
    const container = containerRef.current;
    if (!drag || !drag.active || !container) return;
    const bounds = container.getBoundingClientRect();
    const { rowHeight: height, rowCount: count, scrollTop: top } = latest.current;

    const currentContentY = drag.pointerY - bounds.top + top;
    const minY = Math.max(0, Math.min(drag.startContentY, currentContentY));
    const maxY = Math.max(drag.startContentY, currentContentY);
    const totalHeight = count * height;
    const pointerX = drag.pointerX - bounds.left;

    const visibleTop = Math.max(0, minY - top);
    const visibleBottom = Math.min(bounds.height, maxY - top);
    setRect({
      left: Math.max(0, Math.min(drag.startX, pointerX)),
      top: visibleTop,
      width: Math.abs(pointerX - drag.startX),
      height: Math.max(0, visibleBottom - visibleTop),
    });

    if (count === 0 || minY >= totalHeight || maxY < 0) {
      latest.current.onMarqueeChange?.(null, drag.additive);
      return;
    }
    const lastRow = count - 1;
    const toRow = (y: number) => Math.max(0, Math.min(lastRow, Math.floor(y / height)));
    latest.current.onMarqueeChange?.(
      { anchorRow: toRow(drag.startContentY), currentRow: toRow(currentContentY) },
      drag.additive,
    );
  }, [containerRef]);

  const stopAutoscroll = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  }, []);

  const autoscroll = useCallback(() => {
    frameRef.current = null;
    const drag = dragRef.current;
    const container = containerRef.current;
    if (!drag || !drag.active || !container) return;
    const bounds = container.getBoundingClientRect();
    let overshoot = 0;
    if (drag.pointerY < bounds.top) overshoot = drag.pointerY - bounds.top;
    else if (drag.pointerY > bounds.bottom) overshoot = drag.pointerY - bounds.bottom;
    if (overshoot === 0) return;
    const maxStep = latest.current.rowHeight * AUTOSCROLL_MAX_STEP_ROWS;
    const step = Math.max(-maxStep, Math.min(maxStep, overshoot / 2));
    latest.current.scrollBy(step);
    frameRef.current = requestAnimationFrame(autoscroll);
  }, [containerRef]);

  const finish = useCallback(() => {
    dragRef.current = null;
    stopAutoscroll();
    setRect(null);
  }, [stopAutoscroll]);

  const handleMouseMove = useCallback(
    (event: MouseEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      if ((event.buttons & 1) === 0) {
        // The button was released outside the window; end the gesture.
        finish();
        return;
      }
      drag.pointerX = event.clientX;
      drag.pointerY = event.clientY;
      if (!drag.active) {
        const container = containerRef.current;
        if (!container) return;
        const bounds = container.getBoundingClientRect();
        const startClientY = drag.startContentY - latest.current.scrollTop + bounds.top;
        const startClientX = drag.startX + bounds.left;
        const distance = Math.hypot(event.clientX - startClientX, event.clientY - startClientY);
        if (distance < MARQUEE_ACTIVATION_DISTANCE) return;
        drag.active = true;
        latest.current.onMarqueeStart?.();
      }
      update();
      if (frameRef.current === null) {
        frameRef.current = requestAnimationFrame(autoscroll);
      }
    },
    [autoscroll, containerRef, finish, update],
  );

  const handleMouseUp = useCallback(
    (event: MouseEvent) => {
      const drag = dragRef.current;
      if (!drag || event.button !== 0) return;
      if (drag.active) {
        // Keep the row under the pointer from collapsing the marquee result to one row.
        event.stopPropagation();
      }
      finish();
    },
    [finish],
  );

  useEffect(() => {
    window.addEventListener('mousemove', handleMouseMove);
    // Capture phase so we run before the row's own mouseup handler.
    window.addEventListener('mouseup', handleMouseUp, true);
    window.addEventListener('blur', finish);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp, true);
      window.removeEventListener('blur', finish);
      stopAutoscroll();
    };
  }, [finish, handleMouseMove, handleMouseUp, stopAutoscroll]);

  // Wheel or autoscroll moves content under a stationary pointer; keep the selection in sync.
  useEffect(() => {
    update();
  }, [scrollTop, update]);

  const onMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      const container = containerRef.current;
      if (!container) return;
      const target = event.target as Element | null;
      if (target?.closest?.(MARQUEE_EXCLUDED_SELECTOR)) return;

      const bounds = container.getBoundingClientRect();
      const contentY = event.clientY - bounds.top + latest.current.scrollTop;
      const additive = event.shiftKey || event.metaKey || event.ctrlKey;
      const onBackground = contentY >= latest.current.rowCount * latest.current.rowHeight;
      if (onBackground && !additive) {
        onBackgroundMouseDown?.();
      }

      dragRef.current = {
        startX: event.clientX - bounds.left,
        startContentY: contentY,
        pointerX: event.clientX,
        pointerY: event.clientY,
        additive,
        active: false,
      };
    },
    [containerRef, onBackgroundMouseDown],
  );

  return { onMouseDown, marqueeRect: rect };
}
