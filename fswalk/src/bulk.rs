//! Read name, type, birth time, modification time and data fork length together.
//! Unsupported attributes or incomplete records fall back to the portable walk
//! for this directory, before recursion or progress counters are touched.
use super::{Node, NodeFileType, NodeMetadata, WalkData, walk};
use rayon::prelude::*;
use std::{
    fs::OpenOptions,
    num::NonZeroU64,
    os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    path::{Path, PathBuf},
};

// Darwin sys/attr.h and sys/vnode.h.
const ATTR_CMN_ERROR: u32 = 0x2000_0000;
const VREG: u32 = 1;
const VDIR: u32 = 2;
const COMMON: u32 = libc::ATTR_CMN_RETURNED_ATTRS
    | libc::ATTR_CMN_NAME
    | libc::ATTR_CMN_OBJTYPE
    | libc::ATTR_CMN_CRTIME
    | libc::ATTR_CMN_MODTIME;

fn word(record: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_ne_bytes(*record.get(offset..)?.first_chunk()?))
}

fn wide(record: &[u8], offset: usize) -> Option<i64> {
    Some(i64::from_ne_bytes(*record.get(offset..)?.first_chunk()?))
}

fn timestamp(record: &[u8], offset: usize) -> Option<Option<NonZeroU64>> {
    Some(NonZeroU64::new(wide(record, offset)?.max(0) as u64))
}

fn parse(record: &[u8]) -> Option<(&str, Option<NodeMetadata>)> {
    // Darwin packs fields with 4-byte alignment. The length and returned
    // attribute masks precede the optional error and relative name reference.
    let common = word(record, 4)?;
    if common & COMMON != COMMON {
        return None;
    }
    let mut field = 4 + size_of::<libc::attribute_set_t>();
    if common & ATTR_CMN_ERROR != 0 {
        if word(record, field)? != 0 {
            return None;
        }
        field += 4;
    }
    let start = field.checked_add(word(record, field)? as usize)?;
    let len = word(record, field + 4)? as usize;
    let name = std::str::from_utf8(record.get(start..)?.get(..len)?.strip_suffix(&[0])?).ok()?;
    if name.is_empty() || matches!(name, "." | "..") || name.contains(['/', '\0']) {
        return None;
    }
    field += size_of::<libc::attrreference_t>();
    // Re-check directories before descending. Symlinks and special files use
    // symlink_metadata so their sizes and types match the portable path.
    let metadata = match word(record, field)? {
        VDIR => Some(NodeMetadata {
            r#type: NodeFileType::Dir,
            size: 0,
            ctime: None,
            mtime: None,
        }),
        VREG if word(record, 16)? & libc::ATTR_FILE_DATALENGTH != 0 => {
            let created = field + 4;
            let modified = created + size_of::<libc::timespec>();
            Some(NodeMetadata {
                r#type: NodeFileType::File,
                size: wide(record, modified + size_of::<libc::timespec>())?
                    .try_into()
                    .ok()?,
                ctime: timestamp(record, created)?,
                mtime: timestamp(record, modified)?,
            })
        }
        _ => None,
    };
    Some((name, metadata))
}

pub(super) fn children<F: Fn() -> bool + Send + Sync>(
    path: &Path,
    data: &WalkData<'_, F>,
    check_paths: bool,
) -> Option<Vec<Node>> {
    let (mut files, dirs) = read_level(path, data, check_paths)?;
    files.par_extend(dirs.into_par_iter().filter_map(|child| walk(&child, data)));
    Some(files)
}

pub(super) fn read_level<F: Fn() -> bool + Send + Sync>(
    path: &Path,
    data: &WalkData<'_, F>,
    check_paths: bool,
) -> Option<(Vec<Node>, Vec<PathBuf>)> {
    let dir = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)
        .ok()?;
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: COMMON | ATTR_CMN_ERROR,
        volattr: 0,
        dirattr: 0,
        fileattr: libc::ATTR_FILE_DATALENGTH,
        forkattr: 0,
    };
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    let mut buf = vec![0u8; 32 * 1024];
    loop {
        if data.is_cancelled() {
            return Some((Vec::new(), Vec::new()));
        }
        // SAFETY: fd lives for the call, attrs is initialized and the buffer
        // is writable up to the supplied length. All record reads are checked.
        let count = unsafe {
            libc::getattrlistbulk(
                dir.as_raw_fd(),
                (&mut attrs as *mut libc::attrlist).cast(),
                buf.as_mut_ptr().cast(),
                buf.len(),
                0,
            )
        };
        if count < 0 {
            return None;
        }
        if count == 0 {
            break;
        }
        let mut rest = buf.as_slice();
        for _ in 0..count {
            let len = word(rest, 0)? as usize;
            let (record, tail) = rest.split_at_checked(len)?;
            rest = tail;
            let (name, metadata) = parse(record)?;
            if check_paths && data.should_ignore(&path.join(name)) {
                continue;
            }
            if metadata.is_some_and(|m| m.r#type == NodeFileType::Dir) {
                dirs.push(path.join(name));
                continue;
            }
            let metadata =
                metadata.or_else(|| path.join(name).symlink_metadata().ok().map(Into::into));
            files.push(Node {
                name: name.into(),
                children: Vec::new(),
                metadata,
            });
        }
    }
    drop(dir);
    drop(buf);
    data.num_files
        .fetch_add(files.len(), std::sync::atomic::Ordering::Relaxed);
    Some((files, dirs))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn bulk_matches_symlink_metadata_for_files_dates_and_links() {
        let tmp = tempdir::TempDir::new("walk_bulk").unwrap();
        let root = tmp.path();
        let file = root.join("örnek-🗂.txt");
        fs::write(&file, b"some bytes").unwrap();
        fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_234_567_890))
            .unwrap();
        fs::hard_link(&file, root.join("hard")).unwrap();
        fs::create_dir(root.join("dir")).unwrap();
        symlink(root.join("dir"), root.join("link")).unwrap();
        symlink(root.join("missing"), root.join("dangling")).unwrap();
        let data = WalkData::simple(root, true);
        let entries = children(root, &data, false).expect("bulk attributes on local macOS volume");
        assert_eq!(entries.len(), 5);
        for entry in entries {
            let expected =
                NodeMetadata::from(root.join(entry.name.as_ref()).symlink_metadata().unwrap());
            let actual = entry.metadata.unwrap();
            assert_eq!(actual.r#type, expected.r#type);
            assert_eq!(actual.size, expected.size);
            assert_eq!(actual.ctime, expected.ctime);
            assert_eq!(actual.mtime, expected.mtime);
            assert!(entry.children.is_empty());
        }
    }

    #[test]
    fn invalid_or_truncated_records_trigger_fallback() {
        let mut bytes = [0xff; 100];
        bytes[4..8].copy_from_slice(&COMMON.to_ne_bytes());
        for end in 0..=bytes.len() {
            assert!(parse(&bytes[..end]).is_none());
        }
    }
}
