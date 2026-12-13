//! Context-menu file actions beyond Open/Reveal/Trash: "Open With" and removing the local copy
//! of cloud files.

use crate::cloud_files::CloudRoots;
use objc2_app_kit::NSWorkspace;
use objc2_foundation::{NSFileManager, NSString, NSURL};
use serde::Serialize;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

const MAX_OPEN_WITH_APPS: usize = 20;
const MAX_ACTION_PATHS: usize = 1_000;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenWithApp {
    pub name: String,
    pub path: String,
    pub is_default: bool,
}

fn absolute_paths(paths: &[String]) -> Result<Vec<PathBuf>, String> {
    if paths.is_empty() || paths.len() > MAX_ACTION_PATHS {
        return Err(format!("Expected between 1 and {MAX_ACTION_PATHS} paths"));
    }
    paths
        .iter()
        .map(|path| {
            let path = PathBuf::from(path);
            if path.is_absolute() && path.parent().is_some() {
                Ok(path)
            } else {
                Err(format!("Not an absolute file path: {}", path.display()))
            }
        })
        .collect()
}

fn app_name(path: &str) -> String {
    let display = NSFileManager::defaultManager().displayNameAtPath(&NSString::from_str(path));
    let name = display.to_string();
    name.strip_suffix(".app").unwrap_or(&name).to_string()
}

/// Default app first, then the other apps macOS offers for the file, by name.
fn order_apps(
    default: Option<String>,
    others: Vec<String>,
    name: impl Fn(&str) -> String,
) -> Vec<OpenWithApp> {
    let mut seen = HashSet::new();
    let mut apps = Vec::new();
    if let Some(default) = default
        && seen.insert(default.clone())
    {
        apps.push(OpenWithApp {
            name: name(&default),
            path: default,
            is_default: true,
        });
    }
    let mut rest: Vec<OpenWithApp> = others
        .into_iter()
        .filter(|path| seen.insert(path.clone()))
        .map(|path| OpenWithApp {
            name: name(&path),
            path,
            is_default: false,
        })
        .collect();
    rest.sort_by_key(|app| app.name.to_lowercase());
    apps.extend(rest);
    apps.truncate(MAX_OPEN_WITH_APPS);
    apps
}

/// Apps that can open `path`, as Finder's "Open With" lists them.
#[tauri::command]
pub async fn list_open_with_apps(path: String) -> Vec<OpenWithApp> {
    tauri::async_runtime::spawn_blocking(move || {
        objc2::rc::autoreleasepool(|_| {
            let url = NSURL::fileURLWithPath(&NSString::from_str(&path));
            let workspace = NSWorkspace::sharedWorkspace();
            let default = workspace
                .URLForApplicationToOpenURL(&url)
                .and_then(|app| app.path())
                .map(|path| path.to_string());
            let others = workspace
                .URLsForApplicationsToOpenURL(&url)
                .iter()
                .filter_map(|app| app.path().map(|path| path.to_string()))
                .collect();
            order_apps(default, others, app_name)
        })
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub async fn open_with(paths: Vec<String>, app_path: String) -> Result<(), String> {
    let files = absolute_paths(&paths)?;
    let app = Path::new(&app_path);
    if !app.is_absolute() || app.extension().is_none_or(|ext| ext != "app") || !app.is_dir() {
        return Err(format!("Not an application: {app_path}"));
    }
    let status = std::process::Command::new("/usr/bin/open")
        .arg("-a")
        .arg(app)
        .args(&files)
        .status()
        .map_err(|error| format!("Could not run open: {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("open exited with {status}"))
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvictReport {
    pub evicted: usize,
    pub failed: Vec<EvictFailure>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvictFailure {
    pub path: String,
    pub error: String,
}

/// "Remove Download": drops the local copy of cloud files; they stay in the cloud and download
/// again when opened. Only items inside a cloud folder are accepted.
#[tauri::command]
pub async fn evict_local_copies(paths: Vec<String>) -> Result<EvictReport, String> {
    let files = absolute_paths(&paths)?;
    let roots = CloudRoots::current();
    if let Some(outside) = files.iter().find(|path| !roots.contains(path)) {
        return Err(format!("Not in a cloud folder: {}", outside.display()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut report = EvictReport::default();
        for path in files {
            objc2::rc::autoreleasepool(|_| {
                let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
                match NSFileManager::defaultManager().evictUbiquitousItemAtURL_error(&url) {
                    Ok(()) => report.evicted += 1,
                    Err(error) => report.failed.push(EvictFailure {
                        path: path.to_string_lossy().into_owned(),
                        error: error.localizedDescription().to_string(),
                    }),
                }
            });
        }
        report
    })
    .await
    .map_err(|error| format!("Remove download failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_app_comes_first_and_duplicates_are_dropped() {
        let apps = order_apps(
            Some("/Applications/Preview.app".into()),
            vec![
                "/Applications/Zed.app".into(),
                "/Applications/Preview.app".into(),
                "/Applications/Acrobat.app".into(),
            ],
            |path| {
                Path::new(path)
                    .file_stem()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            },
        );
        let names: Vec<_> = apps.iter().map(|app| app.name.as_str()).collect();
        assert_eq!(names, ["Preview", "Acrobat", "Zed"]);
        assert!(apps[0].is_default);
        assert!(!apps[1].is_default);
    }

    #[test]
    fn action_paths_must_be_absolute() {
        assert!(absolute_paths(&[]).is_err());
        assert!(absolute_paths(&["relative.txt".into()]).is_err());
        assert!(absolute_paths(&["/".into()]).is_err());
        assert!(absolute_paths(&["/tmp/a.txt".into()]).is_ok());
    }

    /// Needs a real macOS session with TextEdit installed: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn text_files_offer_text_edit() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("note.txt");
        std::fs::write(&file, b"hello").unwrap();
        let apps = tauri::async_runtime::block_on(list_open_with_apps(
            file.to_string_lossy().into_owned(),
        ));
        assert!(apps.iter().any(|app| app.name == "TextEdit"), "{apps:?}");
        assert_eq!(apps.iter().filter(|app| app.is_default).count(), 1);
    }
}
