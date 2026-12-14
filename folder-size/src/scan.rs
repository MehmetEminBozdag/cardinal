//! Parallel directory scanner measuring *allocated* size (what `du` reports).
//!
//! On APFS/HFS+ it uses `getattrlistbulk(2)`, which returns name, type, inode,
//! link count and allocated size for many entries in a single syscall. Other
//! file systems fall back to `readdir` + `lstat`.

use crate::tree::{Dir, FileEntry};
use parking_lot::Mutex;
use rayon::prelude::*;
use std::{
    collections::HashSet,
    ffi::{CStr, CString, OsStr},
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

/// Files at or above this allocated size are kept individually in the tree;
/// smaller ones are only counted (keeps memory flat on million-file trees).
pub const BIG_FILE_THRESHOLD: u64 = 1 << 20;

/// Paths skipped when scanning `/`: other volumes and firmlink duplicates.
const SYSTEM_ROOT_EXCLUDES: &[&str] = &[
    "/System/Volumes",
    "/Volumes",
    "/dev",
    "/net",
    "/home",
    "/Network",
    "/cores",
];

// Not exported by the libc crate.
const ATTR_CMN_ERROR: libc::attrgroup_t = 0x2000_0000;
const VREG: u32 = 1;
/// `SF_DATALESS` from `<sys/stat.h>`: a cloud (File Provider) item whose content is not on disk.
pub const SF_DATALESS: u32 = 0x4000_0000;
const VDIR: u32 = 2;
const BULK_BUFFER_SIZE: usize = 128 * 1024;

/// Shared state of one scan: cancellation, progress counters, hard-link set.
pub struct ScanContext {
    system_root: bool,
    /// Enter cloud folders that are not downloaded yet. Listing one makes its provider
    /// (Google Drive, iCloud, …) fetch the folder's entries — names and sizes, never file
    /// contents — which also produces a burst of file-system events. Only scans the user
    /// starts on a cloud folder do that; every other scan counts such folders as cloud-only.
    materialize_cloud: bool,
    root_dev: Option<libc::dev_t>,
    cancel: Arc<AtomicBool>,
    pub files: AtomicU64,
    pub dirs: AtomicU64,
    pub bytes: AtomicU64,
    seen_links: Mutex<HashSet<(libc::dev_t, u64)>>,
}

impl ScanContext {
    pub fn new(root: &Path, cancel: Arc<AtomicBool>) -> Self {
        let system_root = root == Path::new("/");
        let root_dev = std::fs::symlink_metadata(root)
            .ok()
            .map(|m| m.dev() as libc::dev_t);
        Self {
            system_root,
            materialize_cloud: false,
            root_dev,
            cancel,
            files: AtomicU64::new(0),
            dirs: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            seen_links: Mutex::new(HashSet::new()),
        }
    }

    pub fn with_cloud_materialization(mut self, materialize: bool) -> Self {
        self.materialize_cloud = materialize;
        self
    }

    /// True when this scan enters cloud folders that are not downloaded.
    pub fn materializes_cloud(&self) -> bool {
        self.materialize_cloud
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    pub fn progress(&self) -> (u64, u64, u64) {
        (
            self.files.load(Ordering::Relaxed),
            self.dirs.load(Ordering::Relaxed),
            self.bytes.load(Ordering::Relaxed),
        )
    }

    fn first_link(&self, dev: libc::dev_t, ino: u64) -> bool {
        self.seen_links.lock().insert((dev, ino))
    }
}

/// Direct entries of one directory.
#[cfg(test)]
mod cancellation_tests {
    use super::*;

    #[test]
    fn edeadlk_means_cloud_only_not_unreadable() {
        let mut out = Entries::default();
        mark_unreadable(&mut out, libc::EDEADLK);
        assert!(out.cloud_only);
        assert!(!out.unreadable);
        let mut out = Entries::default();
        mark_unreadable(&mut out, libc::EACCES);
        assert!(out.unreadable);
        assert!(!out.cloud_only);
    }

    #[test]
    fn cancelled_direct_read_does_not_enumerate_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("file"), b"test").unwrap();
        let ctx = ScanContext::new(dir.path(), Arc::new(AtomicBool::new(true)));
        assert_eq!(read_entries(dir.path(), &ctx).direct_files, 0);
    }
}

/// Direct entries of one directory.
#[derive(Debug, Default)]
pub struct Entries {
    pub unreadable: bool,
    /// `errno` of the failure when `unreadable` (EPERM: macOS privacy/SIP, EACCES: POSIX).
    pub unreadable_errno: i32,
    /// Cloud folder that is not on this Mac; it was not entered (see `materialize_cloud`).
    pub cloud_only: bool,
    /// Logical size of direct files (what they take in the cloud / when fully downloaded).
    pub files_logical: u64,
    /// Directory lives on another volume and was not entered.
    pub skipped: bool,
    pub files_size: u64,
    pub direct_files: u64,
    pub big_files: Vec<FileEntry>,
    pub subdirs: Vec<Box<str>>,
}

/// Size scans run on their own pool, below the search's priority. On rayon's global pool a
/// whole-disk scan took every core that searches and sorts also run on, so typing a query
/// while it ran gave results many seconds late.
static SCAN_POOL: std::sync::LazyLock<rayon::ThreadPool> = std::sync::LazyLock::new(|| {
    let threads = std::thread::available_parallelism()
        .map_or(2, |n| n.get() / 2)
        .max(2);
    rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .thread_name(|index| format!("folder-size-scan-{index}"))
        .start_handler(|_| {
            // SAFETY: only changes the scheduling class of the calling (new) thread.
            unsafe {
                libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
            }
        })
        .build()
        .expect("failed to build folder size scan pool")
});

/// Runs `f` (and any rayon work inside it) on the scan pool.
pub fn in_scan_pool<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    SCAN_POOL.install(f)
}

/// Scans `path` recursively. Returns `None` when cancelled.
pub fn scan_tree(path: &Path, ctx: &ScanContext) -> Option<Dir> {
    let dir = scan_tree_partial(path, ctx);
    (!ctx.is_cancelled()).then_some(dir)
}

/// Like [`scan_tree`] but keeps what was measured before a cancellation; directories that
/// were not finished have `complete == false`.
pub fn scan_tree_partial(path: &Path, ctx: &ScanContext) -> Dir {
    let name: Box<str> = path.to_string_lossy().into();
    in_scan_pool(|| scan_dir(path, name, ctx))
}

/// Called on the engine's dedicated, short-lived scan thread. Use the same
/// accounting and cancellation checks without scheduling any Rayon work.
pub(crate) fn scan_tree_idle(path: &Path, ctx: &ScanContext) -> Dir {
    // SAFETY: this changes only the priority of the calling scan thread.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_BACKGROUND, 0);
    }
    scan_dir_inner::<false>(path, path.to_string_lossy().into(), ctx)
}

/// Scans one directory and everything below it (in parallel).
pub fn scan_dir(path: &Path, name: Box<str>, ctx: &ScanContext) -> Dir {
    scan_dir_inner::<true>(path, name, ctx)
}

fn scan_dir_inner<const PARALLEL: bool>(path: &Path, name: Box<str>, ctx: &ScanContext) -> Dir {
    if ctx.is_cancelled() {
        return Dir::named(name);
    }
    let entries = read_entries(path, ctx);
    let visit = |sub: &str| scan_dir_inner::<PARALLEL>(&path.join(sub), sub.into(), ctx);
    let children: Vec<Dir> = if PARALLEL {
        entries.subdirs.par_iter().map(|sub| visit(sub)).collect()
    } else {
        entries
            .subdirs
            .iter()
            .take_while(|_| !ctx.is_cancelled())
            .map(|sub| visit(sub))
            .collect()
    };
    let mut dir = Dir::from_entries(name, entries);
    dir.complete = !ctx.is_cancelled() && children.iter().all(|child| child.complete);
    dir.children = children;
    dir.finish();
    dir
}

/// Reads the direct entries of `path` (no recursion).
pub fn read_entries(path: &Path, ctx: &ScanContext) -> Entries {
    let mut out = Entries::default();
    if ctx.is_cancelled() {
        return out;
    }
    let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
        mark_unreadable(&mut out, libc::EINVAL);
        return out;
    };
    let fd = unsafe {
        libc::open(
            cpath.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        mark_unreadable(&mut out, last_errno());
        return out;
    }
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let dev = if unsafe { libc::fstat(fd, &mut st) } == 0 {
        st.st_dev
    } else {
        0
    };
    // Opening a dataless folder is harmless; enumerating it would make the provider fetch it.
    if !ctx.materialize_cloud && st.st_flags & SF_DATALESS != 0 {
        unsafe { libc::close(fd) };
        out.cloud_only = true;
        return out;
    }
    if !ctx.system_root && ctx.root_dev.is_some_and(|root| root != dev) {
        unsafe { libc::close(fd) };
        out.skipped = true;
        return out;
    }

    let bulk_ok = read_bulk(fd, dev, path, ctx, &mut out);
    unsafe { libc::close(fd) };
    if !bulk_ok {
        out = Entries::default();
        read_posix(path, dev, ctx, &mut out);
    }
    out.big_files.sort_unstable_by(|a, b| b.size.cmp(&a.size));
    ctx.files.fetch_add(out.direct_files, Ordering::Relaxed);
    ctx.bytes.fetch_add(out.files_size, Ordering::Relaxed);
    ctx.dirs.fetch_add(1, Ordering::Relaxed);
    out
}

fn last_errno() -> i32 {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
}

fn mark_unreadable(out: &mut Entries, errno: i32) {
    // With dataless materialization disabled for the process, reading a cloud-only folder
    // fails with EDEADLK: that is a folder in the cloud, not an unreadable one.
    if errno == libc::EDEADLK {
        out.cloud_only = true;
        return;
    }
    out.unreadable = true;
    out.unreadable_errno = errno;
}

fn push_dir(path: &Path, name: &[u8], ctx: &ScanContext, out: &mut Entries) {
    let name = OsStr::from_bytes(name);
    if ctx.system_root {
        let full = path.join(name);
        if SYSTEM_ROOT_EXCLUDES.iter().any(|ex| full == Path::new(ex)) {
            return;
        }
    }
    out.subdirs.push(name.to_string_lossy().into());
}

#[allow(clippy::too_many_arguments)]
fn push_file(
    name: &[u8],
    alloc: u64,
    logical: u64,
    regular: bool,
    links: u32,
    dev: libc::dev_t,
    ino: u64,
    ctx: &ScanContext,
    out: &mut Entries,
) {
    // A hard-linked file is counted once (both sizes), at the first path that reaches it.
    let duplicate = regular && links > 1 && !ctx.first_link(dev, ino);
    let (alloc, logical) = if duplicate { (0, 0) } else { (alloc, logical) };
    out.direct_files += 1;
    out.files_size += alloc;
    out.files_logical += logical;
    if alloc.max(logical) >= BIG_FILE_THRESHOLD {
        out.big_files.push(FileEntry {
            name: OsStr::from_bytes(name).to_string_lossy().into(),
            size: alloc,
            logical,
        });
    }
}

/// Returns false when the file system does not support `getattrlistbulk`.
fn read_bulk(fd: i32, dev: libc::dev_t, path: &Path, ctx: &ScanContext, out: &mut Entries) -> bool {
    let mut attrs: libc::attrlist = unsafe { std::mem::zeroed() };
    attrs.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    attrs.commonattr = libc::ATTR_CMN_RETURNED_ATTRS
        | ATTR_CMN_ERROR
        | libc::ATTR_CMN_NAME
        | libc::ATTR_CMN_OBJTYPE
        | libc::ATTR_CMN_FILEID;
    attrs.fileattr =
        libc::ATTR_FILE_LINKCOUNT | libc::ATTR_FILE_TOTALSIZE | libc::ATTR_FILE_ALLOCSIZE;

    let mut buf = vec![0u8; BULK_BUFFER_SIZE];
    let mut first = true;
    loop {
        if ctx.is_cancelled() {
            return true;
        }
        let count = unsafe {
            libc::getattrlistbulk(
                fd,
                (&mut attrs as *mut libc::attrlist).cast(),
                buf.as_mut_ptr().cast(),
                buf.len(),
                0,
            )
        };
        if count < 0 {
            if first {
                return false;
            }
            mark_unreadable(out, last_errno());
            return true;
        }
        first = false;
        if count == 0 {
            return true;
        }
        let mut entry = buf.as_ptr();
        for _ in 0..count {
            unsafe {
                let len = (entry as *const u32).read_unaligned() as usize;
                let mut p = entry.add(4);
                let returned = (p as *const libc::attribute_set_t).read_unaligned();
                p = p.add(size_of::<libc::attribute_set_t>());

                let mut error = 0u32;
                if returned.commonattr & ATTR_CMN_ERROR != 0 {
                    error = (p as *const u32).read_unaligned();
                    p = p.add(4);
                }
                let mut name: &[u8] = &[];
                if returned.commonattr & libc::ATTR_CMN_NAME != 0 {
                    let offset = (p as *const i32).read_unaligned();
                    name = CStr::from_ptr(p.offset(offset as isize).cast()).to_bytes();
                    p = p.add(size_of::<libc::attrreference_t>());
                }
                let mut obj_type = 0u32;
                if returned.commonattr & libc::ATTR_CMN_OBJTYPE != 0 {
                    obj_type = (p as *const u32).read_unaligned();
                    p = p.add(4);
                }
                let mut ino = 0u64;
                if returned.commonattr & libc::ATTR_CMN_FILEID != 0 {
                    ino = (p as *const u64).read_unaligned();
                    p = p.add(8);
                }
                let mut links = 1u32;
                if returned.fileattr & libc::ATTR_FILE_LINKCOUNT != 0 {
                    links = (p as *const u32).read_unaligned();
                    p = p.add(4);
                }
                // Attributes come in bit order: LINKCOUNT, TOTALSIZE, ALLOCSIZE.
                let mut logical = 0u64;
                if returned.fileattr & libc::ATTR_FILE_TOTALSIZE != 0 {
                    logical = (p as *const i64).read_unaligned().max(0) as u64;
                    p = p.add(8);
                }
                let mut alloc = 0u64;
                if returned.fileattr & libc::ATTR_FILE_ALLOCSIZE != 0 {
                    alloc = (p as *const i64).read_unaligned().max(0) as u64;
                }

                if error == 0 && !name.is_empty() {
                    if obj_type == VDIR {
                        push_dir(path, name, ctx, out);
                    } else {
                        push_file(
                            name,
                            alloc,
                            logical,
                            obj_type == VREG,
                            links,
                            dev,
                            ino,
                            ctx,
                            out,
                        );
                    }
                }
                entry = entry.add(len);
            }
        }
    }
}

fn read_posix(path: &Path, dev: libc::dev_t, ctx: &ScanContext, out: &mut Entries) {
    let iter = match std::fs::read_dir(path) {
        Ok(iter) => iter,
        Err(error) => {
            mark_unreadable(out, error.raw_os_error().unwrap_or(0));
            return;
        }
    };
    for entry in iter.flatten() {
        if ctx.is_cancelled() {
            break;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let name = entry.file_name();
        if meta.is_dir() {
            push_dir(path, name.as_bytes(), ctx, out);
        } else {
            push_file(
                name.as_bytes(),
                meta.blocks() * 512,
                meta.len(),
                meta.is_file(),
                meta.nlink() as u32,
                dev,
                meta.ino(),
                ctx,
                out,
            );
        }
    }
}

/// Full path of a child entry.
pub fn child_path(parent: &Path, name: &str) -> PathBuf {
    parent.join(name)
}
