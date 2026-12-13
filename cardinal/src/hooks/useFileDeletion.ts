import { useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { alertNative, confirmNative } from '../utils/nativeConfirm';
import { isCloudPath } from '../utils/cloud';

export type FileOperationKind = 'trash' | 'delete';

export type FileOperationUpdate = {
  id: string;
  kind: FileOperationKind;
  state: 'running' | 'completed' | 'failed';
  itemCount: number;
};

type FileDeletionActions = {
  // Finder's "Move to Trash" (Cmd+Backspace).
  moveToTrash: (paths: string[]) => Promise<void>;
  // Finder's "Delete Immediately" (Cmd+Option+Backspace): bypasses the Trash.
  deleteImmediately: (paths: string[]) => Promise<void>;
};

const OPERATIONS = {
  trash: {
    command: 'move_to_trash',
    confirmKey: 'contextMenu.confirmTrash',
    // Trashing a cloud item also removes it from the cloud (the provider keeps it in its own
    // trash); the confirmation must say so.
    cloudConfirmKey: 'contextMenu.confirmTrashCloud',
    confirmLabelKey: 'dialog.moveToTrash',
    failedKey: 'contextMenu.trashFailed',
    logMessage: 'Failed to move files to Trash',
  },
  delete: {
    command: 'delete_permanently',
    confirmKey: 'contextMenu.confirmDelete',
    cloudConfirmKey: 'contextMenu.confirmDeleteCloud',
    confirmLabelKey: 'dialog.deleteImmediately',
    failedKey: 'contextMenu.deleteFailed',
    logMessage: 'Failed to delete files',
  },
} as const;

/**
 * Confirmed, logged file removal shared by the context menu and keyboard shortcuts. Only one
 * confirmation can be open at a time, so a held or repeated shortcut cannot stack dialogs.
 */
export function useFileDeletion(
  onFileOperation?: (operation: FileOperationUpdate) => void,
): FileDeletionActions {
  const { t } = useTranslation();
  const busyRef = useRef(false);

  const run = useCallback(
    async (kind: FileOperationKind, inputPaths: string[]) => {
      const paths = inputPaths.filter(Boolean);
      if (paths.length === 0 || busyRef.current) {
        return;
      }
      const operation = OPERATIONS[kind];
      const itemCount = paths.length;

      busyRef.current = true;
      let confirmed = false;
      try {
        const cloudCount = paths.filter(isCloudPath).length;
        const localCount = itemCount - cloudCount;
        const messages = [];
        if (localCount) messages.push(t(operation.confirmKey, { count: localCount }));
        if (cloudCount) messages.push(t(operation.cloudConfirmKey, { count: cloudCount }));
        confirmed = await confirmNative({
          message: messages.join('\n\n'),
          confirmLabel: t(operation.confirmLabelKey),
          cancelLabel: t('dialog.cancel'),
          destructive: true,
        });
      } finally {
        busyRef.current = false;
      }
      if (!confirmed) {
        return;
      }

      const id = `${kind}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      onFileOperation?.({ id, kind, state: 'running', itemCount });
      try {
        await invoke(operation.command, { paths });
        onFileOperation?.({ id, kind, state: 'completed', itemCount });
      } catch (error) {
        onFileOperation?.({ id, kind, state: 'failed', itemCount });
        console.error(operation.logMessage, error);
        void alertNative(t(operation.failedKey), t('dialog.ok'));
      }
    },
    [onFileOperation, t],
  );

  const moveToTrash = useCallback((paths: string[]) => run('trash', paths), [run]);
  const deleteImmediately = useCallback((paths: string[]) => run('delete', paths), [run]);
  return { moveToTrash, deleteImmediately };
}
