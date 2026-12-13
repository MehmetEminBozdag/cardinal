import { useSyncExternalStore } from 'react';

/** Behaviour preferences that apply immediately (no Save button), stored per user. */
export type UserSettings = {
  /** Re-run the active search when files change on disk. */
  liveSearchRefresh: boolean;
  /** Show measured folder sizes in the search results' size column. */
  folderSizesInSearch: boolean;
  /** Fade cloud items that are not (fully) on this Mac. */
  fadeCloudItems: boolean;
  /** 1 KB = 1000 bytes (like Finder) or 1024 bytes. */
  sizeUnits: 'decimal' | 'binary';
  /** A size scan younger than this is reused instead of scanning again (0 = always scan). */
  sizeScanFreshMinutes: number;
  /** Rescan folder sizes once a day while the Mac is idle. */
  dailySizeRefresh: boolean;
  /** View the size tab opens with. */
  defaultSizeView: 'list' | 'treemap' | 'columns' | 'suggestions';
};

export const DEFAULT_USER_SETTINGS: UserSettings = {
  liveSearchRefresh: true,
  folderSizesInSearch: true,
  fadeCloudItems: true,
  sizeUnits: 'decimal',
  sizeScanFreshMinutes: 60,
  dailySizeRefresh: true,
  defaultSizeView: 'list',
};

export const USER_SETTINGS_STORAGE_KEY = 'cardinal.userSettings';

const listeners = new Set<() => void>();

const read = (): UserSettings => {
  try {
    const raw = window.localStorage.getItem(USER_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_USER_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    return { ...DEFAULT_USER_SETTINGS, ...parsed };
  } catch {
    return DEFAULT_USER_SETTINGS;
  }
};

let current: UserSettings = typeof window === 'undefined' ? DEFAULT_USER_SETTINGS : read();

export const getUserSettings = (): UserSettings => current;

export const updateUserSettings = (patch: Partial<UserSettings>): void => {
  current = { ...current, ...patch };
  try {
    window.localStorage.setItem(USER_SETTINGS_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Storage may be unavailable; the setting still applies for this session.
  }
  listeners.forEach((listener) => listener());
};

export const resetUserSettings = (): void => updateUserSettings(DEFAULT_USER_SETTINGS);

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useUserSettings(): UserSettings {
  return useSyncExternalStore(subscribe, getUserSettings, getUserSettings);
}

/** Test helper: reload from storage. */
export const reloadUserSettingsForTests = (): void => {
  current = read();
  listeners.forEach((listener) => listener());
};
