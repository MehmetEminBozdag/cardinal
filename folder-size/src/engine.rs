//! Thread-safe engine: owns the size tree, runs scans in the background and
//! applies file-system change notifications incrementally.

#[cfg(test)]
mod activity_tests {
    use super::*;

    fn dir(name: &str, size: u64, complete: bool, children: Vec<Dir>) -> Dir {
        let mut dir = Dir::named(name.into());
        dir.files_size = size;
        dir.complete = complete;
        dir.children = children;
        dir.finish();
        dir
    }

    #[test]
    fn stopped_scan_keeps_old_sizes_where_it_did_not_finish() {
        let mut old = dir(
            "/root",
            0,
            false,
            vec![dir("a", 10, false, vec![]), dir("b", 20, false, vec![])],
        );
        // The stopped scan finished `a` (now 15) but not `b` (measured only 1 so far).
        let partial = dir(
            "/root",
            0,
            false,
            vec![dir("a", 15, true, vec![]), dir("b", 1, false, vec![])],
        );
        SizeTree::merge_partial(&mut old, partial);
        let size = |name: &str| old.child(name).unwrap().size;
        assert_eq!(size("a"), 15, "finished folder takes the new size");
        assert_eq!(size("b"), 20, "unfinished folder keeps the old size");
        assert_eq!(old.size, 35);
        assert_eq!(&*old.name, "/root");
    }

    #[test]
    fn stopped_parent_scan_is_filled_in_by_the_old_subtree() {
        // Old tree: /Users/me (home) fully scanned. Stopped scan of / reached /Users/me only
        // partly.
        let old_home = dir(
            "/Users/me",
            0,
            false,
            vec![dir("Movies", 500, false, vec![])],
        );
        let mut partial = dir(
            "/",
            0,
            false,
            vec![
                dir("Applications", 70, true, vec![]),
                dir("Users", 0, false, vec![dir("me", 3, false, vec![])]),
            ],
        );
        graft(&mut partial, &["Users".into(), "me".into()], old_home);
        partial.finish();
        let me = partial.child("Users").unwrap().child("me").unwrap();
        assert_eq!(&*me.name, "me");
        assert_eq!(me.child("Movies").unwrap().size, 500);
        assert_eq!(partial.size, 70 + me.size);
    }

    /// A scan that only ends when it is cancelled.
    fn endless(path: &Path, ctx: &ScanContext) -> Dir {
        while !ctx.is_cancelled() {
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        Dir::named(path.to_string_lossy().into())
    }

    fn wait_until(done: impl Fn() -> bool) {
        let started = Instant::now();
        while !done() {
            assert!(started.elapsed().as_secs() < 10, "timed out");
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
    }

    #[test]
    fn leaving_the_view_stops_incremental_work_but_not_the_running_scan() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let engine = Arc::new(SizeEngine::new(root.clone()));
        let incremental = engine.state.lock().work_cancel.clone();
        assert!(engine.launch_scan(root.clone(), false, ScanKind::Daily, endless));
        engine.set_active(false);
        assert!(incremental.load(Ordering::SeqCst));
        {
            let st = engine.state.lock();
            assert!(!st.running.as_ref().unwrap().ctx.is_cancelled());
        }
        assert!(!engine.start_scan(root), "no new scan outside the view");
        engine.cancel_scan();
        wait_until(|| !engine.is_scanning());
    }

    #[test]
    fn a_replacement_scan_starts_even_after_leaving_the_view() {
        let tmp = tempfile::tempdir().unwrap();
        let (one, two) = (tmp.path().join("one"), tmp.path().join("two"));
        std::fs::create_dir_all(&one).unwrap();
        std::fs::create_dir_all(&two).unwrap();
        let engine = Arc::new(SizeEngine::new(one.clone()));
        assert!(engine.launch_scan(one, false, ScanKind::Idle, endless));
        assert!(engine.status().idle_scan);
        assert!(engine.switch_scan(two.clone(), false));
        engine.set_active(false);
        wait_until(|| engine.root_path().as_deref() == Some(two.as_path()));
        wait_until(|| !engine.is_scanning());
        assert!(!engine.status().partial);
    }

    #[test]
    fn opening_a_folder_keeps_the_automatic_scan_that_is_measuring_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        std::fs::create_dir_all(root.join("a")).unwrap();
        let engine = Arc::new(SizeEngine::new(root.clone()));
        assert!(engine.start_scan(root.clone()));
        wait_until(|| !engine.is_scanning());
        assert!(!engine.auto_scan_covers(&root));
        for (kind, kept) in [(ScanKind::Daily, true), (ScanKind::Requested, false)] {
            assert!(engine.launch_scan(root.clone(), false, kind, endless));
            assert_eq!(engine.auto_scan_covers(&root.join("a")), kept);
            assert!(!engine.auto_scan_covers(&root.join("missing")));
            engine.cancel_scan();
            wait_until(|| !engine.is_scanning());
        }
    }
}

use crate::{
    persist,
    scan::{self, ScanContext},
    suggest::{self, Suggestion},
    tree::{Dir, Listing, MAX_ITEMS, SizeTree, list_items},
};
use parking_lot::Mutex;
use rayon::prelude::*;
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tracing::info;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Idle,
    Scanning,
    Ready,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub phase: Phase,
    /// Root of the tree being shown (or being scanned when there is none yet).
    pub root_path: Option<String>,
    pub scanning_path: Option<String>,
    pub scanned_files: u64,
    pub scanned_dirs: u64,
    pub scanned_bytes: u64,
    pub total_size: u64,
    pub total_files: u64,
    pub unreadable_count: u64,
    /// Unix seconds of the last full scan of the root.
    pub scanned_at: Option<u64>,
    pub last_scan_ms: Option<u64>,
    /// True while the tree comes from the on-disk snapshot and has not been
    /// rescanned in this session.
    pub from_snapshot: bool,
    /// The tree includes a scan the user stopped: some folders keep older sizes.
    pub partial: bool,
    /// The running scan is the slow automatic one; a requested scan may replace it.
    pub idle_scan: bool,
    /// Directories waiting for an incremental refresh.
    pub pending_updates: usize,
    /// Changed subtrees too large for an incremental refresh; they wait for the next scan.
    pub outdated_folders: usize,
    /// Increases whenever the tree changes; the UI refetches on change.
    pub version: u64,
    /// Size of `~/.Trash` when it is inside the scanned tree. Items moved to
    /// the Trash only free disk space once the Trash is emptied.
    pub trash_size: Option<u64>,
}

/// Why a full scan runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScanKind {
    /// The user asked for it.
    Requested,
    /// Automatic refresh at normal speed while the size view is open.
    Daily,
    /// Automatic refresh on one low-priority thread.
    Idle,
}

struct Running {
    path: PathBuf,
    kind: ScanKind,
    ctx: Arc<ScanContext>,
    cancel: Arc<AtomicBool>,
    /// Pending changes inside `path` when the scan started; a successful scan covers them.
    covered: Vec<PathBuf>,
    /// The user stopped this scan: keep what it measured instead of discarding it.
    keep_partial: Arc<AtomicBool>,
}

#[derive(Default)]
struct State {
    paused: bool,
    work_cancel: Arc<AtomicBool>,
    /// Scan that replaces the running one as soon as it has wound down.
    pending_scan: Option<PathBuf>,
    /// The pending scan may list cloud folders that are not downloaded.
    pending_cloud: bool,
    /// The tree is the merged result of a scan the user stopped.
    partial: bool,
    tree: Option<SizeTree>,
    running: Option<Running>,
    from_snapshot: bool,
    last_scan_ms: Option<u64>,
    /// Bumped when the whole tree is replaced; stale incremental work is dropped.
    generation: u64,
    /// path -> deep (true: rescan subtree, false: re-read direct entries).
    dirty: BTreeMap<PathBuf, bool>,
    /// Tree changed since the last snapshot write.
    unsaved: bool,
    /// Folders of the tree measured by a cloud scan (which also lists cloud folders that are
    /// not downloaded), with the Unix seconds of that scan.
    cloud_scans: BTreeMap<PathBuf, u64>,
    /// Folders of the tree rescanned on their own since its full scan, with the Unix seconds.
    folder_scans: BTreeMap<PathBuf, u64>,
    /// The previous tree, kept when a scan of an unrelated root replaced it, so switching
    /// back to it does not scan again.
    shelf: Option<Shelved>,
}

struct Shelved {
    tree: SizeTree,
    cloud_scans: BTreeMap<PathBuf, u64>,
    folder_scans: BTreeMap<PathBuf, u64>,
    dirty: BTreeMap<PathBuf, bool>,
}

/// Records a change in a dirty map whose tree has `root` as root.
fn mark_dirty(dirty: &mut BTreeMap<PathBuf, bool>, root: &Path, path: &Path, deep: bool) {
    if path.ancestors().any(|dir| dirty.get(dir) == Some(&true)) {
        return;
    }
    if dirty.len() >= MAX_DIRTY {
        coalesce(dirty, root);
        return mark_dirty(dirty, root, path, deep);
    }
    let target = if deep || path == root {
        path.to_path_buf()
    } else {
        // The item itself changed: its parent's direct entries need a re-read.
        path.parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| path.to_path_buf())
    };
    let entry = dirty.entry(target).or_insert(false);
    *entry |= deep;
}

/// Makes room by merging the deepest changes into their parent folders, which then need a
/// rescan. Folders elsewhere keep their precise state.
fn coalesce(dirty: &mut BTreeMap<PathBuf, bool>, root: &Path) {
    let depth = |path: &Path| path.components().count();
    let floor = depth(root);
    let mut level = dirty.keys().map(|path| depth(path)).max().unwrap_or(floor);
    while dirty.len() > MAX_DIRTY / 2 && level > floor {
        level -= 1;
        for path in dirty
            .extract_if(.., |path, _| depth(path) > level)
            .map(|(path, _)| path)
            .collect::<Vec<_>>()
        {
            dirty.insert(path.components().take(level).collect(), true);
        }
    }
}

/// Most recent scan that measured `path`: the tree's full scan, or a cloud scan or rescan of
/// a folder around it.
fn measured_at(
    tree: &SizeTree,
    cloud_scans: &BTreeMap<PathBuf, u64>,
    folder_scans: &BTreeMap<PathBuf, u64>,
    path: &Path,
) -> u64 {
    cloud_scans
        .iter()
        .chain(folder_scans)
        .filter(|(scanned, _)| path.starts_with(scanned))
        .map(|(_, at)| *at)
        .fold(tree.scanned_at, u64::max)
}

/// True when `tree` shows `path` measured within `max_age_secs`; a cloud folder (`needs_cloud`)
/// counts only when a cloud scan measured it, since other scans skip what is not downloaded.
fn covers(
    tree: &SizeTree,
    cloud_scans: &BTreeMap<PathBuf, u64>,
    folder_scans: &BTreeMap<PathBuf, u64>,
    path: &Path,
    max_age_secs: u64,
    needs_cloud: bool,
) -> bool {
    if !tree.contains_dir(path) {
        return false;
    }
    let now = now_secs();
    if needs_cloud {
        cloud_scans.iter().any(|(scanned, at)| {
            path.starts_with(scanned) && now.saturating_sub(*at) < max_age_secs
        })
    } else {
        now.saturating_sub(measured_at(tree, cloud_scans, folder_scans, path)) < max_age_secs
    }
}

/// Cloud-scanned subtrees strictly inside `path`, to put back after a plain scan of `path`
/// (which does not enter cloud folders that are not downloaded) replaces them.
fn cloud_subtrees(
    tree: &SizeTree,
    cloud_scans: &BTreeMap<PathBuf, u64>,
    path: &Path,
) -> Vec<(PathBuf, u64, Dir)> {
    cloud_scans
        .iter()
        .filter(|(scanned, _)| scanned.starts_with(path) && scanned.as_path() != path)
        .filter_map(|(scanned, at)| Some((scanned.clone(), *at, tree.get(scanned)?.clone())))
        .collect()
}

pub struct SizeEngine {
    state: Mutex<State>,
    version: AtomicU64,
    home: PathBuf,
}

/// Above this many pending paths, changes are merged into their parent folders.
const MAX_DIRTY: usize = 5_000;

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderSize {
    pub size: u64,
    pub stale: bool,
    /// Some folder inside could not be read, so the real size may be larger.
    pub incomplete: bool,
    /// Unix seconds of the last scan that measured the folder.
    pub measured_at: u64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnreadableDir {
    pub path: PathBuf,
    pub errno: i32,
}

/// True when a pending change can alter `path`'s size: one inside it, or a deep rescan
/// queued for an ancestor.
fn dirty_affects(dirty: &BTreeMap<PathBuf, bool>, path: &Path) -> bool {
    let inside = dirty
        .range(path.to_path_buf()..)
        .next()
        .is_some_and(|(dirty, _)| dirty.starts_with(path));
    inside
        || path
            .ancestors()
            .skip(1)
            .any(|ancestor| dirty.get(ancestor) == Some(&true))
}

/// Puts `old` (a previously scanned subtree) at `relative` inside the stopped scan `dir`,
/// merged with whatever the stopped scan measured there.
fn graft(dir: &mut Dir, relative: &[String], old: Dir) {
    let Some((first, rest)) = relative.split_first() else {
        let partial = std::mem::take(dir);
        let name = partial.name.clone();
        *dir = old;
        SizeTree::merge_partial(dir, partial);
        dir.name = name;
        return;
    };
    if let Some(child) = dir.children.iter_mut().find(|c| &*c.name == first.as_str()) {
        graft(child, rest, old);
        child.finish();
    } else {
        let mut child = Dir::named(first.as_str().into());
        graft(&mut child, rest, old);
        child.finish();
        dir.children.push(child);
    }
    dir.finish();
}

fn collect_unreadable(dir: &Dir, path: &Path, limit: usize, out: &mut Vec<UnreadableDir>) {
    if out.len() >= limit || dir.unreadable_count == 0 {
        return;
    }
    if dir.unreadable {
        out.push(UnreadableDir {
            path: path.to_path_buf(),
            errno: dir.unreadable_errno,
        });
    }
    for child in &dir.children {
        collect_unreadable(child, &path.join(&*child.name), limit, out);
    }
}

impl SizeEngine {
    /// While inactive no new scan starts and incremental updates wait; changes stay pending.
    /// A full scan that is already running is never interrupted: it runs to completion.
    pub fn set_active(&self, active: bool) {
        let mut st = self.state.lock();
        if st.paused != active {
            return;
        }
        st.paused = !active;
        info!(active, "folder size scan activity changed");
        if active {
            st.work_cancel = Arc::new(AtomicBool::new(false));
        } else {
            st.work_cancel.store(true, Ordering::SeqCst);
        }
    }

    pub fn new(home: PathBuf) -> Self {
        Self {
            state: Mutex::new(State::default()),
            version: AtomicU64::new(0),
            home,
        }
    }

    fn bump(&self) {
        self.version.fetch_add(1, Ordering::SeqCst);
    }

    pub fn status(&self) -> Status {
        let st = self.state.lock();
        let (files, dirs, bytes) = st
            .running
            .as_ref()
            .map(|r| r.ctx.progress())
            .unwrap_or_default();
        let tree = st.tree.as_ref();
        let outdated_folders = st.dirty.values().filter(|deep| **deep).count();
        Status {
            phase: if st.running.is_some() {
                Phase::Scanning
            } else if tree.is_some() {
                Phase::Ready
            } else {
                Phase::Idle
            },
            root_path: tree
                .map(|t| t.root_path.to_string_lossy().into_owned())
                .or_else(|| {
                    st.running
                        .as_ref()
                        .map(|r| r.path.to_string_lossy().into_owned())
                }),
            scanning_path: st
                .running
                .as_ref()
                .map(|r| r.path.to_string_lossy().into_owned()),
            scanned_files: files,
            scanned_dirs: dirs,
            scanned_bytes: bytes,
            total_size: tree.map(|t| t.root.size).unwrap_or_default(),
            total_files: tree.map(|t| t.root.file_count).unwrap_or_default(),
            unreadable_count: tree.map(|t| t.root.unreadable_count).unwrap_or_default(),
            scanned_at: tree.map(|t| t.scanned_at),
            last_scan_ms: st.last_scan_ms,
            from_snapshot: st.from_snapshot,
            partial: st.partial,
            idle_scan: st
                .running
                .as_ref()
                .is_some_and(|running| running.kind == ScanKind::Idle),
            pending_updates: st.dirty.len() - outdated_folders,
            outdated_folders,
            version: self.version.load(Ordering::SeqCst),
            trash_size: tree
                .and_then(|t| t.get(&self.home.join(".Trash")))
                .map(|d| d.size),
        }
    }

    /// Starts a background scan of `path`. If `path` is inside the current
    /// tree only that subtree is rescanned; otherwise the tree is replaced.
    /// Returns false when a scan is already running.
    pub fn start_scan(self: &Arc<Self>, path: PathBuf) -> bool {
        self.start_scan_with(path, false)
    }

    /// Like [`Self::start_scan`], but also lists cloud folders that are not downloaded yet
    /// (names and sizes only), so their cloud size is known. For scans the user starts on a
    /// cloud folder.
    pub fn start_cloud_scan(self: &Arc<Self>, path: PathBuf) -> bool {
        self.start_scan_with(path, true)
    }

    /// The automatic once-a-day refresh while the size view is open.
    pub fn start_daily_scan(self: &Arc<Self>, path: PathBuf) -> bool {
        !self.is_paused() && self.launch_scan(path, false, ScanKind::Daily, scan::scan_tree_partial)
    }

    /// Automatic maintenance must never claim the interactive scan pool.
    pub fn start_idle_scan(self: &Arc<Self>, path: PathBuf) -> bool {
        !self.is_paused() && self.launch_scan(path, false, ScanKind::Idle, scan::scan_tree_idle)
    }

    fn start_scan_with(self: &Arc<Self>, path: PathBuf, materialize_cloud: bool) -> bool {
        !self.is_paused()
            && self.launch_scan(
                path,
                materialize_cloud,
                ScanKind::Requested,
                scan::scan_tree_partial,
            )
    }

    fn is_paused(&self) -> bool {
        self.state.lock().paused
    }

    /// An automatic scan is measuring `path` again and earlier sizes can be shown meanwhile,
    /// so opening the folder must not replace that scan.
    pub fn auto_scan_covers(&self, path: &Path) -> bool {
        let st = self.state.lock();
        st.running.as_ref().is_some_and(|running| {
            running.kind != ScanKind::Requested && path.starts_with(&running.path)
        }) && st.tree.as_ref().is_some_and(|tree| tree.contains_dir(path))
    }

    fn launch_scan(
        self: &Arc<Self>,
        path: PathBuf,
        materialize_cloud: bool,
        kind: ScanKind,
        scan_tree: fn(&Path, &ScanContext) -> Dir,
    ) -> bool {
        // A refresh inside a folder measured by a cloud scan stays a cloud scan, so its cloud
        // sizes are not lost.
        let materialize_cloud = materialize_cloud
            || self
                .state
                .lock()
                .cloud_scans
                .keys()
                .any(|scanned| path.starts_with(scanned));
        let cancel = Arc::new(AtomicBool::new(false));
        let ctx = Arc::new(
            ScanContext::new(&path, cancel.clone()).with_cloud_materialization(materialize_cloud),
        );
        {
            let mut st = self.state.lock();
            if st.running.is_some() {
                return false;
            }
            st.pending_scan = None;
            let covered = st
                .dirty
                .keys()
                .filter(|dirty| dirty.starts_with(&path))
                .cloned()
                .collect();
            st.running = Some(Running {
                path: path.clone(),
                kind,
                ctx: ctx.clone(),
                cancel,
                covered,
                keep_partial: Arc::new(AtomicBool::new(false)),
            });
        }
        self.bump();
        let engine = Arc::clone(self);
        std::thread::Builder::new()
            .name("folder-size-scan".into())
            .spawn(move || engine.run_scan(path, ctx, scan_tree))
            .is_ok()
    }

    /// A scan the user asked for while another runs: stop the running one (keeping what it
    /// measured) and start this one as soon as it has wound down.
    pub fn switch_scan(self: &Arc<Self>, path: PathBuf, materialize_cloud: bool) -> bool {
        {
            let mut st = self.state.lock();
            if st.paused {
                return false;
            }
            if let Some(running) = &st.running {
                running.keep_partial.store(true, Ordering::SeqCst);
                running.cancel.store(true, Ordering::SeqCst);
                st.pending_scan = Some(path);
                st.pending_cloud = materialize_cloud;
                drop(st);
                self.bump();
                return true;
            }
        }
        self.start_scan_with(path, materialize_cloud)
    }

    fn run_scan(
        self: &Arc<Self>,
        path: PathBuf,
        ctx: Arc<ScanContext>,
        scan_tree: fn(&Path, &ScanContext) -> Dir,
    ) {
        let started = Instant::now();
        let result = scan_tree(&path, &ctx);
        let elapsed = started.elapsed().as_millis() as u64;
        let mut st = self.state.lock();
        let running = st.running.take();
        let keep_partial = running
            .as_ref()
            .is_some_and(|r| r.keep_partial.load(Ordering::SeqCst));
        let covered = running.map(|r| r.covered).unwrap_or_default();
        st.last_scan_ms = Some(elapsed);
        if ctx.is_cancelled() {
            if keep_partial {
                Self::merge_stopped_scan(&mut st, path, result);
            }
            let next = st.pending_scan.take();
            let next_cloud = std::mem::take(&mut st.pending_cloud);
            drop(st);
            self.bump();
            // The user asked for this one, so it starts even if they left the view meanwhile.
            if let Some(next) = next {
                self.launch_scan(
                    next,
                    next_cloud,
                    ScanKind::Requested,
                    scan::scan_tree_partial,
                );
            }
            return;
        }
        let fresh = result;
        let cloud = ctx.materializes_cloud();
        let now = now_secs();
        let was_partial = std::mem::take(&mut st.partial);
        info!(path = %path.display(), ms = elapsed, size = fresh.size, cloud, "folder size scan finished");
        let in_tree = st
            .tree
            .as_ref()
            .is_some_and(|t| t.contains_dir(&path) && t.root_path != path);
        let kept = match st.tree.as_ref() {
            Some(tree) if !cloud => cloud_subtrees(tree, &st.cloud_scans, &path),
            _ => Vec::new(),
        };
        if in_tree {
            st.tree.as_mut().unwrap().replace(&path, fresh);
            st.cloud_scans
                .retain(|scanned, _| !scanned.starts_with(&path));
            st.folder_scans
                .retain(|scanned, _| !scanned.starts_with(&path));
            st.folder_scans.insert(path.clone(), now);
        } else {
            let old = st.tree.replace(SizeTree {
                root_path: path.clone(),
                root: fresh,
                scanned_at: now,
            });
            let old_scans = std::mem::take(&mut st.cloud_scans);
            let old_folder_scans = std::mem::take(&mut st.folder_scans);
            // An unrelated root (not inside the new one) is kept for switching back.
            if let Some(old) = old
                && !old.root_path.starts_with(&path)
                && !was_partial
            {
                let root = old.root_path.clone();
                let dirty = st
                    .dirty
                    .extract_if(.., |dirty, _| dirty.starts_with(&root))
                    .collect();
                st.shelf = Some(Shelved {
                    tree: old,
                    cloud_scans: old_scans,
                    folder_scans: old_folder_scans,
                    dirty,
                });
            }
            st.generation += 1;
            st.from_snapshot = false;
        }
        if cloud {
            st.cloud_scans.insert(path.clone(), now);
        }
        let state = &mut *st;
        let tree = state.tree.as_mut().unwrap();
        for (scanned, at, dir) in kept {
            if tree.replace(&scanned, dir) {
                state.cloud_scans.insert(scanned, at);
            }
        }
        // A tree that now covers the shelved one makes it redundant.
        if st
            .shelf
            .as_ref()
            .is_some_and(|s| s.tree.root_path.starts_with(&path))
        {
            st.shelf = None;
        }
        // Changes recorded before the scan started are now reflected in the tree.
        for path in covered {
            st.dirty.remove(&path);
        }
        st.unsaved = true;
        drop(st);
        self.bump();
    }

    /// Stops the running scan at the user's request; what it measured so far is merged with
    /// the earlier results.
    pub fn cancel_scan(&self) {
        let mut st = self.state.lock();
        st.pending_scan = None;
        if let Some(running) = &st.running {
            running.keep_partial.store(true, Ordering::SeqCst);
            running.cancel.store(true, Ordering::SeqCst);
        }
    }

    fn merge_stopped_scan(st: &mut State, path: PathBuf, partial: Dir) {
        let mut partial = partial;
        // What a stopped scan measured is not a complete cloud measurement.
        st.cloud_scans
            .retain(|scanned, _| !scanned.starts_with(&path));
        match st.tree.as_mut() {
            // Stopped inside the current tree: refresh what was finished, keep the rest.
            Some(tree) if tree.contains_dir(&path) => {
                tree.merge_at(&path, partial);
            }
            // Stopped on a parent of the current tree (Home, then Whole Disk): the old tree
            // fills in wherever the stopped scan did not get to.
            Some(tree) if tree.root_path.starts_with(&path) => {
                let old = std::mem::take(&mut tree.root);
                let old_root = tree.root_path.clone();
                let relative: Vec<String> = old_root
                    .strip_prefix(&path)
                    .map(|rest| {
                        rest.components()
                            .map(|c| c.as_os_str().to_string_lossy().into_owned())
                            .collect()
                    })
                    .unwrap_or_default();
                graft(&mut partial, &relative, old);
                partial.finish();
                *tree = SizeTree {
                    root_path: path,
                    root: partial,
                    scanned_at: tree.scanned_at,
                };
                st.generation += 1;
            }
            _ => {
                st.tree = Some(SizeTree {
                    root_path: path,
                    root: partial,
                    scanned_at: now_secs(),
                });
                st.cloud_scans.clear();
                st.folder_scans.clear();
                st.generation += 1;
            }
        }
        st.partial = true;
        st.from_snapshot = false;
        st.unsaved = true;
    }

    pub fn is_scanning(&self) -> bool {
        self.state.lock().running.is_some()
    }

    /// Directory listing for the size view. `nested` adds one more level for the treemap.
    pub fn listing(&self, path: &Path, nested: bool) -> Option<Listing> {
        let st = self.state.lock();
        let tree = st.tree.as_ref()?;
        let dir = tree.get(path)?;
        Some(Listing {
            path: path.to_string_lossy().into_owned(),
            root_path: tree.root_path.to_string_lossy().into_owned(),
            size: dir.size,
            logical_size: dir.logical_size,
            cloud_only_count: dir.cloud_only_count,
            file_count: dir.file_count,
            unreadable_count: dir.unreadable_count,
            items: list_items(dir, path, MAX_ITEMS, nested),
        })
    }

    pub fn suggestions(&self) -> Vec<Suggestion> {
        let st = self.state.lock();
        st.tree
            .as_ref()
            .map(|t| suggest::compute(&t.root, &t.root_path, &self.home))
            .unwrap_or_default()
    }

    /// Records a file-system change. Cheap; the work happens in [`Self::process_pending`].
    pub fn note_change(&self, path: &Path, deep: bool) {
        let mut st = self.state.lock();
        let st = &mut *st;
        if let Some(tree) = st.tree.as_ref()
            && path.starts_with(&tree.root_path)
        {
            mark_dirty(&mut st.dirty, &tree.root_path, path, deep);
        }
        // The shelved tree keeps its own changes, applied when it is shown again.
        if let Some(shelf) = st.shelf.as_mut()
            && path.starts_with(&shelf.tree.root_path)
        {
            mark_dirty(&mut shelf.dirty, &shelf.tree.root_path, path, deep);
        }
    }

    /// Shows `path` from an earlier scan instead of scanning it again: the current tree or
    /// the shelved one (which then becomes current) when it measured `path` within
    /// `max_age_secs`. `needs_cloud`: `path` is in a cloud folder.
    pub fn reuse(&self, path: &Path, max_age_secs: u64, needs_cloud: bool) -> bool {
        let mut st = self.state.lock();
        if st.partial {
            return false;
        }
        if st.tree.as_ref().is_some_and(|t| {
            covers(
                t,
                &st.cloud_scans,
                &st.folder_scans,
                path,
                max_age_secs,
                needs_cloud,
            )
        }) {
            return true;
        }
        // A running scan would land in the restored tree; scan instead.
        if st.running.is_some()
            || !st.shelf.as_ref().is_some_and(|s| {
                covers(
                    &s.tree,
                    &s.cloud_scans,
                    &s.folder_scans,
                    path,
                    max_age_secs,
                    needs_cloud,
                )
            })
        {
            return false;
        }
        let shelf = st.shelf.take().unwrap();
        if let Some(tree) = st.tree.take() {
            let root = tree.root_path.clone();
            let dirty = st
                .dirty
                .extract_if(.., |dirty, _| dirty.starts_with(&root))
                .collect();
            let cloud_scans = std::mem::take(&mut st.cloud_scans);
            let folder_scans = std::mem::take(&mut st.folder_scans);
            st.shelf = Some(Shelved {
                tree,
                cloud_scans,
                folder_scans,
                dirty,
            });
        }
        info!(root = %shelf.tree.root_path.display(), "showing the earlier folder size tree again");
        st.tree = Some(shelf.tree);
        st.cloud_scans = shelf.cloud_scans;
        st.folder_scans = shelf.folder_scans;
        for (path, deep) in shelf.dirty {
            *st.dirty.entry(path).or_insert(false) |= deep;
        }
        st.generation += 1;
        st.from_snapshot = false;
        st.unsaved = true;
        drop(st);
        self.bump();
        true
    }

    /// Removes an item right away (used after Move to Trash succeeded).
    pub fn forget(&self, path: &Path) {
        let mut st = self.state.lock();
        let removed = st.tree.as_mut().is_some_and(|t| t.remove(path));
        if removed {
            st.unsaved = true;
            drop(st);
            self.bump();
        }
    }

    /// Re-reads the folders that changed. Larger changes (whole subtrees) stay marked as
    /// outdated until the next scan: they must not trigger one by themselves. Returns the number of directories refreshed.
    pub fn process_pending(self: &Arc<Self>) -> usize {
        let (batch, generation, root, cancel) = {
            let mut st = self.state.lock();
            if st.paused || st.running.is_some() {
                return 0;
            }
            let Some(root) = st.tree.as_ref().map(|tree| tree.root_path.clone()) else {
                return 0;
            };
            let changed: Vec<PathBuf> = st
                .dirty
                .extract_if(.., |_, deep| !*deep)
                .map(|(path, _)| path)
                .collect();
            // Map each change to the deepest directory that exists in the tree.
            let tree = st.tree.as_ref().unwrap();
            let batch: BTreeSet<PathBuf> = changed
                .into_iter()
                .filter_map(|path| {
                    if tree.contains_dir(&path) {
                        Some(path)
                    } else {
                        tree.nearest_existing(&path)
                    }
                })
                .collect();
            (batch, st.generation, root, st.work_cancel.clone())
        };

        let count = batch.len();
        for path in &batch {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            self.refresh_shallow(path, generation, &root, cancel.clone());
        }
        if cancel.load(Ordering::SeqCst) {
            let mut st = self.state.lock();
            for path in batch {
                st.dirty.entry(path).or_insert(false);
            }
            return 0;
        }
        if count > 0 {
            self.bump();
        }
        count
    }

    /// Re-reads one directory's direct entries; new subdirectories are scanned
    /// fully, vanished ones are dropped, unchanged subtrees are kept.
    fn refresh_shallow(&self, path: &Path, generation: u64, root: &Path, cancel: Arc<AtomicBool>) {
        let known: Vec<Box<str>> = {
            let st = self.state.lock();
            match st.tree.as_ref().and_then(|t| t.get(path)) {
                Some(dir) => dir.children.iter().map(|c| c.name.clone()).collect(),
                None => return,
            }
        };
        let ctx = ScanContext::new(root, cancel);
        let entries = scan::read_entries(path, &ctx);
        let new_children: Vec<Dir> = scan::in_scan_pool(|| {
            entries
                .subdirs
                .par_iter()
                .filter(|name| !known.contains(name))
                .map(|name| scan::scan_dir(&path.join(&**name), name.clone(), &ctx))
                .collect()
        });
        let mut st = self.state.lock();
        if st.generation != generation || st.paused || ctx.is_cancelled() {
            return;
        }
        if let Some(tree) = st.tree.as_mut()
            && tree.update(path, |dir| dir.apply_shallow(entries, new_children))
        {
            st.unsaved = true;
        }
    }

    /// Writes the snapshot if the tree changed since the last write.
    pub fn save_if_changed(&self, file: &Path) -> anyhow::Result<bool> {
        let tree = {
            let mut st = self.state.lock();
            if !st.unsaved || st.running.is_some() {
                return Ok(false);
            }
            let Some(tree) = st.tree.clone() else {
                return Ok(false);
            };
            st.unsaved = false;
            (tree, st.cloud_scans.clone(), st.folder_scans.clone())
        };
        persist::write(file, &tree.0, &tree.1, &tree.2)?;
        Ok(true)
    }

    /// Loads a snapshot written by [`Self::save_if_changed`]. The UI shows it
    /// at once. Changes made while the app was closed arrive as replayed FSEvents.
    pub fn load(&self, file: &Path) -> anyhow::Result<bool> {
        let (tree, cloud_scans, folder_scans) = persist::read(file)?;
        let mut st = self.state.lock();
        if st.tree.is_some() || st.running.is_some() {
            return Ok(false);
        }
        st.tree = Some(tree);
        st.cloud_scans = cloud_scans;
        st.folder_scans = folder_scans;
        st.from_snapshot = true;
        st.generation += 1;
        drop(st);
        self.bump();
        Ok(true)
    }

    /// Read the current tree without cloning it. The callback holds the state
    /// lock and must not perform I/O or call back into the engine.
    pub fn with_size_tree<T>(&self, read: impl FnOnce(&SizeTree) -> T) -> Option<T> {
        self.state.lock().tree.as_ref().map(read)
    }

    /// Size of a directory or big file from the current tree, if it is known.
    pub fn size_of(&self, path: &Path) -> Option<u64> {
        let st = self.state.lock();
        let tree = st.tree.as_ref()?;
        if let Some(dir) = tree.get(path) {
            return Some(dir.size);
        }
        let name = path.file_name()?.to_string_lossy();
        let parent = tree.get(path.parent()?)?;
        parent
            .files
            .iter()
            .find(|f| *f.name == *name)
            .map(|f| f.size)
    }

    /// Sizes of directories for the search view, in input order (`None`: not in the tree).
    /// A size is `stale` when changes inside the folder have not been applied yet or it was
    /// last measured more than `max_age_secs` ago.
    pub fn folder_sizes(&self, paths: &[PathBuf], max_age_secs: u64) -> Vec<Option<FolderSize>> {
        let st = self.state.lock();
        let Some(tree) = st.tree.as_ref() else {
            return vec![None; paths.len()];
        };
        let now = now_secs();
        paths
            .iter()
            .map(|path| {
                let dir = tree.get(path)?;
                let measured_at = measured_at(tree, &st.cloud_scans, &st.folder_scans, path);
                Some(FolderSize {
                    size: dir.size,
                    stale: now.saturating_sub(measured_at) > max_age_secs
                        || dirty_affects(&st.dirty, path),
                    incomplete: dir.unreadable_count > 0,
                    measured_at,
                })
            })
            .collect()
    }

    /// Nested boxes for the column view, `depth` levels below `path`.
    pub fn tree_nodes(
        &self,
        path: &Path,
        depth: usize,
        min_size: u64,
        max_nodes: usize,
    ) -> Option<crate::tree::TreeNode> {
        let st = self.state.lock();
        let dir = st.tree.as_ref()?.get(path)?;
        let mut budget = max_nodes;
        Some(crate::tree::tree_nodes(
            dir,
            path,
            depth,
            min_size,
            &mut budget,
        ))
    }

    /// Folders that could not be read, at most `limit`, plus how many there are in total.
    pub fn unreadable_dirs(&self, limit: usize) -> (Vec<UnreadableDir>, u64) {
        let st = self.state.lock();
        let Some(tree) = st.tree.as_ref() else {
            return (Vec::new(), 0);
        };
        let mut out = Vec::new();
        collect_unreadable(&tree.root, &tree.root_path, limit, &mut out);
        (out, tree.root.unreadable_count)
    }

    pub fn root_path(&self) -> Option<PathBuf> {
        self.state.lock().tree.as_ref().map(|t| t.root_path.clone())
    }
}
