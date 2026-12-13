//! Cloud (File Provider) items whose space on this Mac differs from their listed size.
//!
//! Google Drive, OneDrive, Dropbox and iCloud Drive keep evicted items as "dataless" files and
//! folders (`SF_DATALESS`): the name is on disk, the content is not. A folder inside a cloud
//! root can also be only partly downloaded, so its space on this Mac changes over time.
//! `lstat` reads the flag without downloading anything.

use serde::Serialize;
use std::{
    os::macos::fs::MetadataExt,
    path::{Path, PathBuf},
};

/// `SF_DATALESS` from `<sys/stat.h>`.
const SF_DATALESS: u32 = 0x4000_0000;

/// Locations File Provider domains live in, relative to the home folder.
const CLOUD_ROOTS: &[&str] = &["Library/CloudStorage", "Library/Mobile Documents"];

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudFolder {
    pub name: String,
    pub path: String,
}

/// "GoogleDrive-me@example.com" → "Google Drive (me@example.com)".
fn provider_name(folder: &str) -> String {
    let (provider, account) = folder.split_once('-').unwrap_or((folder, ""));
    let mut spaced = String::with_capacity(provider.len() + 4);
    for (index, ch) in provider.chars().enumerate() {
        let previous = provider.chars().nth(index.wrapping_sub(1));
        if index > 0 && ch.is_uppercase() && previous.is_some_and(char::is_lowercase) {
            spaced.push(' ');
        }
        spaced.push(ch);
    }
    if account.is_empty() {
        spaced
    } else {
        format!("{spaced} ({account})")
    }
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CloudState {
    /// Not downloaded: takes (almost) no space on this Mac.
    Online,
    /// Inside a cloud folder and only partly on this Mac (folders, partly downloaded files).
    Partial,
}

pub struct CloudRoots {
    roots: Vec<PathBuf>,
}

impl CloudRoots {
    pub fn for_home(home: Option<&Path>) -> Self {
        Self {
            roots: home
                .map(|home| CLOUD_ROOTS.iter().map(|root| home.join(root)).collect())
                .unwrap_or_default(),
        }
    }

    /// Folders that hold cloud files: each File Provider domain in `~/Library/CloudStorage`
    /// (Google Drive, OneDrive, Dropbox, …) and iCloud Drive.
    pub fn folders(home: &Path) -> Vec<CloudFolder> {
        let mut folders = Vec::new();
        if let Ok(entries) = std::fs::read_dir(home.join("Library/CloudStorage")) {
            for entry in entries.flatten() {
                if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    continue;
                }
                let folder = entry.file_name().to_string_lossy().into_owned();
                folders.push(CloudFolder {
                    name: provider_name(&folder),
                    path: entry.path().to_string_lossy().into_owned(),
                });
            }
        }
        let icloud = home.join("Library/Mobile Documents/com~apple~CloudDocs");
        if icloud.is_dir() {
            folders.push(CloudFolder {
                name: "iCloud Drive".into(),
                path: icloud.to_string_lossy().into_owned(),
            });
        }
        folders.sort_by(|a, b| a.name.cmp(&b.name));
        folders
    }

    pub fn current() -> Self {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        Self::for_home(home.as_deref())
    }

    /// Strictly inside a cloud root (the `CloudStorage` folder itself is local).
    pub fn contains(&self, path: &Path) -> bool {
        self.roots
            .iter()
            .any(|root| path != root && path.starts_with(root))
    }

    pub fn state(&self, path: &Path) -> Option<CloudState> {
        let metadata = std::fs::symlink_metadata(path).ok()?;
        classify(
            metadata.st_flags(),
            metadata.is_dir(),
            metadata.st_size(),
            metadata.st_blocks(),
            self.contains(path),
        )
    }
}

fn classify(
    flags: u32,
    is_dir: bool,
    size: u64,
    blocks: u64,
    in_cloud_root: bool,
) -> Option<CloudState> {
    if flags & SF_DATALESS != 0 {
        return Some(CloudState::Online);
    }
    if !in_cloud_root {
        return None;
    }
    if is_dir || blocks.saturating_mul(512) < size {
        return Some(CloudState::Partial);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dataless_items_are_online_anywhere() {
        assert_eq!(
            classify(SF_DATALESS, false, 4096, 0, false),
            Some(CloudState::Online)
        );
        assert_eq!(
            classify(SF_DATALESS, true, 0, 0, true),
            Some(CloudState::Online)
        );
    }

    #[test]
    fn cloud_folders_and_partly_downloaded_files_are_partial() {
        assert_eq!(classify(0, true, 0, 0, true), Some(CloudState::Partial));
        assert_eq!(
            classify(0, false, 10_000, 8, true),
            Some(CloudState::Partial)
        );
        assert_eq!(classify(0, false, 4096, 8, true), None);
        assert_eq!(classify(0, true, 0, 0, false), None);
    }

    #[test]
    fn provider_folder_names_are_readable() {
        assert_eq!(
            provider_name("GoogleDrive-me@example.com"),
            "Google Drive (me@example.com)"
        );
        assert_eq!(provider_name("OneDrive-Personal"), "One Drive (Personal)");
        assert_eq!(provider_name("Dropbox"), "Dropbox");
    }

    #[test]
    fn cloud_folders_are_listed_from_cloud_storage() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join("Library/CloudStorage/GoogleDrive-a@b.c"))
            .unwrap();
        std::fs::write(home.path().join("Library/CloudStorage/.DS_Store"), b"").unwrap();
        let folders = CloudRoots::folders(home.path());
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].name, "Google Drive (a@b.c)");
    }

    #[test]
    fn only_items_below_a_cloud_root_count_as_cloud() {
        let roots = CloudRoots::for_home(Some(Path::new("/Users/me")));
        assert!(roots.contains(Path::new(
            "/Users/me/Library/CloudStorage/GoogleDrive-x/My Drive"
        )));
        assert!(roots.contains(Path::new(
            "/Users/me/Library/Mobile Documents/com~apple~CloudDocs"
        )));
        assert!(!roots.contains(Path::new("/Users/me/Library/CloudStorage")));
        assert!(!roots.contains(Path::new("/Users/me/Downloads/file")));
    }
}
