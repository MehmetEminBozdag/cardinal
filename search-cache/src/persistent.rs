use crate::{SlabIndex, SlabNode, ThinSlab, name_index::SortedSlabIndices};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{BufReader, BufWriter, Write},
    path::{Path, PathBuf},
    time::Instant,
};
use tracing::info;
use typed_num::Num;

const LSF_VERSION: i64 = 6;

#[derive(Serialize, Deserialize)]
pub struct PersistentStorage<S = ThinSlab<SlabNode>, N = BTreeMap<Box<str>, SortedSlabIndices>> {
    pub version: Num<LSF_VERSION>,
    /// The last event id of the cache.
    pub last_event_id: u64,
    /// Root file path of the cache
    pub path: PathBuf,
    /// Ignore paths
    pub ignore_paths: Vec<PathBuf>,
    /// Paths to include even when they fall under an ignored directory.
    pub include_paths: Vec<PathBuf>,
    /// Root index of the slab
    pub slab_root: SlabIndex,
    pub slab: S,
    pub name_index: N,
    /// The number of rescans emitted before this snapshot.
    pub rescan_count: u64,
}

pub fn read_cache_from_file(path: &Path) -> Result<PersistentStorage> {
    decode_cache(path)
}

pub(crate) fn decode_cache<N: serde::de::DeserializeOwned>(
    path: &Path,
) -> Result<PersistentStorage<ThinSlab<SlabNode>, N>> {
    let cache_decode_time = Instant::now();
    let mut bytes = vec![0u8; 4 * 1024];
    let input = File::open(path).context("Failed to open cache file")?;
    let input = zstd::Decoder::new(input).context("Failed to create zstd decoder")?;
    let mut input = BufReader::new(input);
    let storage = postcard::from_io((&mut input, &mut bytes))
        .context("Failed to decode cache, maybe the cache is corrupted")?
        .0;
    info!("Cache decode time: {:?}", cache_decode_time.elapsed());
    Ok(storage)
}

// Accept either the decoded storage or borrowed views of the live slab and name map.
// Serde encodes references identically, keeping the existing v6 wire format.
pub fn write_cache_to_file<S: Serialize, N: Serialize>(
    path: &Path,
    storage: &PersistentStorage<S, N>,
) -> Result<()> {
    let cache_encode_time = Instant::now();
    let _ = fs::create_dir_all(path.parent().unwrap());
    let tmp_path = &path.with_extension(".sctmp");
    {
        let output = File::create(tmp_path).context("Failed to create cache file")?;
        // A snapshot must not spin up one compressor and scratch buffers per CPU.
        let encoder = zstd::Encoder::new(output, 1).context("Failed to create zstd encoder")?;
        let mut output = BufWriter::with_capacity(128 * 1024, encoder);
        postcard::to_io(storage, &mut output).context("Failed to encode cache")?;
        // Do not publish a partial frame if the last write fails (e.g. disk full).
        output.flush().context("Failed to flush cache")?;
        output
            .into_inner()
            .map_err(|e| e.into_error())?
            .finish()
            .context("Failed to finish cache compression")?;
    }
    fs::rename(tmp_path, path).context("Failed to rename cache file")?;
    info!("Cache encode time: {:?}", cache_encode_time.elapsed());
    info!(
        "Cache size: {} MB",
        fs::symlink_metadata(path)
            .context("Failed to get cache file metadata")?
            .len() as f32
            / 1024.
            / 1024.
    );
    Ok(())
}
