//! Folder size view: Tauri commands around [`folder_size::SizeEngine`].
//!
//! The engine keeps a per-directory size tree. FSEvents that Cardinal already
//! receives for its search index are forwarded here, so sizes stay current
//! without rescanning the disk. The tree is snapshotted next to `cardinal.db`
//! and shown immediately on the next launch. Full scans start by themselves at most
//! once a day; the user can start one at any time.

use crate::{
    cloud_files::{CloudFolder, CloudRoots, CloudState},
    size_activity::{Maintenance, SizeActivity},
};
use cardinal_sdk::{EventFlag, FsEvent, ScanType};
use folder_size::{
    FolderSize, Listing, Phase, SizeEngine, Status, Suggestion, VolumeSpace, volume_space,
};
use once_cell::sync::{Lazy, OnceCell};
use parking_lot::{Condvar, Mutex};
use search_cache::{SearchCache, SlabIndex, SlabNodeMetadataCompact};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::AppHandle;
use tracing::{info, warn};

static ACTIVITY: Lazy<Mutex<SizeActivity>> = Lazy::new(|| Mutex::new(SizeActivity::default()));
static ACTIVITY_CHANGED: Condvar = Condvar::new();

pub fn set_foreground(foreground: bool) {
    let mut activity = ACTIVITY.lock();
    activity.set_foreground(foreground, Instant::now());
    ENGINE.set_active(activity.allowed(Instant::now()));
    ACTIVITY_CHANGED.notify_all();
}

#[tauri::command]
pub fn set_size_view_active(app: AppHandle, active: bool) {
    let foreground = crate::window_controls::is_main_window_foreground(&app);
    let mut activity = ACTIVITY.lock();
    activity.selected = active;
    activity.set_foreground(foreground, Instant::now());
    ENGINE.set_active(activity.allowed(Instant::now()));
    ACTIVITY_CHANGED.notify_all();
}

static ENGINE: Lazy<Arc<SizeEngine>> = Lazy::new(|| {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| "/".into());
    Arc::new(SizeEngine::new(home))
});
static SNAPSHOT_PATH: OnceCell<PathBuf> = OnceCell::new();

const PROCESS_INTERVAL: Duration = Duration::from_millis(1_500);
const SAVE_INTERVAL: Duration = Duration::from_secs(60);

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// Loads the previous snapshot (if any), refreshes it in the background and
/// starts the worker that applies pending file-system changes.
pub fn start(snapshot_path: PathBuf) {
    ENGINE.set_active(false);
    std::thread::Builder::new()
        .name("size-activity-gate".into())
        .spawn(|| {
            let mut activity = ACTIVITY.lock();
            loop {
                let now = Instant::now();
                ENGINE.set_active(activity.allowed(now));
                if let Some(remaining) = activity.remaining(now) {
                    ACTIVITY_CHANGED.wait_for(&mut activity, remaining);
                } else {
                    ACTIVITY_CHANGED.wait(&mut activity);
                }
            }
        })
        .expect("failed to start size activity gate");
    let _ = SNAPSHOT_PATH.set(snapshot_path.clone());
    let engine = Arc::clone(&ENGINE);
    std::thread::Builder::new()
        .name("folder-size-worker".into())
        .spawn(move || {
            match engine.load(&snapshot_path) {
                Ok(true) => {}
                Ok(false) => {}
                Err(error) if snapshot_path.exists() => {
                    warn!(?error, "could not read folder size snapshot");
                }
                Err(_) => {}
            }
            let mut last_save = Instant::now();
            let mut last_auto_scan: Option<u64> = None;
            loop {
                std::thread::sleep(PROCESS_INTERVAL);
                maintenance_tick(&engine, &mut last_auto_scan);
                // A scan may finish after the user left the size view.
                if last_save.elapsed() >= SAVE_INTERVAL {
                    save_snapshot();
                    last_save = Instant::now();
                }
                {
                    let activity = ACTIVITY.lock();
                    if activity.maintenance == Some(Maintenance::Idle)
                        || !activity.allowed(Instant::now())
                    {
                        continue;
                    }
                }
                let status = engine.status();
                if status.phase == Phase::Idle
                    && let Some(home) = std::env::var_os("HOME")
                {
                    engine.start_scan(PathBuf::from(home));
                }
                if status.phase == Phase::Ready
                    && auto_scan_due(status.scanned_at, last_auto_scan, now_secs())
                    && let Some(root) = engine.root_path()
                {
                    info!(root = %root.display(), "daily refresh of visible folder sizes");
                    if engine.start_daily_scan(root) {
                        last_auto_scan = Some(now_secs());
                    }
                }
                engine.process_pending();
            }
        })
        .expect("failed to spawn folder size worker");
}

/// Folder sizes are refreshed by an automatic full scan at most this often.
const DAILY_REFRESH_AGE: u64 = 24 * 60 * 60;

/// The last finished scan and the last automatic attempt must both be a day old: an attempt
/// the user stopped must not start over.
fn auto_scan_due(scanned_at: Option<u64>, last_auto_scan: Option<u64>, now: u64) -> bool {
    [scanned_at, last_auto_scan]
        .into_iter()
        .flatten()
        .all(|at| now.saturating_sub(at) >= DAILY_REFRESH_AGE)
}

/// The user must have been away this long before a background refresh starts. Once started
/// it runs to completion on one low-priority thread, also when they come back.
const IDLE_BEFORE_REFRESH_SECS: f64 = 5.0 * 60.0;
/// Average runnable threads per CPU core above which the machine counts as busy.
const MAX_LOAD_PER_CPU: f64 = 0.3;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(source_state: i32, event_type: u32) -> f64;
}

/// Seconds since the last keyboard, mouse or trackpad input in the user's session.
fn user_idle_secs() -> f64 {
    const COMBINED_SESSION_STATE: i32 = 0;
    const ANY_INPUT_EVENT: u32 = u32::MAX;
    // SAFETY: plain query with constant arguments.
    unsafe { CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION_STATE, ANY_INPUT_EVENT) }
}

fn machine_quiet() -> bool {
    let mut load = [0f64; 3];
    // SAFETY: `load` has room for the 3 samples requested.
    if unsafe { libc::getloadavg(load.as_mut_ptr(), 3) } < 1 {
        return false;
    }
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
    load[0] / cpus < MAX_LOAD_PER_CPU
}

fn set_maintenance(kind: Option<Maintenance>) {
    let mut activity = ACTIVITY.lock();
    activity.maintenance = kind;
    ENGINE.set_active(activity.allowed(Instant::now()));
    ACTIVITY_CHANGED.notify_all();
}

/// Starts a maintenance scan of the current root (the whole disk when nothing was scanned).
fn begin_maintenance(engine: &Arc<SizeEngine>, kind: Maintenance) -> bool {
    set_maintenance(Some(kind));
    let root = engine.root_path().unwrap_or_else(|| PathBuf::from("/"));
    let started = match kind {
        Maintenance::Idle => engine.start_idle_scan(root.clone()),
        // The user is waiting: take over from the slow automatic scan.
        Maintenance::Manual if engine.status().idle_scan => engine.switch_scan(root.clone(), false),
        Maintenance::Manual => engine.start_scan(root.clone()),
    };
    info!(?kind, root = %root.display(), started, "folder size maintenance scan");
    started || engine.is_scanning()
}

/// Keeps folder sizes shown in search results roughly current without steady CPU use: one
/// full scan a day, only while the user is away and the machine is otherwise quiet.
fn maintenance_tick(engine: &Arc<SizeEngine>, last_auto_scan: &mut Option<u64>) {
    let current = ACTIVITY.lock().maintenance;
    if let Some(kind) = current {
        if engine.is_scanning() {
            return;
        }
        // Changes arriving during idle maintenance stay queued for the interactive
        // view. Applying them here can start a second, parallel disk scan.
        if kind == Maintenance::Manual {
            engine.process_pending();
        }
        set_maintenance(None);
        save_snapshot();
        return;
    }

    let status = engine.status();
    if status.phase == Phase::Scanning {
        return;
    }
    if !auto_scan_due(status.scanned_at, *last_auto_scan, now_secs())
        || !DAILY_REFRESH_ENABLED.load(std::sync::atomic::Ordering::Relaxed)
        || user_idle_secs() < IDLE_BEFORE_REFRESH_SECS
        || !machine_quiet()
        || !crate::full_disk_access::has_full_disk_access()
    {
        return;
    }
    *last_auto_scan = Some(now_secs());
    begin_maintenance(engine, Maintenance::Idle);
}

/// Preference: the once-a-day idle refresh can be turned off.
static DAILY_REFRESH_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

#[tauri::command]
pub fn set_size_maintenance_enabled(enabled: bool) {
    DAILY_REFRESH_ENABLED.store(enabled, std::sync::atomic::Ordering::Relaxed);
}

/// Preference: opening a folder in the size view reuses a scan this recent (seconds).
static SNAPSHOT_FRESH_SECS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(DAILY_REFRESH_AGE);

#[tauri::command]
pub fn set_size_scan_fresh_minutes(minutes: u64) {
    SNAPSHOT_FRESH_SECS.store(minutes * 60, std::sync::atomic::Ordering::Relaxed);
}

const MAX_TREE_DEPTH: usize = 12;
const MAX_TREE_NODES: usize = 25_000;

/// Nested boxes for the column view.
#[tauri::command]
pub fn get_size_tree(
    path: String,
    depth: usize,
    min_size: u64,
    max_nodes: Option<usize>,
) -> Option<folder_size::TreeNode> {
    ENGINE.tree_nodes(
        Path::new(&path),
        depth.min(MAX_TREE_DEPTH),
        min_size,
        max_nodes.unwrap_or(MAX_TREE_NODES).min(MAX_TREE_NODES),
    )
}

/// Status-bar refresh button: rescan now, wherever the user is in the app.
#[tauri::command]
pub fn refresh_folder_sizes() -> bool {
    if !crate::full_disk_access::has_full_disk_access() {
        return false;
    }
    begin_maintenance(&ENGINE, Maintenance::Manual)
}

/// Sizes of the given directories for search results (`None`: outside the scanned tree).
pub fn folder_sizes_for(paths: &[PathBuf]) -> Vec<Option<FolderSize>> {
    ENGINE.folder_sizes(paths, DAILY_REFRESH_AGE)
}

/// Match the size column without starting a disk scan. Small queries need
/// only a few lookups. For a full view join the two trees by sibling name
/// instead of constructing a full path for every directory.
pub(crate) fn measured_sort_sizes(
    cache: &SearchCache,
    ids: &[SlabIndex],
    metadata: &[SlabNodeMetadataCompact],
    cancelled: impl Fn() -> bool,
) -> HashMap<SlabIndex, u64> {
    let mut directories = ids
        .iter()
        .zip(metadata)
        .filter_map(|(&id, value)| {
            (value.file_type_hint() == fswalk::NodeFileType::Dir).then_some(id)
        })
        .take(257)
        .collect::<Vec<_>>();
    if directories.is_empty() || cancelled() {
        return HashMap::new();
    }
    ENGINE
        .with_size_tree(|tree| {
            if directories.len() <= 256 {
                return directories
                    .drain(..)
                    .filter_map(|id| Some((id, tree.get(&cache.node_path(id)?)?.size)))
                    .collect();
            }
            indexed_sizes(cache, tree, cancelled)
        })
        .unwrap_or_default()
}

fn indexed_sizes(
    cache: &SearchCache,
    tree: &folder_size::SizeTree,
    cancelled: impl Fn() -> bool,
) -> HashMap<SlabIndex, u64> {
    let mut sizes = HashMap::new();
    let Some(root) = cache.node_index_for_path(&tree.root_path) else {
        return sizes;
    };
    let mut stack = vec![(root, &tree.root)];
    while let Some((id, dir)) = stack.pop() {
        if cancelled() {
            break;
        }
        sizes.insert(id, dir.size);
        if dir.children.is_empty() {
            continue;
        }
        // Avoid quadratic lookups in directories with thousands of siblings.
        let wide = (dir.children.len() > 16).then(|| {
            dir.children
                .iter()
                .map(|d| (d.name.as_ref(), d))
                .collect::<HashMap<_, _>>()
        });
        for (child, name) in cache.directory_children(id) {
            let measured = match &wide {
                Some(map) => map.get(name).copied(),
                None => dir.child(name),
            };
            if let Some(measured) = measured {
                stack.push((child, measured));
            }
        }
    }
    sizes
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadableFolder {
    path: String,
    errno: i32,
    /// `protected` (macOS privacy/SIP: EPERM), `permission` (owner-only: EACCES),
    /// `missing` (gone since the scan) or `other`.
    reason: &'static str,
    owner: Option<String>,
    mode: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadableFolders {
    total: u64,
    items: Vec<UnreadableFolder>,
}

const MAX_UNREADABLE_LISTED: usize = 2_000;

fn unreadable_reason(errno: i32) -> &'static str {
    match errno {
        libc::EPERM => "protected",
        libc::EACCES => "permission",
        libc::ENOENT | libc::ENOTDIR => "missing",
        _ => "other",
    }
}

fn user_name(uid: u32) -> Option<String> {
    let mut buf = vec![0 as libc::c_char; 1024];
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut result: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: buffers outlive the call; `result` is checked before use.
    let rc = unsafe { libc::getpwuid_r(uid, &mut pwd, buf.as_mut_ptr(), buf.len(), &mut result) };
    if rc != 0 || result.is_null() || pwd.pw_name.is_null() {
        return None;
    }
    // SAFETY: `pw_name` points into `buf` and is NUL-terminated.
    let name = unsafe { std::ffi::CStr::from_ptr(pwd.pw_name) };
    Some(name.to_string_lossy().into_owned())
}

fn mode_string(mode: u32) -> String {
    let kind = if mode & libc::S_IFMT as u32 == libc::S_IFDIR as u32 {
        'd'
    } else {
        '-'
    };
    let bits = ['r', 'w', 'x'];
    let mut out = String::with_capacity(10);
    out.push(kind);
    for shift in [6, 3, 0] {
        for (index, ch) in bits.iter().enumerate() {
            let bit = 1 << (shift + 2 - index);
            out.push(if mode & bit != 0 { *ch } else { '-' });
        }
    }
    out
}

/// Folders the last scan could not read, with why: what the size view's lock notice lists.
#[tauri::command]
pub async fn get_unreadable_folders() -> UnreadableFolders {
    tauri::async_runtime::spawn_blocking(|| {
        use std::os::unix::fs::MetadataExt;
        let (dirs, total) = ENGINE.unreadable_dirs(MAX_UNREADABLE_LISTED);
        let items = dirs
            .into_iter()
            .map(|dir| {
                let metadata = std::fs::symlink_metadata(&dir.path).ok();
                UnreadableFolder {
                    path: dir.path.to_string_lossy().into_owned(),
                    errno: dir.errno,
                    reason: unreadable_reason(dir.errno),
                    owner: metadata.as_ref().and_then(|m| user_name(m.uid())),
                    mode: metadata.as_ref().map(|m| mode_string(m.mode())),
                }
            })
            .collect();
        UnreadableFolders { total, items }
    })
    .await
    .unwrap_or(UnreadableFolders {
        total: 0,
        items: Vec::new(),
    })
}

pub fn save_snapshot() {
    if let Some(path) = SNAPSHOT_PATH.get()
        && let Err(error) = ENGINE.save_if_changed(path)
    {
        warn!(?error, "could not write folder size snapshot");
    }
}

/// Called for every FSEvent batch the background loop receives.
pub fn note_events(events: &[FsEvent]) {
    for event in events {
        if event.flag.contains(EventFlag::HistoryDone) {
            continue;
        }
        let deep = event.flag.contains(EventFlag::MustScanSubDirs)
            || matches!(event.flag.scan_type(), ScanType::ReScan);
        ENGINE.note_change(&event.path, deep);
    }
}

/// Called after Move to Trash succeeded so the view updates without waiting
/// for the FSEvent round trip.
pub fn forget_paths<P: AsRef<Path>>(paths: &[P]) {
    for path in paths {
        ENGINE.forget(path.as_ref());
    }
}

fn parse_dir(path: &str) -> Result<PathBuf, String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("Folder path must be absolute".into());
    }
    let canonical = std::fs::canonicalize(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !canonical.is_dir() {
        return Err(format!("{} is not a folder", canonical.display()));
    }
    Ok(canonical)
}

#[tauri::command]
pub fn get_size_status() -> Status {
    ENGINE.status()
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ScanStart {
    /// A recent scan already measured the folder; it is shown without scanning.
    Reused,
    Started,
    /// Scans are suspended (size view not in front, no maintenance window).
    Refused,
}

/// Shows `path` in the size view. A folder a recent scan already measured (the current tree
/// or the one kept from before the last root change) is shown as is unless `force` is set;
/// otherwise it is scanned: inside the current tree only that subtree, any other folder
/// becomes the new root.
#[tauri::command]
pub fn start_size_scan(path: String, force: Option<bool>) -> Result<ScanStart, String> {
    let path = parse_dir(&path)?;
    // A scan the user starts on a cloud folder may list folders that are not downloaded yet,
    // so their cloud size is known; every other scan leaves them alone.
    let cloud = CloudRoots::current().contains(&path);
    let fresh_secs = SNAPSHOT_FRESH_SECS.load(std::sync::atomic::Ordering::Relaxed);
    if !force.unwrap_or(false) && ENGINE.reuse(&path, fresh_secs, cloud) {
        return Ok(ScanStart::Reused);
    }
    if !force.unwrap_or(false) && !cloud && ENGINE.auto_scan_covers(&path) {
        return Ok(ScanStart::Reused);
    }
    if !ACTIVITY.lock().allowed(Instant::now()) {
        return Ok(ScanStart::Refused);
    }
    // A scan started while another runs replaces it; the stopped one keeps what it measured.
    Ok(if ENGINE.switch_scan(path, cloud) {
        ScanStart::Started
    } else {
        ScanStart::Refused
    })
}

/// Cloud folders offered next to Home and Whole Disk in the size view.
#[tauri::command]
pub fn list_cloud_folders() -> Vec<CloudFolder> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|home| CloudRoots::folders(&home))
        .unwrap_or_default()
}

#[tauri::command]
pub fn cancel_size_scan() {
    ENGINE.cancel_scan();
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SizeListingResponse {
    #[serde(flatten)]
    listing: Listing,
    /// Cloud state of top-level items that are not fully on this Mac, keyed by path.
    cloud: HashMap<String, CloudState>,
}

#[tauri::command]
pub fn get_size_listing(path: String, nested: Option<bool>) -> Option<SizeListingResponse> {
    let listing = ENGINE.listing(Path::new(&path), nested.unwrap_or(false))?;
    let roots = CloudRoots::current();
    let cloud = listing
        .items
        .iter()
        .filter(|item| item.kind != folder_size::ItemKind::Small)
        .filter_map(|item| {
            roots
                .state(Path::new(&item.path))
                .map(|state| (item.path.clone(), state))
        })
        .collect();
    Some(SizeListingResponse { listing, cloud })
}

#[tauri::command]
pub fn get_size_suggestions() -> Vec<Suggestion> {
    ENGINE.suggestions()
}

/// Free and total space of the volume holding `path` (the scanned root by default).
#[tauri::command]
pub fn get_volume_space(path: Option<String>) -> Option<VolumeSpace> {
    let path = path
        .map(PathBuf::from)
        .or_else(|| ENGINE.root_path())
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))?;
    let mut space = volume_space(&path)?;
    space.available_for_important_usage = important_usage_capacity(&path);
    Some(space)
}

/// `NSURLVolumeAvailableCapacityForImportantUsageKey`: the "available" figure
/// Finder shows, which includes purgeable space macOS can reclaim on demand.
fn important_usage_capacity(path: &Path) -> Option<u64> {
    use objc2::{rc::Retained, runtime::AnyObject};
    use objc2_foundation::{
        NSNumber, NSString, NSURL, NSURLVolumeAvailableCapacityForImportantUsageKey,
    };

    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let mut value: Option<Retained<AnyObject>> = None;
    // SAFETY: the key is a valid NSURLResourceKey constant; `value` is an out-parameter.
    unsafe {
        url.getResourceValue_forKey_error(
            &mut value,
            NSURLVolumeAvailableCapacityForImportantUsageKey,
        )
        .ok()?;
    }
    let number = value?.downcast::<NSNumber>().ok()?;
    u64::try_from(number.longLongValue()).ok()
}

/// Size of a path from the live size tree, if it has been scanned.
pub fn size_of(path: &Path) -> Option<u64> {
    ENGINE.size_of(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_scans_start_at_most_once_a_day() {
        let now = 10 * DAILY_REFRESH_AGE;
        let hours_ago = |hours: u64| Some(now - hours * 60 * 60);
        assert!(auto_scan_due(None, None, now));
        assert!(!auto_scan_due(hours_ago(23), None, now));
        assert!(auto_scan_due(hours_ago(24), None, now));
        // An interrupted attempt counts, even though the last finished scan is old.
        assert!(!auto_scan_due(hours_ago(72), hours_ago(1), now));
        assert!(auto_scan_due(hours_ago(72), hours_ago(24), now));
        // A clock set back must not start a scan.
        assert!(!auto_scan_due(Some(now + 60), None, now));
    }

    #[test]
    fn size_join_distinguishes_identically_named_children_and_skips_unmeasured_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut dir = folder_size::Dir::default();
        for i in 0..20 {
            let name = format!("parent-{i}");
            std::fs::create_dir_all(root.join(&name).join("child")).unwrap();
            let mut parent = folder_size::Dir::named(name.into());
            let mut child = folder_size::Dir::named("child".into());
            child.size = i + 10;
            parent.children.push(child);
            parent.finish();
            dir.children.push(parent);
        }
        std::fs::create_dir(root.join("unmeasured")).unwrap();
        dir.finish();
        let cache = SearchCache::walk_fs(root);
        let tree = folder_size::SizeTree {
            root_path: root.into(),
            root: dir,
            scanned_at: 1,
        };
        let sizes = indexed_sizes(&cache, &tree, || false);
        assert_eq!(sizes.len(), 41);
        for i in 0..20 {
            let id = cache
                .node_index_for_path(&root.join(format!("parent-{i}/child")))
                .unwrap();
            assert_eq!(sizes[&id], i + 10);
        }
        assert!(indexed_sizes(&cache, &tree, || true).is_empty());
    }

    #[test]
    fn unreadable_reasons_follow_errno() {
        assert_eq!(unreadable_reason(libc::EPERM), "protected");
        assert_eq!(unreadable_reason(libc::EACCES), "permission");
        assert_eq!(unreadable_reason(libc::ENOENT), "missing");
        assert_eq!(unreadable_reason(libc::EIO), "other");
    }

    #[test]
    fn mode_string_matches_ls() {
        assert_eq!(mode_string(libc::S_IFDIR as u32 | 0o700), "drwx------");
        assert_eq!(mode_string(libc::S_IFDIR as u32 | 0o755), "drwxr-xr-x");
        assert_eq!(mode_string(0o644), "-rw-r--r--");
    }

    #[test]
    fn root_user_resolves_by_uid() {
        assert_eq!(user_name(0).as_deref(), Some("root"));
    }
}
