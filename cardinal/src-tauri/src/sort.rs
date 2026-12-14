use fswalk::NodeFileType;
use search_cache::{SearchResultNode, SlabIndex, SlabNodeMetadataCompact};
use serde::Deserialize;
use std::{cmp::Ordering as StdOrdering, collections::HashMap, path::Path};

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortStatePayload {
    pub key: SortKeyPayload,
    pub direction: SortDirectionPayload,
    #[serde(default)]
    pub folder_sizes: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SortKeyPayload {
    Filename,
    FullPath,
    Size,
    Mtime,
    Ctime,
}

impl SortKeyPayload {
    pub(crate) fn uses_metadata(self) -> bool {
        matches!(self, Self::Size | Self::Mtime | Self::Ctime)
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDirectionPayload {
    Asc,
    Desc,
}

#[derive(Debug)]
pub(crate) struct SortEntry {
    pub(crate) slab_index: SlabIndex,
    node: SearchResultNode,
    path_key: String,
    name_key: String,
}

impl SortEntry {
    pub(crate) fn new(slab_index: SlabIndex, node: SearchResultNode) -> Self {
        let path_key = normalize_path(&node.path);
        let name_key = extract_filename(&node);
        Self {
            slab_index,
            node,
            path_key,
            name_key,
        }
    }
}

pub(crate) fn sort_entries(entries: &mut [SortEntry], sort: &SortStatePayload) {
    entries.sort_by(|a, b| compare_entries(a, b, sort));
}

/// Extract each numeric key once. Slab index is the deterministic tie-breaker
/// in both directions, including missing timestamps and directory sentinels.
pub(crate) fn sort_metadata_indices_cancellable(
    indices: &[SlabIndex],
    metadata: impl AsRef<[SlabNodeMetadataCompact]>,
    sort: &SortStatePayload,
    folder_sizes: &HashMap<SlabIndex, u64>,
    is_cancelled: impl Fn() -> bool,
) -> Option<Vec<SlabIndex>> {
    // A timestamp fits in one word (zero is reserved for missing dates).
    // Pack the ID in the low word to keep deterministic ties without allocating
    // a second 64-bit word per row. Size keys still need all 64 signed bits.
    if matches!(sort.key, SortKeyPayload::Mtime | SortKeyPayload::Ctime) {
        return sort_keys(
            indices,
            metadata,
            sort.direction,
            is_cancelled,
            |id, value| {
                let timestamp = metadata_numeric(value, sort.key).max(0) as u64;
                (timestamp << 32) | id.get() as u64
            },
            |key| SlabIndex::new(key as u32 as usize),
        );
    }
    sort_keys(
        indices,
        metadata,
        sort.direction,
        is_cancelled,
        |id, value| {
            let mut key = metadata_numeric(value, sort.key);
            if key == -1
                && let Some(&size) = folder_sizes.get(&id)
            {
                key = size.min(i64::MAX as u64) as i64;
            }
            // Use three aligned words instead of a padded 16-byte (i64, u32).
            ((key >> 32) as i32, key as u32, id)
        },
        |(_, _, id)| id,
    )
}

fn sort_keys<K: Ord>(
    indices: &[SlabIndex],
    metadata: impl AsRef<[SlabNodeMetadataCompact]>,
    direction: SortDirectionPayload,
    is_cancelled: impl Fn() -> bool,
    key: impl Fn(SlabIndex, &SlabNodeMetadataCompact) -> K,
    id: impl Fn(K) -> SlabIndex,
) -> Option<Vec<SlabIndex>> {
    const CHUNK: usize = 16_384;
    assert_eq!(indices.len(), metadata.as_ref().len());
    let mut keys = Vec::with_capacity(indices.len());
    for (ids, values) in indices.chunks(CHUNK).zip(metadata.as_ref().chunks(CHUNK)) {
        if is_cancelled() {
            return None;
        }
        keys.extend(
            ids.iter()
                .zip(values)
                .map(|(&index, value)| key(index, value)),
        );
    }
    drop(metadata);
    if is_cancelled() {
        return None;
    }
    // A sort already runs off the main thread. Avoid waking every CPU core.
    keys.sort_unstable();
    if is_cancelled() {
        return None;
    }
    if matches!(direction, SortDirectionPayload::Desc) {
        keys.reverse();
    }
    Some(keys.into_iter().map(id).collect())
}

fn normalize_path(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn extract_filename(node: &SearchResultNode) -> String {
    node.path
        .file_name()
        .and_then(|name| name.to_str())
        .map(|x| x.to_string())
        .unwrap_or_else(|| node.path.to_string_lossy().into_owned())
}

fn metadata_numeric(meta: &SlabNodeMetadataCompact, key: SortKeyPayload) -> i64 {
    let Some(meta_ref) = meta.as_ref() else {
        return i64::MIN;
    };
    match key {
        SortKeyPayload::Size => meta_ref.size(),
        SortKeyPayload::Mtime => meta_ref
            .mtime()
            .map(|value| value.get() as i64)
            .unwrap_or(i64::MIN),
        SortKeyPayload::Ctime => meta_ref
            .ctime()
            .map(|value| value.get() as i64)
            .unwrap_or(i64::MIN),
        SortKeyPayload::FullPath | SortKeyPayload::Filename => 0,
    }
}

fn type_order(node: &SearchResultNode) -> u8 {
    match node.metadata.as_ref().map(|m| m.r#type()) {
        Some(NodeFileType::Dir) => 0,
        None => 2,
        _ => 1,
    }
}

fn compare_entries(a: &SortEntry, b: &SortEntry, sort: &SortStatePayload) -> StdOrdering {
    let ordering = match sort.key {
        SortKeyPayload::FullPath => a
            .path_key
            .cmp(&b.path_key)
            .then_with(|| a.name_key.cmp(&b.name_key))
            .then_with(|| type_order(&a.node).cmp(&type_order(&b.node))),
        SortKeyPayload::Filename => a
            .name_key
            .cmp(&b.name_key)
            .then_with(|| type_order(&a.node).cmp(&type_order(&b.node)))
            .then_with(|| a.path_key.cmp(&b.path_key)),
        SortKeyPayload::Size | SortKeyPayload::Mtime | SortKeyPayload::Ctime => {
            metadata_numeric(&a.node.metadata, sort.key)
                .cmp(&metadata_numeric(&b.node.metadata, sort.key))
                .then_with(|| a.name_key.cmp(&b.name_key))
                .then_with(|| type_order(&a.node).cmp(&type_order(&b.node)))
                .then_with(|| a.path_key.cmp(&b.path_key))
        }
    };

    match sort.direction {
        SortDirectionPayload::Asc => ordering,
        SortDirectionPayload::Desc => ordering.reverse(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fswalk::NodeMetadata;
    use std::path::PathBuf;

    fn entry_with_metadata(
        slab_index: usize,
        path: &str,
        metadata: SlabNodeMetadataCompact,
    ) -> SortEntry {
        let node = SearchResultNode {
            path: PathBuf::from(path),
            metadata,
        };

        SortEntry::new(SlabIndex::new(slab_index), node)
    }

    fn metadata_with_type(r#type: NodeFileType, size: u64) -> SlabNodeMetadataCompact {
        SlabNodeMetadataCompact::some(NodeMetadata {
            r#type,
            size,
            ctime: None,
            mtime: None,
        })
    }

    fn metadata_with_dates(
        r#type: NodeFileType,
        size: u64,
        ctime: u64,
        mtime: u64,
    ) -> SlabNodeMetadataCompact {
        SlabNodeMetadataCompact::some(NodeMetadata {
            r#type,
            size,
            ctime: std::num::NonZeroU64::new(ctime),
            mtime: std::num::NonZeroU64::new(mtime),
        })
    }

    #[test]
    fn filename_sort_keeps_directories_before_files() {
        let sort_state = SortStatePayload {
            folder_sizes: false,
            key: SortKeyPayload::Filename,
            direction: SortDirectionPayload::Asc,
        };
        let mut entries = vec![
            entry_with_metadata(
                1,
                "/tmp/b/foo.txt",
                metadata_with_type(NodeFileType::File, 0),
            ),
            entry_with_metadata(2, "/tmp/c/foo.txt", SlabNodeMetadataCompact::none()),
            entry_with_metadata(
                0,
                "/tmp/a/foo.txt",
                metadata_with_type(NodeFileType::Dir, 0),
            ),
        ];

        sort_entries(&mut entries, &sort_state);
        let order: Vec<usize> = entries.iter().map(|entry| entry.slab_index.get()).collect();

        assert_eq!(
            order,
            vec![0, 1, 2],
            "directories should be listed before files, and files before nodes without metadata"
        );
    }

    #[test]
    fn size_sort_prioritizes_directories_and_paths_for_ties() {
        let sort_state = SortStatePayload {
            folder_sizes: false,
            key: SortKeyPayload::Size,
            direction: SortDirectionPayload::Asc,
        };
        let mut entries = vec![
            entry_with_metadata(1, "/tmp/z/foo", metadata_with_type(NodeFileType::File, 5)),
            entry_with_metadata(0, "/tmp/m/foo", metadata_with_type(NodeFileType::Dir, 5)),
            entry_with_metadata(2, "/tmp/a/foo", metadata_with_type(NodeFileType::File, 5)),
        ];

        sort_entries(&mut entries, &sort_state);
        let order: Vec<usize> = entries.iter().map(|entry| entry.slab_index.get()).collect();

        assert_eq!(
            order,
            vec![0, 2, 1],
            "directories stay ahead when size and names match, while files fall back to path order"
        );
    }

    #[test]
    fn measured_folders_sort_by_displayed_bytes_between_files() {
        let ids: Vec<_> = (0..4).map(SlabIndex::new).collect();
        let metadata = [
            metadata_with_type(NodeFileType::Dir, 0),
            metadata_with_type(NodeFileType::File, 100),
            metadata_with_type(NodeFileType::Dir, 0),
            metadata_with_type(NodeFileType::File, 10),
        ];
        let sizes = HashMap::from([(ids[0], 50)]);
        let sort = SortStatePayload {
            key: SortKeyPayload::Size,
            direction: SortDirectionPayload::Desc,
            folder_sizes: true,
        };
        let sorted =
            sort_metadata_indices_cancellable(&ids, metadata, &sort, &sizes, || false).unwrap();
        assert_eq!(sorted, [ids[1], ids[0], ids[3], ids[2]]);
    }

    #[test]
    fn metadata_sort_matches_reference_in_both_directions() {
        let ids: Vec<_> = (0..50_003).rev().map(SlabIndex::new).collect();
        let metadata: Vec<_> = ids
            .iter()
            .map(|id| {
                let i = id.get() as u64;
                match i % 11 {
                    0 => SlabNodeMetadataCompact::unaccessible(),
                    1 => metadata_with_type(NodeFileType::Dir, 0),
                    _ => metadata_with_dates(NodeFileType::File, i % 997, i % 43, i % 71),
                }
            })
            .collect();
        for key in [
            SortKeyPayload::Size,
            SortKeyPayload::Mtime,
            SortKeyPayload::Ctime,
        ] {
            let mut expected: Vec<_> = ids.iter().copied().zip(metadata.iter()).collect();
            expected.sort_unstable_by_key(|(id, value)| (metadata_numeric(value, key), *id));
            for direction in [SortDirectionPayload::Asc, SortDirectionPayload::Desc] {
                let actual = sort_metadata_indices_cancellable(
                    &ids,
                    &metadata,
                    &SortStatePayload {
                        key,
                        direction,
                        folder_sizes: false,
                    },
                    &HashMap::new(),
                    || false,
                )
                .unwrap();
                assert!(actual.iter().copied().eq(expected.iter().map(|x| x.0)));
                expected.reverse();
            }
        }
    }

    #[test]
    fn compact_keys_preserve_large_values_and_missing_dates() {
        let ids = [
            SlabIndex::new(5),
            SlabIndex::new(1),
            SlabIndex::new(3),
            SlabIndex::new(9),
        ];
        let values = [
            metadata_with_dates(NodeFileType::File, 1 << 40, u32::MAX as u64, 1),
            metadata_with_dates(NodeFileType::File, u32::MAX as u64, 1, u32::MAX as u64),
            metadata_with_type(NodeFileType::Dir, 0),
            SlabNodeMetadataCompact::unaccessible(),
        ];
        for key in [
            SortKeyPayload::Size,
            SortKeyPayload::Mtime,
            SortKeyPayload::Ctime,
        ] {
            let sort = SortStatePayload {
                key,
                direction: SortDirectionPayload::Asc,
                folder_sizes: false,
            };
            let mut expected: Vec<_> = ids.iter().copied().zip(values.iter()).collect();
            expected.sort_unstable_by_key(|(id, value)| (metadata_numeric(value, key), *id));
            let actual =
                sort_metadata_indices_cancellable(&ids, values, &sort, &HashMap::new(), || false)
                    .unwrap();
            assert!(actual.iter().copied().eq(expected.iter().map(|x| x.0)));
        }
    }

    #[test]
    fn cancelled_metadata_sort_does_not_poison_the_next_sort() {
        let sort = SortStatePayload {
            key: SortKeyPayload::Size,
            direction: SortDirectionPayload::Asc,
            folder_sizes: false,
        };
        let ids: Vec<_> = (0..40_000).rev().map(SlabIndex::new).collect();
        let values = vec![metadata_with_type(NodeFileType::File, 1); ids.len()];
        assert!(
            sort_metadata_indices_cancellable(&ids, &values, &sort, &HashMap::new(), || true)
                .is_none()
        );
        let checks = std::cell::Cell::new(0);
        assert!(
            sort_metadata_indices_cancellable(&ids, &values, &sort, &HashMap::new(), || {
                checks.set(checks.get() + 1);
                checks.get() > 2
            })
            .is_none()
        );
        let sorted =
            sort_metadata_indices_cancellable(&ids, &values, &sort, &HashMap::new(), || false)
                .unwrap();
        assert!(sorted.iter().eq(ids.iter().rev()));
    }
}
