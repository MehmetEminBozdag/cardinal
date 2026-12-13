import { afterEach, describe, expect, it } from 'vitest';
import { formatBytes } from '../folderSize';
import {
  DEFAULT_USER_SETTINGS,
  getUserSettings,
  resetUserSettings,
  updateUserSettings,
  USER_SETTINGS_STORAGE_KEY,
} from '../userSettings';

describe('user settings', () => {
  afterEach(() => resetUserSettings());

  it('persists changes and switches size units', () => {
    expect(formatBytes(1_500_000, 'en-US')).toBe('1.5 MB');
    updateUserSettings({ sizeUnits: 'binary' });
    expect(formatBytes(1_572_864, 'en-US')).toBe('1.5 MiB');
    expect(
      JSON.parse(window.localStorage.getItem(USER_SETTINGS_STORAGE_KEY) ?? '{}'),
    ).toMatchObject({ sizeUnits: 'binary' });
    resetUserSettings();
    expect(getUserSettings()).toEqual(DEFAULT_USER_SETTINGS);
  });
});
