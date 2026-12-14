import React, { memo, useCallback, DragEvent, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react';
import { MiddleEllipsisHighlight } from './MiddleEllipsisHighlight';
import { formatTimestamp } from '../utils/format';
import type { SearchResultItem } from '../types/search';
import { startNativeFileDrag } from '../utils/drag';
import { splitPath } from '../utils/path';
import { hasModifierKey } from '../utils/keyboard';
import { formatBytes } from '../utils/folderSize';
import { useTranslation } from 'react-i18next';
import { useUserSettings } from '../utils/userSettings';
import { formatScanTime } from './StatusBar';

type FileRowProps = {
  item: SearchResultItem;
  rowIndex: number;
  style?: CSSProperties;
  onContextMenu?: (event: ReactMouseEvent<HTMLDivElement>, path: string, rowIndex: number) => void;
  onOpen?: (path: string) => void;
  onSelect: (
    rowIndex: number,
    options: { isShift: boolean; isMeta: boolean; isCtrl: boolean },
  ) => void;
  isSelected?: boolean;
  selectedPathsForDrag?: string[];
  caseInsensitive?: boolean;
  highlightTerms?: readonly string[];
};

export const FileRow = memo(function FileRow({
  item,
  rowIndex,
  style,
  onContextMenu,
  onOpen,
  onSelect,
  isSelected = false,
  selectedPathsForDrag = [],
  caseInsensitive,
  highlightTerms,
}: FileRowProps): React.JSX.Element {
  const pendingSelectRef = useRef<{
    isShift: boolean;
    isMeta: boolean;
    isCtrl: boolean;
  } | null>(null);

  const path = item.path;
  const pathParts = splitPath(path);
  const filename = path === '/' ? '' : pathParts.name;
  const directoryPath = pathParts.directory;

  const metadata = item.metadata;
  const mtimeSec = metadata?.mtime ?? item.mtime;
  const ctimeSec = metadata?.ctime ?? item.ctime;
  const { t, i18n } = useTranslation();
  // formatBytes reads the unit setting itself; subscribing to it re-renders rows on change.
  const { folderSizesInSearch, fadeCloudItems, sizeUnits } = useUserSettings();
  void sizeUnits;
  const sizeBytes = metadata?.size ?? item.size;
  const isDirectory = metadata?.type === 1;
  const folderSize = isDirectory && folderSizesInSearch ? item.folderSize : undefined;
  const sizeText = isDirectory
    ? folderSize
      ? formatBytes(folderSize.size, i18n.language)
      : null
    : sizeBytes == null || !Number.isFinite(sizeBytes)
      ? null
      : formatBytes(sizeBytes, i18n.language);
  // WKWebView does not reliably show `title` hints here, so the row draws its own. Opening
  // it renders the row again, which also brings "… ago" up to date.
  const [sizeHintStyle, setSizeHintStyle] = useState<CSSProperties | null>(null);
  const showSizeHint = (event: ReactMouseEvent<HTMLElement>) => {
    const cell = event.currentTarget.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - cell.right);
    setSizeHintStyle(
      cell.bottom > window.innerHeight * 0.75
        ? { right, bottom: window.innerHeight - cell.top + 4 }
        : { right, top: cell.bottom + 4 },
    );
  };
  const hideSizeHint = () => setSizeHintStyle(null);
  const sizeTitle = folderSize
    ? [
        t('files.folderSize.lastScan', {
          time: formatScanTime(folderSize.measuredAt, Date.now(), i18n.language, t),
        }),
        folderSize.stale ? t('files.folderSize.stale') : t('files.folderSize.fresh'),
        folderSize.incomplete ? t('files.folderSize.incomplete') : null,
      ]
        .filter(Boolean)
        .join('\n')
    : undefined;
  const cloudHint = item.cloud ? t(`files.cloud.${item.cloud}`) : null;
  const mtimeText = formatTimestamp(mtimeSec);
  const ctimeText = formatTimestamp(ctimeSec);

  const handleContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (onContextMenu) {
      onContextMenu(e, path, rowIndex);
    }
  };

  const handleMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) {
      return;
    }

    const options = {
      isShift: e.shiftKey,
      isMeta: e.metaKey,
      isCtrl: e.ctrlKey,
    };

    if (!isSelected || hasModifierKey(e, { includeAlt: false })) {
      onSelect(rowIndex, options);
      pendingSelectRef.current = null;
      return;
    }

    pendingSelectRef.current = options;
  };

  const handleMouseUp = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) {
      return;
    }

    const pending = pendingSelectRef.current;
    if (!pending) {
      return;
    }

    pendingSelectRef.current = null;
    onSelect(rowIndex, pending);
  };

  const handleDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (path && onOpen) {
      onOpen(path);
    }
  };

  const handleDragStart = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!path) {
        return;
      }

      pendingSelectRef.current = null;

      const dataTransfer = e.dataTransfer;
      if (!dataTransfer) {
        return;
      }

      const isDraggingSelected = isSelected && selectedPathsForDrag.length > 0;
      const pathsToDrag = isDraggingSelected ? selectedPathsForDrag : [path];

      dataTransfer.effectAllowed = 'copy';
      dataTransfer.setData('text/plain', pathsToDrag.join('\n'));
      void startNativeFileDrag({ paths: pathsToDrag, icon: item.icon });
    },
    [isSelected, item.icon, path, selectedPathsForDrag],
  );

  const rowClassName = [
    'row',
    'columns',
    rowIndex % 2 === 0 ? 'row-even' : 'row-odd',
    isSelected ? 'row-selected' : '',
    item.cloud && fadeCloudItems ? `row-cloud row-cloud-${item.cloud}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      style={style}
      className={rowClassName}
      data-row-path={path}
      onContextMenu={handleContextMenu}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onDoubleClick={handleDoubleClick}
      aria-selected={isSelected}
      title={cloudHint ? `${path}\n${cloudHint}` : path}
    >
      {/* Like Finder's list view: dragging the name/icon moves files out of the app, while a
          drag that starts on the other columns draws a selection rectangle. */}
      <div className="filename-column" draggable={true} onDragStart={handleDragStart}>
        {item.icon ? (
          <img src={item.icon} alt="icon" className="file-icon" />
        ) : (
          <span className="file-icon file-icon-placeholder" aria-hidden="true" />
        )}
        <MiddleEllipsisHighlight
          className="filename-text"
          text={filename}
          highlightTerms={highlightTerms}
          caseInsensitive={caseInsensitive}
        />
      </div>
      {/* Directory column renders the parent path (the filename column already shows the leaf). */}
      <span className="path-text" title={directoryPath}>
        {directoryPath}
      </span>
      <span
        className={`size-text ${!sizeText ? 'muted' : ''}`}
        onMouseEnter={folderSize ? showSizeHint : undefined}
        onMouseLeave={hideSizeHint}
        onWheel={hideSizeHint}
      >
        {folderSize?.stale ? (
          <span className="size-stale" role="img" aria-label={sizeTitle}>
            ⏳{' '}
          </span>
        ) : null}
        {sizeText || '—'}
        {sizeHintStyle && sizeTitle
          ? createPortal(
              <div className="size-hint" role="tooltip" style={sizeHintStyle}>
                {sizeTitle}
              </div>,
              document.body,
            )
          : null}
      </span>
      <span className={`mtime-text ${!mtimeText ? 'muted' : ''}`}>{mtimeText || '—'}</span>
      <span className={`ctime-text ${!ctimeText ? 'muted' : ''}`}>{ctimeText || '—'}</span>
    </div>
  );
});

FileRow.displayName = 'FileRow';
