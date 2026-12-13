import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { requestFullDiskAccessPermission as requestNativeFullDiskAccessPermission } from 'tauri-plugin-macos-permissions-api';

export type FullDiskAccessStatus = 'granted' | 'denied';

type UseFullDiskAccessPermissionResult = {
  status: FullDiskAccessStatus;
  isChecking: boolean;
  requestPermission: () => Promise<void>;
};

// Centralise macOS Full Disk Access state so App.tsx stays focused on UI concerns.
export function useFullDiskAccessPermission(): UseFullDiskAccessPermissionResult {
  const [status, setStatus] = useState<FullDiskAccessStatus>('granted');
  const [isChecking, setIsChecking] = useState(true);
  const hasLoggedPermissionStatusRef = useRef(false);

  const refreshStatus = useCallback(async () => {
    setIsChecking(true);
    try {
      // Native probe that cannot raise per-folder or "data from other apps" dialogs, and
      // that such a grant cannot satisfy (see full_disk_access.rs).
      const authorized = await invoke<boolean>('check_full_disk_access');
      if (!hasLoggedPermissionStatusRef.current) {
        console.log('Full Disk Access granted:', authorized);
        hasLoggedPermissionStatusRef.current = true;
      }
      setStatus(authorized ? 'granted' : 'denied');
    } catch (error) {
      console.error('Failed to check full disk access permission', error);
      setStatus('denied');
    } finally {
      setIsChecking(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // The grant is usually made in System Settings while Cardinal waits behind its overlay:
  // re-check when the user comes back instead of requiring a relaunch.
  useEffect(() => {
    if (status === 'granted') {
      return;
    }
    const handleFocus = () => {
      void refreshStatus();
    };
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [refreshStatus, status]);

  const requestPermission = useCallback(async () => {
    try {
      await requestNativeFullDiskAccessPermission();
    } finally {
      await refreshStatus();
    }
  }, [refreshStatus]);

  return {
    status,
    isChecking,
    requestPermission,
  };
}
