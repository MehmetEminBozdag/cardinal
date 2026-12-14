use crate::{FileNodes, NAME_POOL, SlabIndex};
use search_cancel::CancellationToken;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, btree_map::Entry},
    time::Instant,
};
use thin_vec::ThinVec;
use tracing::info;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[repr(transparent)]
#[serde(transparent)]
pub struct SortedSlabIndices {
    indices: ThinVec<SlabIndex>,
}

impl SortedSlabIndices {
    pub fn new(index: SlabIndex) -> Self {
        Self {
            indices: ThinVec::from_iter([index]),
        }
    }

    pub fn len(&self) -> usize {
        self.indices.len()
    }

    pub fn is_empty(&self) -> bool {
        self.indices.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = &SlabIndex> {
        self.indices.iter()
    }

    pub fn insert(&mut self, index: SlabIndex, slab: &FileNodes) {
        let Some(target_path) = slab.node_path(index) else {
            return;
        };
        if let Err(pos) = self.indices.binary_search_by(|existing| {
            slab.node_path(*existing)
                .expect("node in name index must resolve to a path")
                .cmp(&target_path)
        }) {
            self.indices.insert(pos, index);
        }
    }

    /// # Safety
    ///
    /// The index must be inserted with it's full path ordered.
    pub unsafe fn insert_ordered(&mut self, index: SlabIndex) {
        self.indices.push(index);
    }

    pub fn remove(&mut self, index: SlabIndex) -> bool {
        if let Some(pos) = self.indices.iter().position(|&existing| existing == index) {
            self.indices.remove(pos);
            true
        } else {
            false
        }
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(transparent)]
pub struct NameIndex {
    map: BTreeMap<&'static str, SortedSlabIndices>,
}

// The slab was decoded first and has already interned these names. Build
// the live map directly, without a second BTreeMap of millions of boxed keys.
impl<'de> Deserialize<'de> for NameIndex {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        struct Names;
        impl<'de> serde::de::Visitor<'de> for Names {
            type Value = NameIndex;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("file names mapped to sorted slab indices")
            }

            fn visit_map<M: serde::de::MapAccess<'de>>(
                self,
                mut entries: M,
            ) -> Result<NameIndex, M::Error> {
                let mut map = BTreeMap::new();
                while let Some((name, indices)) =
                    entries.next_entry::<String, SortedSlabIndices>()?
                {
                    map.insert(NAME_POOL.push(&name), indices);
                }
                Ok(NameIndex { map })
            }
        }
        decoder.deserialize_map(Names)
    }
}

impl NameIndex {
    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn all_indices(&self, cancellation_token: CancellationToken) -> Option<Vec<SlabIndex>> {
        self.all_indices_with_capacity(cancellation_token, 0)
    }

    pub(crate) fn all_indices_with_capacity(
        &self,
        token: CancellationToken,
        capacity: usize,
    ) -> Option<Vec<SlabIndex>> {
        token.is_cancelled()?;
        let mut out = Vec::with_capacity(capacity);
        let mut next_check = search_cancel::CANCEL_CHECK_INTERVAL;
        for group in self.map.values() {
            out.extend_from_slice(&group.indices);
            if out.len() >= next_check {
                token.is_cancelled()?;
                next_check = out.len() + search_cancel::CANCEL_CHECK_INTERVAL;
            }
        }
        Some(out)
    }

    pub fn get(&self, name: &str) -> Option<&SortedSlabIndices> {
        self.map.get(name)
    }

    pub fn get_mut(&mut self, name: &str) -> Option<&mut SortedSlabIndices> {
        self.map.get_mut(name)
    }

    /// # Safety
    ///
    /// The index must be inserted with it's full path ordered.
    pub unsafe fn add_index_ordered(&mut self, name: &str, index: SlabIndex) {
        unsafe { self.add_interned_ordered(NAME_POOL.push(name), index) }
    }

    /// # Safety
    /// Nodes with the same name must be supplied in path order.
    pub(crate) unsafe fn add_interned_ordered(&mut self, name: &'static str, index: SlabIndex) {
        match self.map.entry(name) {
            Entry::Occupied(mut entry) => unsafe { entry.get_mut().insert_ordered(index) },
            Entry::Vacant(entry) => {
                entry.insert(SortedSlabIndices::new(index));
            }
        }
    }

    pub fn add_index(&mut self, name: &str, index: SlabIndex, slab: &FileNodes) {
        if let Some(existing) = self.map.get_mut(name) {
            existing.insert(index, slab);
        } else {
            let interned = NAME_POOL.push(name);
            self.map.insert(interned, SortedSlabIndices::new(index));
        }
    }

    pub fn remove_index(&mut self, name: &str, index: SlabIndex) -> bool {
        let Some(indices) = self.map.get_mut(name) else {
            return false;
        };
        let removed = indices.remove(index);
        if indices.is_empty() {
            self.map.remove(name);
        }
        removed
    }

    pub fn remove(&mut self, name: &str) -> Option<SortedSlabIndices> {
        self.map.remove(name)
    }

    pub fn into_persistent(self) -> BTreeMap<Box<str>, SortedSlabIndices> {
        self.map
            .into_iter()
            .map(|(name, indices)| (name.to_string().into_boxed_str(), indices))
            .collect()
    }

    pub fn construct_name_pool(data: BTreeMap<Box<str>, SortedSlabIndices>) -> Self {
        let name_pool_time = Instant::now();
        let mut map = BTreeMap::new();
        for (name, indices) in data {
            let interned = NAME_POOL.push(&name);
            map.insert(interned, indices);
        }
        info!(
            "Name pool construction time: {:?}, count: {}",
            name_pool_time.elapsed(),
            NAME_POOL.len(),
        );
        Self { map }
    }
}
