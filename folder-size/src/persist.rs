//! On-disk snapshot of the size tree (postcard + zstd, written atomically).

use crate::tree::SizeTree;
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
};

// v3: unreadable errno, logical (cloud) sizes, cloud-only folders. Older snapshots are
// rejected and rebuilt by the next scan.
const MAGIC_V3: &[u8; 8] = b"FSIZE\0\0\x03";
// v4: v3 plus the folders measured by a cloud scan.
const MAGIC_V4: &[u8; 8] = b"FSIZE\0\0\x04";
// v5: v4 plus the folders rescanned on their own.
const MAGIC: &[u8; 8] = b"FSIZE\0\0\x05";

#[derive(Serialize, Deserialize)]
struct SnapshotV3 {
    tree: SizeTree,
}

#[derive(Serialize, Deserialize)]
struct SnapshotV4 {
    tree: SizeTree,
    cloud_scans: Scans,
}

#[derive(Serialize, Deserialize)]
struct Snapshot {
    tree: SizeTree,
    cloud_scans: Scans,
    folder_scans: Scans,
}

type Scans = BTreeMap<PathBuf, u64>;

pub fn write(
    file: &Path,
    tree: &SizeTree,
    cloud_scans: &Scans,
    folder_scans: &Scans,
) -> Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).context("create snapshot directory")?;
    }
    let tmp = file.with_extension("tmp");
    {
        let out = File::create(&tmp).context("create snapshot file")?;
        let mut out = BufWriter::new(out);
        out.write_all(MAGIC)?;
        let mut enc = zstd::Encoder::new(out, 3)?;
        let bytes = postcard::to_stdvec(&Snapshot {
            tree: tree.clone(),
            cloud_scans: cloud_scans.clone(),
            folder_scans: folder_scans.clone(),
        })?;
        enc.write_all(&bytes)?;
        enc.finish()?.flush()?;
    }
    std::fs::rename(&tmp, file).context("replace snapshot file")?;
    Ok(())
}

pub fn read(file: &Path) -> Result<(SizeTree, Scans, Scans)> {
    let mut input = BufReader::new(File::open(file).context("open snapshot")?);
    let mut magic = [0u8; 8];
    input.read_exact(&mut magic)?;
    if ![MAGIC, MAGIC_V4, MAGIC_V3].contains(&&magic) {
        bail!("unknown folder-size snapshot format");
    }
    let mut bytes = Vec::new();
    zstd::Decoder::new(input)?.read_to_end(&mut bytes)?;
    if &magic == MAGIC_V3 {
        let snapshot: SnapshotV3 = postcard::from_bytes(&bytes).context("decode snapshot")?;
        return Ok((snapshot.tree, Scans::new(), Scans::new()));
    }
    if &magic == MAGIC_V4 {
        let snapshot: SnapshotV4 = postcard::from_bytes(&bytes).context("decode snapshot")?;
        return Ok((snapshot.tree, snapshot.cloud_scans, Scans::new()));
    }
    let snapshot: Snapshot = postcard::from_bytes(&bytes).context("decode snapshot")?;
    Ok((snapshot.tree, snapshot.cloud_scans, snapshot.folder_scans))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previous_snapshot_version_still_loads() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("sizes.db");
        let tree = SizeTree {
            root_path: "/root".into(),
            root: crate::tree::Dir::named("/root".into()),
            scanned_at: 7,
        };
        let cloud = Scans::from([(PathBuf::from("/root/cloud"), 9)]);
        let mut bytes = MAGIC_V4.to_vec();
        let body = postcard::to_stdvec(&SnapshotV4 {
            tree: tree.clone(),
            cloud_scans: cloud.clone(),
        })
        .unwrap();
        bytes.extend(zstd::encode_all(&body[..], 3).unwrap());
        std::fs::write(&file, bytes).unwrap();
        let (loaded, cloud_scans, folder_scans) = read(&file).unwrap();
        assert_eq!((loaded.scanned_at, &cloud_scans), (7, &cloud));
        assert!(folder_scans.is_empty());

        write(&file, &tree, &cloud, &cloud).unwrap();
        assert_eq!(read(&file).unwrap().2, cloud);
    }
}
