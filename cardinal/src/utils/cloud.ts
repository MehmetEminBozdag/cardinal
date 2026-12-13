// Cloud (File Provider) folders: Google Drive, OneDrive, Dropbox (~/Library/CloudStorage/<domain>)
// and iCloud Drive (~/Library/Mobile Documents/<container>).
const CLOUD_ITEM = /\/Library\/(CloudStorage|Mobile Documents)\/[^/]+\/./;

/** True for items inside a cloud folder (not the provider folder itself). */
export function isCloudPath(path: string): boolean {
  return CLOUD_ITEM.test(path);
}
