import { useCallback } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Menu } from '@tauri-apps/api/menu';
import type {
  MenuItemOptions,
  PredefinedMenuItemOptions,
  SubmenuOptions,
} from '@tauri-apps/api/menu';
import { useTranslation } from 'react-i18next';
import { openResultPath } from '../utils/openResultPath';
import { splitPath } from '../utils/path';
import { alertNative } from '../utils/nativeConfirm';
import { isCloudPath } from '../utils/cloud';
import { useFileDeletion } from './useFileDeletion';
import type { FileOperationUpdate } from './useFileDeletion';

export type ContextMenuEntry = MenuItemOptions | SubmenuOptions | PredefinedMenuItemOptions;

type OpenWithApp = { name: string; path: string; isDefault: boolean };
type EvictReport = { evicted: number; failed: { path: string; error: string }[] };

// The Open With list is fetched before the menu opens; never let it hold the menu up.
const OPEN_WITH_TIMEOUT_MS = 400;

// Menu item IDs are shared by files, events and sizes. Never replace their
// handlers while another view is preparing or tracking a native menu.
let menuActive = false;

async function showMenu(build: () => ContextMenuEntry[] | Promise<ContextMenuEntry[]>) {
  if (menuActive) return;
  menuActive = true;
  try {
    const items = await build();
    if (!items.length) return;
    // Tauri keeps a callback channel per menu ID beyond the resource lifetime.
    const menu = await Menu.new({ id: 'context_menu.popup', items });
    // The native command consumes this resource and releases it upon dismissal.
    await invoke('popup_context_menu', { rid: menu.rid });
  } catch (error) {
    console.error('Failed to show context menu', error);
  } finally {
    menuActive = false;
  }
}

type UseContextMenuResult = {
  /** `extraItems` are shown first (e.g. the size view's "Rescan folder"). */
  showContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    targetPaths: string[],
    extraItems?: ContextMenuEntry[],
  ) => void;
  showHeaderContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
};

export type { FileOperationUpdate } from './useFileDeletion';

export function useContextMenu(
  autoFitColumns: (() => void) | null = null,
  onQuickLookRequest?: () => void | Promise<void>,
  onFileOperation?: (operation: FileOperationUpdate) => void,
): UseContextMenuResult {
  const { t } = useTranslation();
  const { moveToTrash } = useFileDeletion(onFileOperation);
  const writeClipboard = useCallback((text: string) => {
    if (!navigator?.clipboard?.writeText) {
      return;
    }
    void navigator.clipboard.writeText(text);
  }, []);

  const loadOpenWithApps = useCallback(async (path: string): Promise<OpenWithApp[]> => {
    try {
      const timeout = new Promise<OpenWithApp[]>((resolve) =>
        window.setTimeout(() => resolve([]), OPEN_WITH_TIMEOUT_MS),
      );
      const apps = invoke<OpenWithApp[]>('list_open_with_apps', { path }).then((list) =>
        Array.isArray(list) ? list : [],
      );
      return await Promise.race([apps, timeout]);
    } catch (error) {
      console.error('Failed to list Open With apps', error);
      return [];
    }
  }, []);

  const removeDownloads = useCallback(
    (paths: string[]) => {
      void invoke<EvictReport>('evict_local_copies', { paths })
        .then((report) => {
          if (report.failed.length > 0) {
            console.error('Some downloads could not be removed', report.failed);
            void alertNative(
              t('contextMenu.removeDownloadFailed', { count: report.failed.length }),
              t('dialog.ok'),
              report.failed
                .slice(0, 5)
                .map((failure) => `${failure.path}\n${failure.error}`)
                .join('\n\n'),
            );
          }
        })
        .catch((error) => {
          console.error('Failed to remove downloads', error);
          void alertNative(
            t('contextMenu.removeDownloadFailed', { count: paths.length }),
            t('dialog.ok'),
            String(error),
          );
        });
    },
    [t],
  );

  const buildFileMenuItems = useCallback(
    (targetPathsInput: string[], openWithApps: OpenWithApp[] = []): ContextMenuEntry[] => {
      const targetPaths = targetPathsInput.filter(Boolean);
      if (targetPaths.length === 0) {
        return [];
      }
      const copyLabel =
        targetPaths.length > 1 ? t('contextMenu.copyFiles') : t('contextMenu.copyFile');
      const copyFilenameLabel =
        targetPaths.length > 1 ? t('contextMenu.copyFilenames') : t('contextMenu.copyFilename');
      const copyPathLabel =
        targetPaths.length > 1 ? t('contextMenu.copyPaths') : t('contextMenu.copyPath');
      const items: ContextMenuEntry[] = [
        {
          id: 'context_menu.open_item',
          text: t('contextMenu.openItem'),
          accelerator: 'Cmd+O',
          action: () => {
            targetPaths.forEach((itemPath) => openResultPath(itemPath));
          },
        },
        {
          id: 'context_menu.open_in_finder',
          text: t('contextMenu.revealInFinder'),
          accelerator: 'Cmd+R',
          action: () => {
            targetPaths.forEach((itemPath) => {
              void invoke('open_in_finder', { path: itemPath });
            });
          },
        },
        {
          id: 'context_menu.copy_filename',
          text: copyFilenameLabel,
          action: () => {
            const filenames = targetPaths
              .map((itemPath) => splitPath(itemPath).name || itemPath)
              .join(' ');
            writeClipboard(filenames);
          },
        },
        {
          id: 'context_menu.copy_paths',
          text: copyPathLabel,
          accelerator: 'Cmd+Shift+C',
          action: () => {
            writeClipboard(targetPaths.join('\n'));
          },
        },
        {
          id: 'context_menu.copy_files',
          text: copyLabel,
          accelerator: 'Cmd+C',
          action: () => {
            void invoke('copy_files_to_clipboard', { paths: targetPaths }).catch((error) => {
              console.error('Failed to copy files to clipboard', error);
            });
          },
        },
      ];

      if (openWithApps.length > 0) {
        items.splice(1, 0, {
          id: 'context_menu.open_with',
          text: t('contextMenu.openWith'),
          items: openWithApps.map((app, index) => ({
            id: `context_menu.open_with.${index}`,
            text: app.isDefault ? t('contextMenu.openWithDefault', { name: app.name }) : app.name,
            action: () => {
              void invoke('open_with', { paths: targetPaths, appPath: app.path }).catch((error) =>
                console.error('Failed to open with app', error),
              );
            },
          })),
        });
      }

      if (onQuickLookRequest) {
        items.push({
          id: 'context_menu.quicklook',
          text: t('contextMenu.quickLook'),
          accelerator: 'Space',
          action: () => {
            void onQuickLookRequest();
          },
        });
      }

      // Cloud items (Google Drive, iCloud Drive, …): trashing removes them from the cloud as
      // well, so say so, and offer to drop only the local copy instead.
      const allCloud = targetPaths.every(isCloudPath);
      if (allCloud) {
        items.push({
          id: 'context_menu.remove_download',
          text: t('contextMenu.removeDownload'),
          action: () => removeDownloads(targetPaths),
        });
      }
      items.push({
        id: 'context_menu.move_to_trash',
        text: allCloud
          ? t('contextMenu.trashCloud', { count: targetPaths.length })
          : t('contextMenu.moveToTrash', { count: targetPaths.length }),
        accelerator: 'Cmd+Backspace',
        action: () => {
          // Let the native menu close before the confirmation alert opens.
          window.setTimeout(() => {
            void moveToTrash(targetPaths);
          }, 0);
        },
      });
      // "Delete Immediately" (Cmd+Option+Backspace) is intentionally keyboard-only, as in
      // Finder, so it is not offered here.

      return items;
    },
    [moveToTrash, onQuickLookRequest, removeDownloads, t, writeClipboard],
  );

  const buildHeaderMenuItems = useCallback((): ContextMenuEntry[] => {
    if (!autoFitColumns) {
      return [];
    }

    return [
      {
        id: 'context_menu.reset_column_widths',
        text: t('contextMenu.resetColumnWidths'),
        action: () => {
          autoFitColumns();
        },
      },
    ];
  }, [autoFitColumns, t]);

  const showContextMenu = useCallback(
    (
      event: ReactMouseEvent<HTMLElement>,
      targetPaths: string[],
      extraItems: ContextMenuEntry[] = [],
    ) => {
      event.preventDefault();
      event.stopPropagation();
      void showMenu(async () => {
        const paths = targetPaths.filter(Boolean);
        const apps = paths.length > 0 ? await loadOpenWithApps(paths[0]) : [];
        const fileItems = buildFileMenuItems(paths, apps);
        const separator: ContextMenuEntry[] =
          extraItems.length > 0 && fileItems.length > 0 ? [{ item: 'Separator' }] : [];
        return [...extraItems, ...separator, ...fileItems];
      });
    },
    [buildFileMenuItems, loadOpenWithApps],
  );

  const showHeaderContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      void showMenu(buildHeaderMenuItems);
    },
    [buildHeaderMenuItems],
  );

  return {
    showContextMenu,
    showHeaderContextMenu,
  };
}
