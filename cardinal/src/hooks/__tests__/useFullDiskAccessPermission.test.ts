import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useFullDiskAccessPermission } from '../useFullDiskAccessPermission';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('tauri-plugin-macos-permissions-api', () => ({
  checkFullDiskAccessPermission: vi.fn(() => {
    throw new Error('the plugin probe must not be used: it can raise consent dialogs');
  }),
  requestFullDiskAccessPermission: vi.fn(() => Promise.resolve()),
}));

describe('useFullDiskAccessPermission', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('uses the prompt-free native probe and re-checks when the window regains focus', async () => {
    let granted = false;
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === 'check_full_disk_access' ? Promise.resolve(granted) : Promise.resolve(null),
    );
    const { result } = renderHook(() => useFullDiskAccessPermission());
    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(result.current.status).toBe('denied');

    granted = true;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(result.current.status).toBe('granted'));
    expect(
      vi.mocked(invoke).mock.calls.every(([command]) => command === 'check_full_disk_access'),
    ).toBe(true);
  });
});
