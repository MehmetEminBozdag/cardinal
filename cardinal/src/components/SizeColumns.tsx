import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '../utils/folderSize';

export type ColumnNode = {
  name: string;
  path: string;
  kind: 'dir' | 'file' | 'small';
  size: number;
  logicalSize: number;
  fileCount: number;
  unreadable: boolean;
  cloudOnly: boolean;
  grouped: number;
  children?: ColumnNode[];
};

type Props = {
  path: string;
  /** Bumps when the size tree changed; the view refetches. */
  version: number;
  selectedPath: string | null;
  onSelect: (path: string) => void;
  onOpenFolder: (path: string) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>, node: ColumnNode) => void;
};

type Box = { node: ColumnNode; x: number; y: number; w: number; h: number; depth: number };

export const COLUMN_WIDTH = 220;
const DEPTH = 10;
const MIN_ZOOM = 1;
const MAX_ZOOM = 5000;
// Items thinner than this many pixels are drawn as part of a group, not on their own.
const MIN_BOX_PX = 2;

const COLORS = {
  dir: ['#a9b23b', '#707a26'],
  file: ['#4f8fd6', '#2f6aa8'],
  small: ['#c7743a', '#9a5226'],
  cloud: ['#8a8f99', '#626772'],
} as const;

/** Vertical position and height of each node, in content pixels (before scrolling). */
export function layoutColumns(root: ColumnNode, contentHeight: number): Box[] {
  const boxes: Box[] = [];
  const total = Math.max(root.size, 1);
  const visit = (node: ColumnNode, depth: number, y: number) => {
    const h = (node.size / total) * contentHeight;
    boxes.push({ node, x: depth * COLUMN_WIDTH, y, w: COLUMN_WIDTH, h, depth });
    let offset = y;
    node.children?.forEach((child) => {
      visit(child, depth + 1, offset);
      offset += (child.size / total) * contentHeight;
    });
  };
  visit(root, 0, 0);
  return boxes;
}

/** Zoom around a fixed point: the content under `anchor` (view px) stays under it. */
export function zoomAround(
  scrollY: number,
  zoom: number,
  nextZoom: number,
  anchor: number,
): number {
  const contentY = (scrollY + anchor) / zoom;
  return contentY * nextZoom - anchor;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * X-plore style disk map: the folder on the left, its contents in the next column, theirs in
 * the next, each box as tall as the space it takes. The wheel zooms (more detail appears as
 * boxes get taller), horizontal scrolling pans sideways, the middle button drags.
 */
export function SizeColumns({
  path,
  version,
  selectedPath,
  onSelect,
  onOpenFolder,
  onContextMenu,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [viewport, setViewport] = useState({ width: 800, height: 500 });
  const [zoom, setZoom] = useState(1);
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const [tree, setTree] = useState<ColumnNode | null>(null);
  const [requestedZoom, setRequestedZoom] = useState(1);
  const dragRef = useRef<{ x: number; y: number; scrollX: number; scrollY: number } | null>(null);

  // Reset the camera when another folder is shown.
  useEffect(() => {
    setZoom(1);
    setRequestedZoom(1);
    setScroll({ x: 0, y: 0 });
  }, [path]);

  // Fetch more detail once zooming has settled.
  useEffect(() => {
    const timer = window.setTimeout(() => setRequestedZoom(zoom), 200);
    return () => window.clearTimeout(timer);
  }, [zoom]);

  useEffect(() => {
    let cancelled = false;
    const height = Math.max(viewport.height, 100) * requestedZoom;
    invoke<{ size: number } | null>('get_size_tree', { path, depth: 0, minSize: 0, maxNodes: 1 })
      .then((root) => {
        if (cancelled || !root) return null;
        const minSize = Math.floor((root.size / height) * MIN_BOX_PX);
        return invoke<ColumnNode | null>('get_size_tree', {
          path,
          depth: DEPTH,
          minSize,
          maxNodes: 20_000,
        });
      })
      .then((next) => {
        if (!cancelled && next) setTree(next);
      })
      .catch((error) => console.error('Failed to load column view', error));
    return () => {
      cancelled = true;
    };
  }, [path, version, requestedZoom, viewport.height]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      setViewport({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const contentHeight = viewport.height * zoom;
  const boxes = useMemo(
    () => (tree ? layoutColumns(tree, contentHeight) : []),
    [tree, contentHeight],
  );
  const contentWidth = boxes.reduce((max, box) => Math.max(max, box.x + box.w), 0);

  const clampScroll = useCallback(
    (next: { x: number; y: number }, nextZoom = zoom) => ({
      x: clamp(next.x, 0, Math.max(0, contentWidth - viewport.width)),
      y: clamp(next.y, 0, Math.max(0, viewport.height * nextZoom - viewport.height)),
    }),
    [contentWidth, viewport.height, viewport.width, zoom],
  );

  // Draw.
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext?.('2d');
    if (!canvas || !context) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(viewport.width * ratio);
    canvas.height = Math.round(viewport.height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, viewport.width, viewport.height);
    context.font = '12px -apple-system, BlinkMacSystemFont, sans-serif';
    context.textBaseline = 'top';
    boxes.forEach((box) => {
      const x = box.x - scroll.x;
      const y = box.y - scroll.y;
      if (x + box.w < 0 || x > viewport.width || y + box.h < 0 || y > viewport.height) return;
      const palette = box.node.cloudOnly ? COLORS.cloud : COLORS[box.node.kind];
      const gradient = context.createLinearGradient(x, 0, x + box.w, 0);
      gradient.addColorStop(0, palette[0]);
      gradient.addColorStop(1, palette[1]);
      context.fillStyle = gradient;
      context.fillRect(x, y, box.w - 1, Math.max(box.h - (box.h > 3 ? 1 : 0), 0.5));
      if (box.node.path === selectedPath && box.node.kind !== 'small') {
        context.strokeStyle = '#ffffff';
        context.lineWidth = 2;
        context.strokeRect(x + 1, y + 1, box.w - 3, Math.max(box.h - 3, 1));
      }
      if (box.h < 14) return;
      const label =
        box.node.kind === 'small'
          ? `… ${t('sizes.columns.items', { count: box.node.grouped })}`
          : box.depth === 0
            ? box.node.name.split('/').filter(Boolean).pop() || '/'
            : box.node.name;
      const size = formatBytes(box.node.size, i18n.language);
      // Keep the label on screen while the top of a tall box is scrolled away.
      const textY = clamp(y + 3, 3, y + box.h - (box.h >= 30 ? 28 : 15));
      context.fillStyle = '#ffffff';
      context.shadowColor = 'rgba(0,0,0,0.6)';
      context.shadowBlur = 2;
      const fit = (text: string) => {
        let value = text;
        while (value.length > 1 && context.measureText(value).width > box.w - 10) {
          value = `${value.slice(0, -2)}…`;
        }
        return value;
      };
      context.fillText(fit(label), x + 5, textY);
      if (box.h >= 30) context.fillText(fit(size), x + 5, textY + 14);
      context.shadowBlur = 0;
    });
  }, [boxes, i18n.language, scroll, selectedPath, t, viewport]);

  const hit = useCallback(
    (event: { clientX: number; clientY: number }): Box | null => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return null;
      const x = event.clientX - rect.left + scroll.x;
      const y = event.clientY - rect.top + scroll.y;
      for (let index = boxes.length - 1; index >= 0; index -= 1) {
        const box = boxes[index];
        if (x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h) return box;
      }
      return null;
    },
    [boxes, scroll],
  );

  const handleWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      const horizontal = event.shiftKey ? event.deltaY : event.deltaX;
      if (Math.abs(horizontal) > Math.abs(event.shiftKey ? 0 : event.deltaY)) {
        setScroll((current) => clampScroll({ x: current.x + horizontal, y: current.y }));
        return;
      }
      const rect = canvasRef.current?.getBoundingClientRect();
      const anchor = rect ? event.clientY - rect.top : 0;
      const nextZoom = clamp(zoom * Math.exp(-event.deltaY * 0.002), MIN_ZOOM, MAX_ZOOM);
      if (nextZoom === zoom) return;
      setScroll((current) =>
        clampScroll({ x: current.x, y: zoomAround(current.y, zoom, nextZoom, anchor) }, nextZoom),
      );
      setZoom(nextZoom);
    },
    [clampScroll, zoom],
  );

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button === 1) {
        event.preventDefault();
        dragRef.current = {
          x: event.clientX,
          y: event.clientY,
          scrollX: scroll.x,
          scrollY: scroll.y,
        };
        return;
      }
      if (event.button === 0) {
        const box = hit(event);
        if (box && box.node.kind !== 'small') onSelect(box.node.path);
      }
    },
    [hit, onSelect, scroll],
  );

  useEffect(() => {
    const move = (event: MouseEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      setScroll(
        clampScroll({
          x: drag.scrollX - (event.clientX - drag.x),
          y: drag.scrollY - (event.clientY - drag.y),
        }),
      );
    };
    const up = (event: MouseEvent) => {
      if (event.button === 1) dragRef.current = null;
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
  }, [clampScroll]);

  return (
    <div
      ref={containerRef}
      className="size-columns"
      onWheel={handleWheel}
      onMouseDown={handleMouseDown}
      onDoubleClick={(event) => {
        const box = hit(event);
        if (box && box.node.kind === 'dir' && box.depth > 0) onOpenFolder(box.node.path);
      }}
      onContextMenu={(event) => {
        const box = hit(event);
        if (box && box.node.kind !== 'small') {
          onSelect(box.node.path);
          onContextMenu(event, box.node);
        } else {
          event.preventDefault();
        }
      }}
      role="img"
      aria-label={t('sizes.columns.label')}
    >
      <canvas ref={canvasRef} style={{ width: viewport.width, height: viewport.height }} />
      <div className="size-columns__hint">{t('sizes.columns.hint')}</div>
    </div>
  );
}
