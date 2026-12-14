export type SearchResultMetadata = Readonly<{
  type: number;
  size: number;
  mtime: number;
  ctime: number;
}>;

/** Folder size from the size tree; `stale` when the folder changed since it was measured. */
export type FolderSizeInfo = Readonly<{
  size: number;
  stale: boolean;
  incomplete: boolean;
  /** Unix seconds of the last scan that measured the folder. */
  measuredAt: number;
}>;

/** `online`: not downloaded at all; `partial`: cloud folder or partly downloaded file. */
export type CloudState = 'online' | 'partial';

export type SearchResultItem = Readonly<{
  path: string;
  metadata?: SearchResultMetadata;
  size?: number;
  mtime?: number;
  ctime?: number;
  icon?: string;
  folderSize?: FolderSizeInfo;
  cloud?: CloudState;
}>;

export type NodeInfoResponse = Readonly<{
  path: string;
  icon?: string | null;
  metadata?: SearchResultMetadata | null;
  folderSize?: FolderSizeInfo | null;
  cloud?: CloudState | null;
  size?: number | null;
  mtime?: number | null;
  ctime?: number | null;
}>;
