//! Full Disk Access probe that can never show a consent dialog.
//!
//! `tauri-plugin-macos-permissions` probes `~/Library/Containers/com.apple.stocks`. Since
//! macOS 15 reading another app's container asks for "access data from other apps"; once the
//! user clicks Allow the probe succeeds, Cardinal believes it has Full Disk Access and starts
//! indexing the disk, which then raises one consent dialog per protected folder (Desktop,
//! Documents, Downloads, iCloud Drive, …). The locations below are covered only by Full Disk
//! Access: without it they fail with `EPERM` silently, and no per-folder grant opens them.

use std::path::{Path, PathBuf};

const SYSTEM_PROBES: &[&str] = &["/Library/Application Support/com.apple.TCC/TCC.db"];
const HOME_PROBES: &[&str] = &["Library/Safari"];

fn probe_paths(home: Option<&Path>) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = SYSTEM_PROBES.iter().map(PathBuf::from).collect();
    if let Some(home) = home {
        paths.extend(HOME_PROBES.iter().map(|relative| home.join(relative)));
    }
    paths
}

/// True when any probe can be opened. `File::open` also opens directories read-only.
fn any_readable(paths: &[PathBuf]) -> bool {
    paths.iter().any(|path| std::fs::File::open(path).is_ok())
}

pub fn has_full_disk_access() -> bool {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    any_readable(&probe_paths(home.as_deref()))
}

#[tauri::command]
pub async fn check_full_disk_access() -> bool {
    tauri::async_runtime::spawn_blocking(has_full_disk_access)
        .await
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probes_never_include_other_apps_containers() {
        let paths = probe_paths(Some(Path::new("/Users/example")));
        assert!(
            paths
                .iter()
                .all(|path| !path.to_string_lossy().contains("Containers"))
        );
        assert!(paths.contains(&PathBuf::from("/Users/example/Library/Safari")));
    }

    #[test]
    fn readable_probe_grants_and_missing_probes_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("probe");
        std::fs::write(&file, b"x").unwrap();
        assert!(any_readable(&[dir.path().join("missing"), file]));
        assert!(!any_readable(&[dir.path().join("missing")]));
    }
}
