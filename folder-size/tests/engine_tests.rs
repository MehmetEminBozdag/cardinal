use folder_size::{ItemKind, Level, Phase, SizeEngine};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::{Duration, Instant},
};

const MB: usize = 1 << 20;

#[test]
fn inactive_event_backlog_is_bounded_and_replayed() {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    write(&root, "existing", 1000);
    let engine = scanned(&root);
    engine.set_active(false);
    for index in 0..6000 {
        engine.note_change(&root.join(format!("dir-{index}/file")), false);
    }
    assert!(engine.status().pending_updates <= 5000);
    let before = engine.status().total_size;
    assert!(engine.status().outdated_folders > 0);
    write(&root, "added", 2 * MB);
    engine.set_active(true);
    // Too many changes mark the folder as outdated; only a requested scan reads it again.
    assert_eq!(engine.process_pending(), 0);
    assert!(!engine.is_scanning());
    assert_eq!(engine.status().total_size, before);
    assert!(engine.start_scan(root.clone()));
    wait_ready(&engine);
    assert!(engine.status().total_size > before);
    assert_eq!(engine.status().outdated_folders, 0);
}

#[test]
fn many_changes_in_one_folder_leave_other_folders_current() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    engine.set_active(false);
    for index in 0..6000 {
        engine.note_change(&root.join(format!("b/c/dir-{index}/file")), false);
    }
    let sizes = engine.folder_sizes(&[root.join("a"), root.join("b")], u64::MAX);
    assert!(!sizes[0].unwrap().stale);
    assert!(sizes[1].unwrap().stale);
}

#[test]
fn rescanning_a_folder_updates_its_own_scan_time_and_survives_a_restart() {
    let (tmp, root) = fixture();
    let engine = scanned(&root);
    let paths = [root.join("a"), root.join("b")];
    let full = engine.status().scanned_at.unwrap();
    let times = |engine: &SizeEngine| {
        let sizes = engine.folder_sizes(&paths, u64::MAX);
        (sizes[0].unwrap().measured_at, sizes[1].unwrap().measured_at)
    };
    assert_eq!(times(&engine), (full, full));
    std::thread::sleep(std::time::Duration::from_millis(1100));
    assert!(engine.start_scan(root.join("a")));
    wait_ready(&engine);
    let (a, b) = times(&engine);
    assert!(a > full);
    assert_eq!(b, full);

    let file = tmp.path().join("sizes.db");
    engine.save_if_changed(&file).unwrap();
    let restored = SizeEngine::new(root.clone());
    assert!(restored.load(&file).unwrap());
    assert_eq!(times(&restored), (a, full));
}

#[test]
fn inactive_engine_defers_scans_and_pending_changes_until_reactivated() {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    write(&root, "a/file", MB);
    let engine = scanned(&root);
    let before = engine.status().total_size;
    engine.set_active(false);
    write(&root, "a/added", 2 * MB);
    engine.note_change(&root.join("a/added"), false);
    assert!(!engine.start_scan(root.clone()));
    assert_eq!(engine.process_pending(), 0);
    assert_eq!(engine.status().total_size, before);
    assert!(engine.status().pending_updates > 0);
    engine.set_active(true);
    assert!(engine.process_pending() > 0);
    assert!(engine.status().total_size > before);
}

fn write(root: &Path, rel: &str, bytes: usize) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, vec![7u8; bytes]).unwrap();
}

fn du_bytes(path: &Path) -> u64 {
    let out = Command::new("/usr/bin/du")
        .arg("-sk")
        .arg(path)
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    text.split_whitespace()
        .next()
        .unwrap()
        .parse::<u64>()
        .unwrap()
        * 1024
}

fn wait_ready(engine: &SizeEngine) {
    let start = Instant::now();
    while engine.is_scanning() {
        assert!(start.elapsed() < Duration::from_secs(30), "scan timed out");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Canonical path (macOS temp dirs live behind the /var -> /private/var symlink).
fn fixture() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    write(&root, "a/big.bin", 3 * MB);
    write(&root, "a/small.txt", 1000);
    write(&root, "b/c/deep.bin", 2 * MB);
    write(&root, "b/node_modules/x/pkg.js", 60 * MB);
    write(&root, "setup.dmg", 55 * MB);
    fs::create_dir_all(root.join("empty")).unwrap();
    fs::hard_link(root.join("a/big.bin"), root.join("b/hardlink.bin")).unwrap();
    std::os::unix::fs::symlink(root.join("a"), root.join("link-to-a")).unwrap();
    (tmp, root)
}

fn scanned(root: &Path) -> Arc<SizeEngine> {
    let engine = Arc::new(SizeEngine::new(root.to_path_buf()));
    assert!(engine.start_scan(root.to_path_buf()));
    wait_ready(&engine);
    engine
}

#[test]
fn totals_match_du_and_hard_links_count_once() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    let status = engine.status();
    assert_eq!(status.phase, Phase::Ready);
    let du = du_bytes(&root);
    assert!(
        status.total_size.abs_diff(du) <= 64 * 1024,
        "ours {} du {du}",
        status.total_size
    );
    // big.bin, small.txt, deep.bin, pkg.js, setup.dmg, hardlink.bin, link-to-a
    assert_eq!(status.total_files, 7);

    // Whichever path the parallel scan reaches first carries the bytes; the other counts 0.
    let listed = |dir: &str, name: &str| {
        engine
            .listing(&root.join(dir), false)
            .unwrap()
            .items
            .iter()
            .any(|i| i.name == name)
    };
    let linked = [listed("a", "big.bin"), listed("b", "hardlink.bin")];
    assert_eq!(
        linked.iter().filter(|x| **x).count(),
        1,
        "hard link counted once: {linked:?}"
    );
}

#[test]
fn listing_sorted_with_small_files_bucket_and_no_symlink_descent() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    let listing = engine.listing(&root, true).unwrap();
    let sizes: Vec<u64> = listing.items.iter().map(|i| i.size).collect();
    assert!(
        sizes.windows(2).all(|w| w[0] >= w[1]),
        "items sorted by size"
    );
    assert!(
        !listing
            .items
            .iter()
            .any(|i| i.name == "link-to-a" && i.kind == ItemKind::Dir)
    );
    let b = listing.items.iter().find(|i| i.name == "b").unwrap();
    assert!(
        b.children
            .as_ref()
            .is_some_and(|c| c.iter().any(|i| i.name == "node_modules"))
    );

    let c = engine.listing(&root.join("b/c"), false).unwrap();
    assert!(
        c.items
            .iter()
            .any(|i| i.name == "deep.bin" && i.kind == ItemKind::File)
    );
    // small.txt (and big.bin when its hard link carried the bytes) land in the bucket.
    let a = engine.listing(&root.join("a"), false).unwrap();
    let small = a.items.iter().find(|i| i.kind == ItemKind::Small).unwrap();
    assert!(small.file_count >= 1);
}

#[test]
fn suggestions_flag_node_modules_and_installers() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    let list = engine.suggestions();
    assert!(
        list.iter()
            .any(|s| s.rule == "nodeModules" && s.level == Level::Safe)
    );
    assert!(
        list.iter()
            .any(|s| s.rule == "installer" && s.name == "setup.dmg")
    );
    assert!(
        list.iter()
            .all(|s| s.size >= folder_size::suggest::MIN_SUGGESTION_SIZE)
    );
}

#[test]
fn incremental_updates_follow_file_system_changes() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    let before = engine.status().total_size;

    // New file in an existing directory.
    write(&root, "a/new.bin", 4 * MB);
    engine.note_change(&root.join("a/new.bin"), false);
    assert_eq!(engine.process_pending(), 1);
    let a = engine.listing(&root.join("a"), false).unwrap();
    assert!(a.items.iter().any(|i| i.name == "new.bin"));
    assert!(engine.status().total_size >= before + 4 * MB as u64);

    // New nested directory: the event names a path the tree has never seen.
    write(&root, "x/y/z/deep.bin", 2 * MB);
    engine.note_change(&root.join("x/y/z/deep.bin"), false);
    engine.process_pending();
    assert!(engine.listing(&root.join("x/y/z"), false).is_some());

    // Removed directory.
    fs::remove_dir_all(root.join("b")).unwrap();
    engine.note_change(&root.join("b"), false);
    engine.process_pending();
    assert!(engine.listing(&root.join("b"), false).is_none());

    let du = du_bytes(&root);
    let ours = engine.status().total_size;
    assert!(
        ours.abs_diff(du) <= 64 * 1024,
        "after updates ours {ours} du {du}"
    );
}

#[test]
fn deep_change_rescans_subtree_and_forget_removes_items() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    write(&root, "b/c/d/e.bin", 5 * MB);
    engine.note_change(&root.join("b"), true);
    assert_eq!(engine.process_pending(), 0);
    assert!(engine.listing(&root.join("b/c/d"), false).is_none());
    assert!(
        engine.folder_sizes(&[root.join("b")], u64::MAX)[0]
            .unwrap()
            .stale
    );
    assert!(engine.start_scan(root.join("b")));
    wait_ready(&engine);
    assert!(engine.listing(&root.join("b/c/d"), false).is_some());
    assert!(
        !engine.folder_sizes(&[root.join("b")], u64::MAX)[0]
            .unwrap()
            .stale
    );

    let size = engine.status().total_size;
    engine.forget(&root.join("setup.dmg"));
    assert!(engine.status().total_size <= size - 55 * MB as u64);
}

#[test]
fn snapshot_round_trip() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("sizes.db");
    assert!(engine.save_if_changed(&file).unwrap());
    assert!(
        !engine.save_if_changed(&file).unwrap(),
        "unchanged tree is not rewritten"
    );

    let restored = SizeEngine::new(root.clone());
    assert!(restored.load(&file).unwrap());
    let (a, b) = (engine.status(), restored.status());
    assert_eq!((a.total_size, a.total_files), (b.total_size, b.total_files));
    assert!(b.from_snapshot);
    let names = |e: &SizeEngine| {
        e.listing(&root, false)
            .unwrap()
            .items
            .iter()
            .map(|i| i.name.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(names(&engine), names(&restored));
}

#[test]
fn subtree_scan_keeps_rest_of_tree() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    write(&root, "a/more.bin", 2 * MB);
    assert!(engine.start_scan(root.join("a")));
    wait_ready(&engine);
    assert_eq!(
        engine.status().root_path.as_deref(),
        Some(root.to_str().unwrap())
    );
    assert!(engine.listing(&root.join("b"), false).is_some());
    assert!(
        engine
            .listing(&root.join("a"), false)
            .unwrap()
            .items
            .iter()
            .any(|i| i.name == "more.bin")
    );
}

#[test]
fn unreadable_directories_are_counted() {
    let (_tmp, root) = fixture();
    fs::create_dir_all(root.join("locked/inner")).unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
    let engine = scanned(&root);
    fs::set_permissions(root.join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
    assert!(engine.status().unreadable_count >= 1);
}

#[test]
fn unreadable_folders_keep_their_errno_and_only_mark_themselves() {
    let (_tmp, root) = fixture();
    fs::create_dir_all(root.join("parent/locked/inner")).unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(
        root.join("parent/locked"),
        fs::Permissions::from_mode(0o000),
    )
    .unwrap();
    let engine = scanned(&root);
    fs::set_permissions(
        root.join("parent/locked"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let (dirs, total) = engine.unreadable_dirs(100);
    assert_eq!(total, 1);
    assert_eq!(dirs.len(), 1);
    assert_eq!(dirs[0].path, root.join("parent/locked"));
    assert_eq!(dirs[0].errno, libc_eacces());

    // The parent has an unreadable descendant but was itself read fine.
    let top = engine.listing(&root, false).unwrap();
    let parent = top.items.iter().find(|i| i.name == "parent").unwrap();
    assert_eq!(parent.unreadable_count, 1);
    assert!(!parent.unreadable);
    let inner = engine.listing(&root.join("parent"), false).unwrap();
    let locked = inner.items.iter().find(|i| i.name == "locked").unwrap();
    assert!(locked.unreadable);

    let sizes = engine.folder_sizes(&[root.join("parent"), root.join("missing")], u64::MAX);
    assert!(sizes[0].unwrap().incomplete);
    assert!(sizes[1].is_none());
}

fn libc_eacces() -> i32 {
    13
}

#[test]
fn column_view_nodes_group_small_items_and_respect_depth() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    // Only items of at least 50 MB get their own box at the top level.
    let tree = engine.tree_nodes(&root, 2, 50 * MB as u64, 1000).unwrap();
    let names: Vec<_> = tree.children.iter().map(|c| c.name.as_str()).collect();
    assert!(names.contains(&"b"), "{names:?}");
    assert!(names.contains(&"setup.dmg"), "{names:?}");
    let group = tree
        .children
        .iter()
        .find(|c| c.kind == ItemKind::Small)
        .unwrap();
    assert!(group.grouped >= 1);
    let total: u64 = tree.children.iter().map(|c| c.size).sum();
    assert_eq!(total, tree.size, "boxes cover the whole folder");
    // depth 2: b's children are present, their children are not.
    let b = tree.children.iter().find(|c| c.name == "b").unwrap();
    assert!(!b.children.is_empty());
    assert!(b.children.iter().all(|c| c.children.is_empty()));
    // A budget of one node keeps the largest entry and groups the rest.
    let small = engine.tree_nodes(&root, 3, 0, 1).unwrap();
    assert_eq!(
        small
            .children
            .iter()
            .filter(|c| c.kind != ItemKind::Small)
            .count(),
        1
    );
}

#[test]
fn logical_size_counts_content_that_is_not_on_disk() {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    // A sparse file stands in for a cloud file: 10 MB logical, almost nothing allocated.
    fs::create_dir_all(root.join("cloud")).unwrap();
    fs::File::create(root.join("cloud/report.bin"))
        .unwrap()
        .set_len(10 * MB as u64)
        .unwrap();
    write(&root, "local/data.bin", 2 * MB);
    let engine = scanned(&root);

    let listing = engine.listing(&root, false).unwrap();
    let cloud = listing.items.iter().find(|i| i.name == "cloud").unwrap();
    assert!(cloud.logical_size >= 10 * MB as u64);
    assert!(
        cloud.size < MB as u64,
        "sparse file takes (almost) no disk space"
    );
    let local = listing.items.iter().find(|i| i.name == "local").unwrap();
    assert!(local.logical_size >= 2 * MB as u64 && local.size >= 2 * MB as u64);
    assert!(listing.logical_size >= 12 * MB as u64);
    assert_eq!(listing.cloud_only_count, 0);

    // The big cloud file is listed individually even though it takes no disk space.
    let inner = engine.listing(&root.join("cloud"), false).unwrap();
    let file = inner.items.iter().find(|i| i.name == "report.bin").unwrap();
    assert_eq!(file.logical_size, 10 * MB as u64);
}

#[test]
fn folder_sizes_turn_stale_on_pending_changes_and_a_scan_clears_them() {
    let (_tmp, root) = fixture();
    let engine = scanned(&root);
    let paths = [root.join("a"), root.join("b")];
    let fresh = engine.folder_sizes(&paths, u64::MAX);
    assert!(fresh.iter().all(|size| size.is_some_and(|s| !s.stale)));

    engine.set_active(false);
    write(&root, "a/new.bin", MB);
    engine.note_change(&root.join("a/new.bin"), false);
    let sizes = engine.folder_sizes(&paths, u64::MAX);
    assert!(sizes[0].unwrap().stale, "changed folder is stale");
    assert!(!sizes[1].unwrap().stale, "untouched sibling stays fresh");

    engine.set_active(true);
    assert!(engine.start_scan(root.clone()));
    wait_ready(&engine);
    assert_eq!(engine.status().pending_updates, 0);
    assert!(!engine.folder_sizes(&paths, u64::MAX)[0].unwrap().stale);
}

#[test]
fn trash_size_reported_when_home_trash_is_in_tree() {
    let (_tmp, root) = fixture();
    write(&root, ".Trash/old.bin", 3 * MB);
    // Treat the fixture root as the home folder.
    let engine = scanned(&root);
    let trash = engine.status().trash_size.expect("trash inside tree");
    assert!(trash >= 3 * MB as u64);
}

#[test]
fn cloud_scan_inside_tree_is_reused_and_survives_a_plain_rescan() {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    write(&root, "home/docs/a", MB);
    write(&root, "home/drive/b", MB);
    let home = root.join("home");
    let drive = home.join("drive");
    let engine = scanned(&home);
    // A plain scan does not count as a cloud measurement of the cloud folder.
    assert!(engine.reuse(&home, 3600, false));
    assert!(!engine.reuse(&drive, 3600, true));
    assert!(engine.start_cloud_scan(drive.clone()));
    wait_ready(&engine);
    assert_eq!(engine.root_path().as_deref(), Some(home.as_path()));
    // Switching back and forth needs no further scan.
    assert!(engine.reuse(&drive, 3600, true));
    assert!(engine.reuse(&home, 3600, false));
    // Rescanning Home keeps the cloud measurement of the folder inside it.
    assert!(engine.start_scan(home.clone()));
    wait_ready(&engine);
    assert!(engine.reuse(&drive, 3600, true));
    // Nothing is reused once the measurement is older than allowed.
    assert!(!engine.reuse(&drive, 0, true));
}

#[test]
fn switching_to_an_unrelated_root_keeps_the_previous_tree_for_switching_back() {
    let tmp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(tmp.path()).unwrap();
    write(&root, "one/a", MB);
    write(&root, "two/b", 2 * MB);
    let one = root.join("one");
    let two = root.join("two");
    let engine = scanned(&one);
    let one_size = engine.status().total_size;
    assert!(!engine.reuse(&two, 3600, false));
    assert!(engine.start_scan(two.clone()));
    wait_ready(&engine);
    assert_eq!(engine.root_path().as_deref(), Some(two.as_path()));
    // Back to the first root: shown from the kept tree, no scan.
    assert!(engine.reuse(&one, 3600, false));
    assert_eq!(engine.root_path().as_deref(), Some(one.as_path()));
    assert_eq!(engine.status().phase, Phase::Ready);
    assert_eq!(engine.status().total_size, one_size);
    // Changes made while it was put aside are applied once it is shown again.
    write(&root, "one/added", 3 * MB);
    assert!(engine.reuse(&two, 3600, false));
    engine.note_change(&one.join("added"), false);
    assert!(engine.reuse(&one, 3600, false));
    assert!(engine.process_pending() > 0);
    assert!(engine.status().total_size > one_size);
}

#[test]
fn daily_idle_scan_respects_suspension_and_matches_interactive_totals() {
    let (_tmp, root) = fixture();
    let expected = scanned(&root).status();
    let engine = Arc::new(SizeEngine::new(root.clone()));
    engine.set_active(false);
    assert!(!engine.start_idle_scan(root.clone()));
    engine.set_active(true);
    assert!(engine.start_idle_scan(root));
    wait_ready(&engine);
    let actual = engine.status();
    assert_eq!(actual.phase, Phase::Ready);
    assert_eq!(actual.total_size, expected.total_size);
    assert_eq!(actual.scanned_files, expected.scanned_files);
}
