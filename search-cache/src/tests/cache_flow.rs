use super::prelude::*;
use cardinal_sdk::{EventFlag, FsEvent};
use std::sync::atomic::AtomicBool;

static NEVER_STOPPED: AtomicBool = AtomicBool::new(false);

#[test]
fn test_search_empty_returns_all_nodes() {
    let tmp = TempDir::new("search_empty").unwrap();
    fs::File::create(tmp.path().join("a.txt")).unwrap();
    fs::File::create(tmp.path().join("b.txt")).unwrap();
    let cache = SearchCache::walk_fs(tmp.path());
    let all = cache
        .search_empty(CancellationToken::noop())
        .expect("noop cancellation token should not cancel");
    assert_eq!(all.len(), cache.get_total_files());
}

#[test]
fn test_node_path_root_and_child() {
    let tmp = TempDir::new("node_path").unwrap();
    fs::create_dir(tmp.path().join("dir1")).unwrap();
    fs::File::create(tmp.path().join("dir1/file_x")).unwrap();
    let mut cache = SearchCache::walk_fs(tmp.path());
    let idxs = cache.search("file_x").unwrap();
    assert_eq!(idxs.len(), 1);
    let full = cache.node_path(idxs.into_iter().next().unwrap()).unwrap();
    assert!(full.ends_with(PathBuf::from("dir1/file_x")));
}

#[test]
fn test_remove_node_path_nonexistent_returns_none() {
    let tmp = TempDir::new("remove_node_none").unwrap();
    let mut cache = SearchCache::walk_fs(tmp.path());
    // remove_node_path is private via crate; exercise via scan removal scenario
    // create then delete file and ensure second scan removal returns None
    let file = tmp.path().join("temp_remove.txt");
    fs::write(&file, b"x").unwrap();
    let id = cache.last_event_id() + 1;
    cache
        .handle_fs_events(vec![FsEvent {
            path: file.clone(),
            id,
            flag: EventFlag::ItemCreated,
        }])
        .unwrap();
    // delete file and send removal event => handle_fs_events will trigger internal removal
    fs::remove_file(&file).unwrap();
    let id2 = id + 1;
    cache
        .handle_fs_events(vec![FsEvent {
            path: file.clone(),
            id: id2,
            flag: EventFlag::ItemRemoved,
        }])
        .unwrap();
    assert!(cache.search("temp_remove.txt").unwrap().is_empty());
}

#[test]
fn test_expand_file_nodes_fetch_metadata() {
    let tmp = TempDir::new("expand_meta").unwrap();
    fs::write(tmp.path().join("meta.txt"), b"hello world").unwrap();
    let mut cache = SearchCache::walk_fs(tmp.path());
    let idxs = cache.search("meta.txt").unwrap();
    assert_eq!(idxs.len(), 1);
    // First query_files returns metadata None
    let q1 = cache
        .query_files("meta.txt", CancellationToken::noop())
        .expect("query should succeed")
        .expect("noop cancellation token should not cancel");
    assert_eq!(q1.len(), 1);
    assert!(q1[0].metadata.is_none());
    // expand_file_nodes should fetch metadata
    let nodes = cache.expand_file_nodes(&idxs);
    assert_eq!(nodes.len(), 1);
    assert!(
        nodes[0].metadata.is_some(),
        "metadata should be fetched on demand"
    );
    // A second expand should still have metadata (cached)
    let nodes2 = cache.expand_file_nodes(&idxs);
    assert!(nodes2[0].metadata.is_some());
}

#[test]
fn test_persistent_roundtrip() {
    let tmp = TempDir::new("persist_round").unwrap();
    fs::write(tmp.path().join("a.bin"), b"data").unwrap();
    let cache_path = tmp.path().join("cache.zstd");
    let cache = SearchCache::walk_fs(tmp.path());
    let original_total = cache.get_total_files();
    cache.flush_to_file(&cache_path).unwrap();
    let loaded = SearchCache::try_read_persistent_cache(
        tmp.path(),
        &cache_path,
        &Vec::new(),
        &Vec::new(),
        &NEVER_STOPPED,
    )
    .unwrap();
    assert_eq!(loaded.get_total_files(), original_total);
}

#[test]
fn borrowed_snapshot_round_trips_and_failed_writes_keep_the_old_checkpoint() {
    let tmp = TempDir::new("snapshot").unwrap();
    let root = tmp.path().join("data");
    fs::create_dir_all(root.join("other")).unwrap();
    fs::write(root.join("file.txt"), b"one").unwrap();
    fs::write(root.join("other/file.txt"), b"two").unwrap();
    let db = tmp.path().join("snapshot.db");
    let mut cache = SearchCache::walk_fs(&root);
    assert!(cache.snapshot_status().is_none());
    cache.flush_snapshot_to_file(&db).unwrap();
    assert!(!cache.snapshot_status().unwrap().1);
    assert_eq!(cache.search("file.txt").unwrap().len(), 2);

    let mut loaded = SearchCache::try_read_persistent_cache(
        &root,
        &db,
        &Vec::new(),
        &Vec::new(),
        &NEVER_STOPPED,
    )
    .unwrap();
    assert!(!loaded.snapshot_status().unwrap().1);
    assert_eq!(
        loaded.search("file.txt").unwrap(),
        cache.search("file.txt").unwrap()
    );
    let previous = fs::read(&db).unwrap();
    let path = root.join("added.txt");
    fs::write(&path, b"three").unwrap();
    let id = loaded.last_event_id() + 1;
    loaded
        .handle_fs_events(vec![FsEvent {
            path,
            id,
            flag: EventFlag::ItemCreated,
        }])
        .unwrap();
    assert!(loaded.snapshot_status().unwrap().1);
    fs::create_dir(db.with_extension(".sctmp")).unwrap();
    assert!(loaded.flush_snapshot_to_file(&db).is_err());
    assert!(loaded.snapshot_status().unwrap().1);
    assert_eq!(fs::read(&db).unwrap(), previous);
    assert_eq!(loaded.search("added.txt").unwrap().len(), 1);
    fs::remove_dir(db.with_extension(".sctmp")).unwrap();
    loaded.flush_snapshot_to_file(&db).unwrap();
    assert!(!loaded.snapshot_status().unwrap().1);
    assert_eq!(crate::read_cache_from_file(&db).unwrap().last_event_id, id);
}

#[test]
fn old_snapshots_keep_their_age_and_metadata_fills_are_saved() {
    let tmp = TempDir::new("old_snapshot").unwrap();
    let root = tmp.path().join("data");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("test.txt"), b"abc").unwrap();
    let db = tmp.path().join("test.db");
    let mut cache = SearchCache::walk_fs(&root);
    cache.flush_snapshot_to_file(&db).unwrap();
    let age = std::time::Duration::from_secs(3600);
    fs::File::options()
        .write(true)
        .open(&db)
        .unwrap()
        .set_modified(std::time::SystemTime::now() - age)
        .unwrap();
    let mut loaded = SearchCache::try_read_persistent_cache(
        &root,
        &db,
        &Vec::new(),
        &Vec::new(),
        &NEVER_STOPPED,
    )
    .unwrap();
    let (at, dirty) = loaded.snapshot_status().unwrap();
    assert!(at.elapsed() >= age - std::time::Duration::from_secs(2));
    assert!(!dirty);
    let id = loaded.last_event_id();
    loaded
        .handle_fs_events(vec![FsEvent {
            path: root.clone(),
            id: id + 1,
            flag: EventFlag::HistoryDone,
        }])
        .unwrap();
    assert!(!loaded.snapshot_status().unwrap().1);
    let ids = loaded.search_empty(CancellationToken::noop()).unwrap();
    loaded.metadata_for_nodes(&ids);
    assert!(loaded.snapshot_status().unwrap().1);
}

#[test]
fn streaming_walk_matches_parallel_ids_paths_and_cached_metadata() {
    use std::{os::unix::fs::symlink, sync::atomic::Ordering};

    let tmp = TempDir::new("streaming").unwrap();
    let root = tmp.path().join("root");
    fs::create_dir_all(root.join("d/keep/drop")).unwrap();
    fs::create_dir_all(root.join("a/empty")).unwrap();
    for path in ["b", "a/b", "d/skip", "d/keep/b", "d/keep/drop/c", "Örnek"] {
        fs::write(root.join(path), path.as_bytes()).unwrap();
    }
    symlink(root.join("a"), root.join("link")).unwrap();
    symlink(root.join("missing"), root.join("broken")).unwrap();
    let ignore = [root.join("d"), root.join("d/keep/drop")];
    let include = [root.join("d/keep")];
    for metadata in [true, false] {
        let data = || fswalk::WalkData::new(&root, &ignore, &include, metadata, || false);
        let regular = data();
        let streaming = data();
        let old = SearchCache::walk_fs_with_walk_data(&regular, &NEVER_STOPPED).unwrap();
        let new = SearchCache::walk_fs_streaming(&streaming, &NEVER_STOPPED).unwrap();
        assert_eq!(
            regular.num_dirs.load(Ordering::Relaxed),
            streaming.num_dirs.load(Ordering::Relaxed)
        );
        assert_eq!(
            regular.num_files.load(Ordering::Relaxed),
            streaming.num_files.load(Ordering::Relaxed)
        );
        let ids = new.search_empty(CancellationToken::noop()).unwrap();
        assert_eq!(ids, old.search_empty(CancellationToken::noop()).unwrap());
        assert_eq!(new.get_total_files(), old.get_total_files());
        assert!(new.node_index_for_path(&root.join("d/keep/b")).is_some());
        for path in ["d/skip", "d/keep/drop", "link/b"] {
            assert!(new.node_index_for_path(&root.join(path)).is_none());
        }
        for id in ids {
            let path = new.node_path(id).unwrap();
            assert_eq!(Some(&path), old.node_path(id).as_ref());
            // Ancestors such as /tmp can change independently between walks.
            if path.starts_with(&root) {
                assert_eq!(
                    postcard::to_stdvec(&new.file_nodes[id]).unwrap(),
                    postcard::to_stdvec(&old.file_nodes[id]).unwrap(),
                    "{path:?}"
                );
            }
        }
    }
}

#[test]
fn streaming_walk_does_not_publish_a_cancelled_partial_tree() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let tmp = TempDir::new("cancel_streaming").unwrap();
    fs::create_dir_all(tmp.path().join("dir/nested")).unwrap();
    let checks = AtomicUsize::new(0);
    let data = fswalk::WalkData::new(tmp.path(), &[], &[], true, || {
        checks.fetch_add(1, Ordering::Relaxed) > tmp.path().ancestors().count()
    });
    assert!(SearchCache::walk_fs_streaming(&data, &NEVER_STOPPED).is_none());
    assert!(data.num_dirs.load(Ordering::Relaxed) > 0);
}
