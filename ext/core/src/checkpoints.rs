use crate::schema::DesignProject;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

const MAX_CHECKPOINTS_PER_PROJECT: usize = 50;
const INLINE_BLOB_THRESHOLD: usize = 4 * 1024;
const BLOB_READ_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
const FILE_HASH_CACHE_MAX_ENTRIES: usize = 16_384;
const BLOB_SUBDIR: &str = "checkpoint-blobs";

pub const TOKENS_JSON: &str = "_system/tokens.json";
pub const TOKENS_CSS: &str = "_system/tokens.css";
pub const DESIGN_MD: &str = "design.md";
const FIXED_FILES: &[&str] = &[
    "manifest.json",
    TOKENS_JSON,
    TOKENS_CSS,
    "_system/system.css",
    DESIGN_MD,
];

pub type FileChanges = BTreeMap<PathBuf, Option<Vec<u8>>>;

pub fn safe_path(dir: &Path, relative: &Path) -> Result<PathBuf, String> {
    let mut path = dir.to_path_buf();
    if relative.as_os_str().is_empty() {
        return Err("Empty project file path".into());
    }
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(format!("Invalid project file path {}", relative.display()));
        };
        path.push(name);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!(
                    "Project file path crosses a symlink: {}",
                    relative.display()
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Inspect {}: {error}", path.display())),
        }
    }
    Ok(path)
}

fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Read {}: {error}", path.display())),
    }
}

/// Reads and parses `manifest.json` directly without scanning project HTML files.
#[allow(dead_code)]
pub fn read_manifest_only(dir: &Path) -> Result<DesignProject, String> {
    let bytes = read_optional(&safe_path(dir, Path::new("manifest.json"))?)?
        .ok_or_else(|| "Project has no manifest.json".to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| format!("Invalid project manifest: {e}"))
}

fn collect_html(dir: &Path, project: &Path, files: &mut BTreeSet<PathBuf>) -> Result<(), String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        let path = entry.path();
        if kind.is_dir() {
            collect_html(&path, project, files)?;
        } else if kind.is_file()
            && path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("html"))
        {
            files.insert(
                path.strip_prefix(project)
                    .map_err(|e| e.to_string())?
                    .to_owned(),
            );
        }
    }
    Ok(())
}

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(bytes);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn hex_sha256(hash: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in hash {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn default_blob_dir() -> PathBuf {
    crate::paths::resolve_cache_root().join(BLOB_SUBDIR)
}

fn blob_path_for(blob_dir: &Path, hash: &[u8; 32]) -> PathBuf {
    blob_dir.join(hex_sha256(hash))
}

const STALE_BLOB_MIN_AGE: Duration = Duration::from_secs(60);

type BlobRefKey = (PathBuf, [u8; 32]);
type BlobRefMap = HashMap<BlobRefKey, usize>;

static LIVE_BLOB_REFS: LazyLock<Mutex<BlobRefMap>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static SWEPT_BLOB_DIRS: LazyLock<Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

#[derive(Debug)]
struct DiskBlobLease {
    blob_dir: PathBuf,
    hash: [u8; 32],
}

impl DiskBlobLease {
    fn acquire(blob_dir: &Path, hash: [u8; 32]) -> Arc<Self> {
        let dir = blob_dir.to_path_buf();
        {
            let mut refs = LIVE_BLOB_REFS.lock().unwrap_or_else(|e| e.into_inner());
            *refs.entry((dir.clone(), hash)).or_insert(0) += 1;
        }
        Arc::new(Self {
            blob_dir: dir,
            hash,
        })
    }

    fn try_acquire_existing(blob_dir: &Path, hash: [u8; 32]) -> Option<Arc<Self>> {
        let dir = blob_dir.to_path_buf();
        let mut refs = LIVE_BLOB_REFS.lock().unwrap_or_else(|e| e.into_inner());
        if !blob_path_for(blob_dir, &hash).is_file() {
            return None;
        }
        *refs.entry((dir.clone(), hash)).or_insert(0) += 1;
        drop(refs);
        Some(Arc::new(Self {
            blob_dir: dir,
            hash,
        }))
    }
}

impl Drop for DiskBlobLease {
    fn drop(&mut self) {
        let mut refs = LIVE_BLOB_REFS.lock().unwrap_or_else(|e| e.into_inner());
        let key = (self.blob_dir.clone(), self.hash);
        let should_delete = match refs.get_mut(&key) {
            Some(count) if *count > 1 => {
                *count -= 1;
                false
            }
            Some(_) => {
                refs.remove(&key);
                true
            }
            None => false,
        };
        if should_delete {
            BLOB_READ_CACHE.evict(&self.blob_dir, self.hash);
            let _ = fs::remove_file(blob_path_for(&self.blob_dir, &self.hash));
        }
    }
}

fn is_sha256_hex_name(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

fn sweep_stale_blobs_once(blob_dir: &Path) {
    let should_sweep = {
        let mut swept = SWEPT_BLOB_DIRS.lock().unwrap_or_else(|e| e.into_inner());
        swept.insert(blob_dir.to_path_buf())
    };
    if !should_sweep {
        return;
    }
    let Ok(entries) = fs::read_dir(blob_dir) else {
        return;
    };
    let now = SystemTime::now();
    let live_names: HashSet<String> = {
        let refs = LIVE_BLOB_REFS.lock().unwrap_or_else(|e| e.into_inner());
        refs.keys()
            .filter(|(dir, _)| dir.as_path() == blob_dir)
            .map(|(_, hash)| hex_sha256(hash))
            .collect()
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_sha256_hex_name(name) || live_names.contains(name) {
            continue;
        }
        let stale = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|ts| now.duration_since(ts).ok())
            .is_some_and(|age| age >= STALE_BLOB_MIN_AGE);
        if stale {
            let _ = fs::remove_file(&path);
        }
    }
}

fn write_disk_blob(blob_dir: &Path, hash: &[u8; 32], bytes: &[u8]) -> Result<Arc<DiskBlobLease>, String> {
    sweep_stale_blobs_once(blob_dir);
    let lease = DiskBlobLease::acquire(blob_dir, *hash);
    let target = blob_path_for(blob_dir, hash);
    if target.is_file() {
        return Ok(lease);
    }
    fs::create_dir_all(blob_dir).map_err(|e| format!("Create checkpoint blob dir: {e}"))?;
    static BLOB_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = BLOB_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = blob_dir.join(format!(".blob.{}.{seq}.tmp", std::process::id()));
    let write_res = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut file| file.write_all(bytes));
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Write checkpoint blob: {err}"));
    }
    if let Err(err) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        if !target.is_file() {
            return Err(format!("Publish checkpoint blob: {err}"));
        }
    }
    Ok(lease)
}

struct BlobReadEntry {
    bytes: Arc<[u8]>,
    last_access: u64,
}

#[derive(Default)]
struct BlobReadCacheState {
    entries: HashMap<(PathBuf, [u8; 32]), BlobReadEntry>,
    total_bytes: usize,
    clock: u64,
}

struct BlobReadCache(Mutex<BlobReadCacheState>);

impl BlobReadCache {
    fn new() -> Self {
        Self(Mutex::new(BlobReadCacheState::default()))
    }

    fn get(&self, blob_dir: &Path, hash: [u8; 32]) -> Option<Arc<[u8]>> {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        guard.clock = guard.clock.wrapping_add(1);
        let tick = guard.clock;
        let entry = guard.entries.get_mut(&(blob_dir.to_path_buf(), hash))?;
        entry.last_access = tick;
        Some(Arc::clone(&entry.bytes))
    }

    fn insert(&self, blob_dir: &Path, hash: [u8; 32], bytes: Arc<[u8]>) {
        let size = bytes.len();
        if size > BLOB_READ_CACHE_MAX_BYTES {
            return;
        }
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let key = (blob_dir.to_path_buf(), hash);
        if guard.entries.contains_key(&key) {
            guard.clock = guard.clock.wrapping_add(1);
            let tick = guard.clock;
            if let Some(existing) = guard.entries.get_mut(&key) {
                existing.last_access = tick;
            }
            return;
        }
        if guard.total_bytes.saturating_add(size) > BLOB_READ_CACHE_MAX_BYTES {
            let mut by_age: Vec<(u64, (PathBuf, [u8; 32]))> = guard
                .entries
                .iter()
                .map(|(k, v)| (v.last_access, k.clone()))
                .collect();
            by_age.sort_unstable_by_key(|(age, _)| *age);
            for (_, old_key) in by_age {
                if guard.total_bytes.saturating_add(size) <= BLOB_READ_CACHE_MAX_BYTES {
                    break;
                }
                if let Some(removed) = guard.entries.remove(&old_key) {
                    guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
                }
            }
        }
        guard.clock = guard.clock.wrapping_add(1);
        let tick = guard.clock;
        guard.total_bytes = guard.total_bytes.saturating_add(size);
        guard.entries.insert(key, BlobReadEntry { bytes, last_access: tick });
    }

    fn evict(&self, blob_dir: &Path, hash: [u8; 32]) {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(removed) = guard.entries.remove(&(blob_dir.to_path_buf(), hash)) {
            guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
        }
    }
}

static BLOB_READ_CACHE: LazyLock<BlobReadCache> = LazyLock::new(BlobReadCache::new);

fn read_disk_blob(blob_dir: &Path, hash: [u8; 32]) -> Result<Arc<[u8]>, String> {
    if let Some(cached) = BLOB_READ_CACHE.get(blob_dir, hash) {
        return Ok(cached);
    }
    let path = blob_path_for(blob_dir, &hash);
    let raw = fs::read(&path).map_err(|e| format!("Read checkpoint blob {}: {e}", path.display()))?;
    let bytes: Arc<[u8]> = raw.into();
    BLOB_READ_CACHE.insert(blob_dir, hash, Arc::clone(&bytes));
    Ok(bytes)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct StatStamp {
    modified: SystemTime,
    len: u64,
}

struct CachedFileHash {
    stamp: StatStamp,
    hash: [u8; 32],
    last_access: u64,
}

#[derive(Default)]
struct FileHashCacheState {
    entries: HashMap<PathBuf, CachedFileHash>,
    clock: u64,
}

struct FileHashCache(Mutex<FileHashCacheState>);

impl FileHashCache {
    fn new() -> Self {
        Self(Mutex::new(FileHashCacheState::default()))
    }

    fn get(&self, path: &Path, stamp: StatStamp) -> Option<[u8; 32]> {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        guard.clock = guard.clock.wrapping_add(1);
        let tick = guard.clock;
        let entry = guard.entries.get_mut(path)?;
        if entry.stamp == stamp {
            entry.last_access = tick;
            return Some(entry.hash);
        }
        None
    }

    fn insert(&self, path: &Path, stamp: StatStamp, hash: [u8; 32]) {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if guard.entries.len() >= FILE_HASH_CACHE_MAX_ENTRIES && !guard.entries.contains_key(path) {
            let evict_count = FILE_HASH_CACHE_MAX_ENTRIES / 4;
            let mut by_age: Vec<(u64, PathBuf)> = guard
                .entries
                .iter()
                .map(|(k, v)| (v.last_access, k.clone()))
                .collect();
            by_age.select_nth_unstable_by_key(evict_count - 1, |(age, _)| *age);
            for (_, old_path) in by_age.into_iter().take(evict_count) {
                guard.entries.remove(&old_path);
            }
        }
        guard.clock = guard.clock.wrapping_add(1);
        let tick = guard.clock;
        guard.entries.insert(
            path.to_path_buf(),
            CachedFileHash {
                stamp,
                hash,
                last_access: tick,
            },
        );
    }
}

static FILE_HASH_CACHE: LazyLock<FileHashCache> = LazyLock::new(FileHashCache::new);

#[derive(Debug)]
enum ContentBlob {
    Inline {
        hash: [u8; 32],
        bytes: Vec<u8>,
    },
    Disk {
        hash: [u8; 32],
        len: usize,
        loaded: OnceLock<Box<[u8]>>,
        _lease: Arc<DiskBlobLease>,
    },
}

impl ContentBlob {
    fn inline(hash: [u8; 32], bytes: Vec<u8>) -> Self {
        Self::Inline { hash, bytes }
    }

    fn disk(hash: [u8; 32], len: usize, lease: Arc<DiskBlobLease>) -> Self {
        Self::Disk {
            hash,
            len,
            loaded: OnceLock::new(),
            _lease: lease,
        }
    }

    fn hash(&self) -> &[u8; 32] {
        match self {
            Self::Inline { hash, .. } | Self::Disk { hash, .. } => hash,
        }
    }

    fn len(&self) -> usize {
        match self {
            Self::Inline { bytes, .. } => bytes.len(),
            Self::Disk { len, .. } => *len,
        }
    }

    #[cfg(test)]
    fn is_disk(&self) -> bool {
        matches!(self, Self::Disk { .. })
    }

    #[cfg(test)]
    fn inline_memory_bytes(&self) -> usize {
        match self {
            Self::Inline { bytes, .. } => bytes.len(),
            Self::Disk { loaded, .. } => loaded.get().map_or(0, |b| b.len()),
        }
    }

    fn read_bytes(&self, blob_dir: Option<&Path>) -> Result<Vec<u8>, String> {
        match self {
            Self::Inline { bytes, .. } => Ok(bytes.clone()),
            Self::Disk { hash, loaded, .. } => {
                if let Some(cached) = loaded.get() {
                    return Ok(cached.to_vec());
                }
                let dir = blob_dir.ok_or_else(|| "Checkpoint blob store unavailable".to_string())?;
                read_disk_blob(dir, *hash).map(|arc| arc.to_vec())
            }
        }
    }

    fn as_slice(&self, blob_dir: Option<&Path>) -> Option<&[u8]> {
        match self {
            Self::Inline { bytes, .. } => Some(bytes.as_slice()),
            Self::Disk { hash, loaded, .. } => {
                if let Some(cached) = loaded.get() {
                    return Some(cached);
                }
                let dir = blob_dir?;
                let arc = read_disk_blob(dir, *hash).ok()?;
                Some(loaded.get_or_init(|| arc.to_vec().into_boxed_slice()))
            }
        }
    }
}

impl PartialEq for ContentBlob {
    fn eq(&self, other: &Self) -> bool {
        self.len() == other.len() && self.hash() == other.hash()
    }
}

impl Eq for ContentBlob {}

fn store_bytes_as_blob(bytes: Vec<u8>, blob_dir: Option<&Path>) -> ContentBlob {
    let hash = sha256_bytes(&bytes);
    if bytes.len() > INLINE_BLOB_THRESHOLD {
        if let Some(bdir) = blob_dir {
            if let Ok(lease) = write_disk_blob(bdir, &hash, &bytes) {
                return ContentBlob::disk(hash, bytes.len(), lease);
            }
        }
    }
    ContentBlob::inline(hash, bytes)
}

fn capture_file_blob(
    full_path: &Path,
    rel_path: &Path,
    blob_dir: Option<&Path>,
) -> Result<Option<ContentBlob>, String> {
    let meta = match fs::metadata(full_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Inspect {}: {error}", full_path.display())),
    };
    let len = meta.len() as usize;
    let modified = meta.modified().ok();
    let keep_inline = len <= INLINE_BLOB_THRESHOLD
        || rel_path.to_str() == Some(TOKENS_JSON);

    if !keep_inline {
        if let Some(bdir) = blob_dir {
            if let Some(mtime) = modified {
                let stamp = StatStamp {
                    modified: mtime,
                    len: meta.len(),
                };
                if let Some(cached_hash) = FILE_HASH_CACHE.get(full_path, stamp) {
                    if let Some(lease) = DiskBlobLease::try_acquire_existing(bdir, cached_hash) {
                        return Ok(Some(ContentBlob::disk(cached_hash, len, lease)));
                    }
                }
            }
            let Some(bytes) = read_optional(full_path)? else {
                return Ok(None);
            };
            let hash = sha256_bytes(&bytes);
            if let Ok(lease) = write_disk_blob(bdir, &hash, &bytes) {
                if let Some(mtime) = modified {
                    if bytes.len() as u64 == meta.len() {
                        FILE_HASH_CACHE.insert(
                            full_path,
                            StatStamp {
                                modified: mtime,
                                len: meta.len(),
                            },
                            hash,
                        );
                    }
                }
                return Ok(Some(ContentBlob::disk(hash, bytes.len(), lease)));
            }
            return Ok(Some(ContentBlob::inline(hash, bytes)));
        }
    }

    let Some(bytes) = read_optional(full_path)? else {
        return Ok(None);
    };
    let hash = sha256_bytes(&bytes);
    Ok(Some(ContentBlob::inline(hash, bytes)))
}

#[derive(Debug, Default)]
pub struct ProjectSnapshot {
    files: BTreeMap<PathBuf, ContentBlob>,
    blob_dir: Option<PathBuf>,
}

impl PartialEq for ProjectSnapshot {
    fn eq(&self, other: &Self) -> bool {
        self.files == other.files
    }
}

impl Eq for ProjectSnapshot {}

/// Captures a project snapshot when `manifest.json` exists, returning `Ok(None)`
/// if the project directory or `manifest.json` has not been created yet.
pub fn snapshot_project(dir: &Path) -> Result<Option<ProjectSnapshot>, String> {
    if !dir.is_dir() || !safe_path(dir, Path::new("manifest.json"))?.is_file() {
        return Ok(None);
    }
    ProjectSnapshot::capture(dir).map(Some)
}

impl ProjectSnapshot {
    pub fn capture(dir: &Path) -> Result<Self, String> {
        let blob_dir = default_blob_dir();
        Self::capture_with_blob_dir(dir, Some(blob_dir.as_path()))
    }

    pub fn capture_with_blob_dir(dir: &Path, blob_dir: Option<&Path>) -> Result<Self, String> {
        let mut paths: BTreeSet<PathBuf> = FIXED_FILES.iter().map(PathBuf::from).collect();
        collect_html(&safe_path(dir, Path::new("pages"))?, dir, &mut paths)?;
        let manifest_path = PathBuf::from("manifest.json");
        let manifest = read_optional(&safe_path(dir, &manifest_path)?)?;
        if let Some(project) = manifest
            .as_deref()
            .and_then(|raw| serde_json::from_slice::<DesignProject>(raw).ok())
        {
            paths.extend(
                project
                    .frames
                    .iter()
                    .map(|frame| PathBuf::from(&frame.file))
                    .filter(|path| !path.starts_with("_races")),
            );
        }
        let mut files = BTreeMap::new();
        if let Some(manifest_bytes) = manifest {
            files.insert(manifest_path.clone(), store_bytes_as_blob(manifest_bytes, blob_dir));
        }
        paths.remove(&manifest_path);
        for path in paths {
            let full = safe_path(dir, &path)?;
            if let Some(blob) = capture_file_blob(&full, &path, blob_dir)? {
                files.insert(path, blob);
            }
        }
        Ok(Self {
            files,
            blob_dir: blob_dir.map(Path::to_path_buf),
        })
    }

    pub fn get(&self, path: &str) -> Option<&[u8]> {
        self.files
            .get(Path::new(path))
            .and_then(|blob| blob.as_slice(self.blob_dir.as_deref()))
    }

    pub fn read_bytes(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.files
            .get(Path::new(path))
            .map(|blob| blob.read_bytes(self.blob_dir.as_deref()))
            .transpose()
    }

    pub fn optional_manifest(&self) -> Result<Option<DesignProject>, String> {
        let Some(bytes) = self.read_bytes("manifest.json")? else {
            return Ok(None);
        };
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| format!("Invalid project manifest: {e}"))
    }

    pub fn manifest(&self) -> Result<DesignProject, String> {
        self.optional_manifest()?
            .ok_or_else(|| "Project has no manifest.json".to_string())
    }

    pub fn revision(&self, design_md: Option<&str>) -> String {
        let mut hash = Sha256::new();
        for (path, blob) in &self.files {
            let path_bytes = path.as_os_str().as_encoded_bytes();
            hash.update((path_bytes.len() as u64).to_be_bytes());
            hash.update(path_bytes);
            hash.update((blob.len() as u64).to_be_bytes());
            hash.update(blob.hash());
        }
        let design_bytes = design_md.unwrap_or_default().as_bytes();
        hash.update((design_bytes.len() as u64).to_be_bytes());
        hash.update(design_bytes);
        format!("{:x}", hash.finalize())
    }

    pub fn changed_files(&self, other: &Self) -> Vec<String> {
        self.files
            .keys()
            .chain(other.files.keys())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .filter(|path| self.files.get(*path) != other.files.get(*path))
            .map(|path| path.to_string_lossy().into_owned())
            .collect()
    }

    /// Computes the `FileChanges` needed to transform `self` into `target`.
    pub fn diff(&self, target: &Self) -> Result<FileChanges, String> {
        let mut changes = FileChanges::new();
        for path in self
            .files
            .keys()
            .filter(|path| !target.files.contains_key(*path))
        {
            changes.insert(path.clone(), None);
        }
        for (path, target_blob) in &target.files {
            if self.files.get(path) != Some(target_blob) {
                let bytes = target_blob.read_bytes(target.blob_dir.as_deref())?;
                changes.insert(path.clone(), Some(bytes));
            }
        }
        Ok(changes)
    }

    #[cfg(test)]
    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    #[cfg(test)]
    pub fn disk_blob_count(&self) -> usize {
        self.files.values().filter(|blob| blob.is_disk()).count()
    }

    #[cfg(test)]
    pub fn inline_bytes(&self) -> usize {
        self.files.values().map(ContentBlob::inline_memory_bytes).sum()
    }

    fn restore(&self, dir: &Path, current: &Self) -> Result<(), String> {
        let changes = current.diff(self)?;
        replace_files(dir, changes)
    }
}

pub fn text_change(changes: &mut FileChanges, path: impl Into<PathBuf>, text: String) {
    changes.insert(path.into(), Some(text.into_bytes()));
}

/// Stage the new files and rollback copies before publishing any change. Callers
/// hold the core state lock across validation, publication, and history updates.
pub fn replace_files(dir: &Path, changes: FileChanges) -> Result<(), String> {
    apply_file_changes(dir, changes, false).map(drop)
}

/// Alias for `replace_files` so callers can apply a `FileChanges` batch directly.
#[allow(dead_code)]
pub fn apply_changes(dir: &Path, changes: FileChanges) -> Result<(), String> {
    replace_files(dir, changes)
}

fn apply_file_changes(
    dir: &Path,
    changes: FileChanges,
    checkpoint: bool,
) -> Result<FileChanges, String> {
    if changes.is_empty() {
        return Ok(FileChanges::new());
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let stage = dir.join(format!(
        ".lane-txn-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir(&stage).map_err(|e| format!("Create project transaction: {e}"))?;
    let result = (|| {
        let mut staged = Vec::new();
        let mut inverse = FileChanges::new();
        for (idx, (relative, next)) in changes.into_iter().enumerate() {
            let target = safe_path(dir, &relative)?;
            let previous = read_optional(&target)?;
            if previous == next {
                continue;
            }
            let stage_bytes =
                |name: &str, bytes: Option<&[u8]>| -> Result<Option<PathBuf>, String> {
                    bytes
                        .map(|bytes| {
                            let path = stage.join(format!("{idx}-{name}"));
                            fs::write(&path, bytes).map_err(|e| e.to_string())?;
                            Ok(path)
                        })
                        .transpose()
                };
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let next_file = stage_bytes("next", next.as_deref())?;
            let previous_file = stage_bytes("previous", previous.as_deref())?;
            staged.push((target, next_file, previous_file));
            if checkpoint {
                inverse.insert(relative, previous);
            }
        }
        // Publish the indexes after the files they reference.
        let manifest = dir.join("manifest.json");
        let references = dir.join("canvas-references.json");
        staged.sort_by_key(|(path, _, _)| path == &manifest || path == &references);
        let publish = |target: &Path, source: Option<&Path>| match source {
            Some(source) => fs::rename(source, target),
            None => fs::remove_file(target),
        };
        for (index, (target, next, _)) in staged.iter().enumerate() {
            if let Err(error) = publish(target, next.as_deref()) {
                for (path, _, previous) in staged[..index].iter().rev() {
                    if let Err(rollback) = publish(path, previous.as_deref()) {
                        return Err(format!(
                            "Replace {}: {error}. Rollback {}: {rollback}. Recovery files: {}",
                            target.display(),
                            path.display(),
                            stage.display()
                        ));
                    }
                }
                return Err(format!("Replace {}: {error}", target.display()));
            }
        }
        Ok(inverse)
    })();
    if !result
        .as_ref()
        .is_err_and(|error: &String| error.contains("Recovery files:"))
    {
        let _ = fs::remove_dir_all(&stage);
    }
    result
}

#[derive(Debug)]
struct Checkpoint {
    content: CheckpointContent,
    turn_id: Option<String>,
}

#[derive(Debug)]
enum CheckpointContent {
    Snapshot(ProjectSnapshot),
    Changes(FileChanges),
}

#[derive(Debug, Default)]
pub struct CheckpointStore {
    undo: HashMap<PathBuf, Vec<Checkpoint>>,
    redo: HashMap<PathBuf, Vec<Checkpoint>>,
}

impl CheckpointStore {
    pub fn record(&mut self, dir: &Path, snapshot: ProjectSnapshot, turn_id: Option<String>) {
        self.push_undo(dir, CheckpointContent::Snapshot(snapshot), turn_id);
    }

    pub fn apply_promotion(&mut self, dir: &Path, changes: FileChanges) -> Result<bool, String> {
        let inverse = apply_file_changes(dir, changes, true)?;
        if inverse.is_empty() {
            return Ok(false);
        }
        self.push_undo(dir, CheckpointContent::Changes(inverse), None);
        Ok(true)
    }

    fn push_undo(&mut self, dir: &Path, content: CheckpointContent, turn_id: Option<String>) {
        let stack = self.undo.entry(dir.to_owned()).or_default();
        if stack.len() >= MAX_CHECKPOINTS_PER_PROJECT {
            stack.remove(0);
        }
        stack.push(Checkpoint { content, turn_id });
        self.redo.remove(dir);
    }

    pub fn restore(
        &mut self,
        dir: &Path,
        redo: bool,
        turn_id: Option<&str>,
    ) -> Result<Option<DesignProject>, String> {
        let (from, to) = if redo {
            (&mut self.redo, &mut self.undo)
        } else {
            (&mut self.undo, &mut self.redo)
        };
        let Some(stack) = from.get_mut(dir) else {
            return Ok(None);
        };
        let Some(target) = stack.last() else {
            return Ok(None);
        };
        if turn_id.is_some_and(|id| target.turn_id.as_deref() != Some(id)) {
            return Err("Undo newer changes first before reverting this turn".into());
        }
        let (manifest, inverse) = match &target.content {
            CheckpointContent::Snapshot(snapshot) => {
                let manifest = snapshot.manifest()?;
                let current =
                    ProjectSnapshot::capture_with_blob_dir(dir, snapshot.blob_dir.as_deref())?;
                snapshot.restore(dir, &current)?;
                (manifest, CheckpointContent::Snapshot(current))
            }
            CheckpointContent::Changes(changes) => {
                let manifest_file = Path::new("manifest.json");
                let current_manifest;
                let bytes = match changes.get(manifest_file) {
                    Some(bytes) => bytes.as_deref(),
                    None => {
                        current_manifest = read_optional(&safe_path(dir, manifest_file)?)?;
                        current_manifest.as_deref()
                    }
                }
                .ok_or("Project has no manifest.json")?;
                let manifest = serde_json::from_slice(bytes)
                    .map_err(|error| format!("Invalid project manifest: {error}"))?;
                let mut surviving_changes = FileChanges::new();
                for (path, bytes) in changes {
                    // Discard is independent of project history.
                    if !path.starts_with("_races") || safe_path(dir, path)?.is_file() {
                        surviving_changes.insert(path.clone(), bytes.clone());
                    }
                }
                let inverse = apply_file_changes(dir, surviving_changes, true)?;
                (manifest, CheckpointContent::Changes(inverse))
            }
        };
        let turn_id = stack.pop().and_then(|step| step.turn_id);
        to.entry(dir.to_owned()).or_default().push(Checkpoint {
            content: inverse,
            turn_id,
        });
        Ok(Some(manifest))
    }

    pub fn can_restore(&self, dir: &Path, redo: bool) -> bool {
        let stacks = if redo { &self.redo } else { &self.undo };
        stacks.get(dir).is_some_and(|stack| !stack.is_empty())
    }

    pub fn turn_state(&self, dir: &Path) -> crate::schema::HistoryTurnState {
        let top_undo_turn_id = self
            .undo
            .get(dir)
            .and_then(|stack| stack.last())
            .and_then(|step| step.turn_id.clone());
        let top_redo_turn_id = self
            .redo
            .get(dir)
            .and_then(|stack| stack.last())
            .and_then(|step| step.turn_id.clone());
        let reverted_turn_ids = self
            .redo
            .get(dir)
            .map(|stack| {
                stack
                    .iter()
                    .filter_map(|step| step.turn_id.clone())
                    .collect()
            })
            .unwrap_or_default();
        crate::schema::HistoryTurnState {
            top_undo_turn_id,
            top_redo_turn_id,
            reverted_turn_ids,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_and_tokens_undo_and_redo_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let write = |name: &str, html: &str, token: &str, new_frame: Option<&str>| {
            let mut changes = FileChanges::new();
            text_change(
                &mut changes,
                "manifest.json",
                format!(r#"{{"name":"{name}"}}"#),
            );
            text_change(&mut changes, "pages/one.html", html.into());
            text_change(&mut changes, TOKENS_JSON, token.into());
            text_change(&mut changes, TOKENS_CSS, format!("/* {token} */"));
            if let Some(html) = new_frame {
                text_change(&mut changes, "pages/two.html", html.into());
            }
            replace_files(dir, changes).unwrap();
        };

        write("first", "<h1>Before</h1>", "old", None);
        let before = ProjectSnapshot::capture(dir).unwrap();
        let mut history = CheckpointStore::default();
        history.record(dir, before, Some("turn-1".into()));
        write("second", "<h1>After</h1>", "new", Some("<p>New frame</p>"));

        assert!(history.restore(dir, false, Some("wrong-turn")).is_err());
        assert_eq!(
            history
                .restore(dir, false, Some("turn-1"))
                .unwrap()
                .unwrap()
                .name,
            "first"
        );
        let snapshot = ProjectSnapshot::capture(dir).unwrap();
        assert_eq!(
            snapshot.get("pages/one.html"),
            Some(b"<h1>Before</h1>".as_slice())
        );
        assert_eq!(snapshot.get("pages/two.html"), None);
        assert_eq!(snapshot.get(TOKENS_JSON), Some(b"old".as_slice()));
        assert_eq!(snapshot.get(TOKENS_CSS), Some(b"/* old */".as_slice()));

        assert_eq!(
            history
                .restore(dir, true, Some("turn-1"))
                .unwrap()
                .unwrap()
                .name,
            "second"
        );
        let snapshot = ProjectSnapshot::capture(dir).unwrap();
        assert_eq!(
            snapshot.get("pages/one.html"),
            Some(b"<h1>After</h1>".as_slice())
        );
        assert_eq!(
            snapshot.get("pages/two.html"),
            Some(b"<p>New frame</p>".as_slice())
        );
        assert_eq!(snapshot.get(TOKENS_JSON), Some(b"new".as_slice()));
    }

    #[test]
    fn snapshot_project_returns_none_when_manifest_missing() {
        let dir = tempfile::tempdir().unwrap();
        assert!(snapshot_project(&dir.path().join("missing")).unwrap().is_none());
        assert!(snapshot_project(dir.path()).unwrap().is_none());
        fs::write(dir.path().join("manifest.json"), r#"{"name":"Demo"}"#).unwrap();
        let snap = snapshot_project(dir.path()).unwrap().unwrap();
        assert_eq!(snap.manifest().unwrap().name, "Demo");
        assert_eq!(read_manifest_only(dir.path()).unwrap().name, "Demo");
    }

    #[test]
    fn ordinary_project_snapshot_excludes_race_history_and_candidate_workspaces() {
        let dir = tempfile::tempdir().unwrap();
        let race = dir.path().join("_races/race-1");
        let candidate = race.join("cand-1/pages");
        fs::create_dir_all(&candidate).unwrap();
        fs::write(race.join("race.json"), "{}").unwrap();
        fs::write(candidate.join("home.html"), "<h1>Candidate</h1>").unwrap();
        fs::write(candidate.join("race.json"), "{}").unwrap();

        let snapshot = ProjectSnapshot::capture(dir.path()).unwrap();
        assert!(snapshot.get("_races/race-1/race.json").is_none());
        assert!(snapshot.files.is_empty());
    }

    #[test]
    fn invalid_batch_leaves_previous_files_intact() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("design.md"), "before").unwrap();
        fs::create_dir(dir.path().join("pages")).unwrap();
        let mut changes = FileChanges::new();
        text_change(&mut changes, "design.md", "after".into());
        text_change(&mut changes, "pages", "cannot replace a directory".into());
        assert!(replace_files(dir.path(), changes).is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join("design.md")).unwrap(),
            "before"
        );
    }

    fn mega_frame_json(i: usize, rel: &str) -> serde_json::Value {
        serde_json::json!({
            "id": format!("frame-{i:04}"),
            "page": "page-1",
            "title": format!("Frame {i}"),
            "file": rel,
            "device": "desktop",
            "width": 1440,
            "height": 900,
            "x": (i as i32) * 1500,
            "y": 0
        })
    }

    fn seed_mega_project(dir: &Path, total_frames: usize, pad: &str) {
        fs::create_dir_all(dir.join("pages")).unwrap();
        let mut frames_json = Vec::with_capacity(total_frames);
        for i in 0..total_frames {
            let rel = format!("pages/frame-{i:04}.html");
            let body = if i < 260 {
                format!("<!doctype html><h1>Template {}</h1><p>{pad}</p>", i % 10)
            } else {
                format!("<!doctype html><h1>Unique {i}</h1><p>{pad}</p>")
            };
            fs::write(dir.join(&rel), body).unwrap();
            frames_json.push(mega_frame_json(i, &rel));
        }
        let manifest_v1 = serde_json::json!({
            "name": "MegaProject v1",
            "pages": [{"id": "page-1", "title": "Page 1"}],
            "frames": frames_json
        });
        fs::write(dir.join("manifest.json"), manifest_v1.to_string()).unwrap();
    }

    fn apply_mega_mutations(dir: &Path, pad: &str) -> (String, String, String) {
        let edited_a = format!("<!doctype html><h1>Edited 0</h1><p>{pad}</p>");
        let edited_b = format!("<!doctype html><h1>Edited 300</h1><p>{pad}</p>");
        let added_a = format!("<!doctype html><h1>Added A</h1><p>{pad}</p>");
        fs::write(dir.join("pages/frame-0000.html"), &edited_a).unwrap();
        fs::write(dir.join("pages/frame-0300.html"), &edited_b).unwrap();
        fs::remove_file(dir.join("pages/frame-0005.html")).unwrap();
        fs::remove_file(dir.join("pages/frame-0519.html")).unwrap();
        fs::write(dir.join("pages/frame-extra.html"), &added_a).unwrap();
        let manifest_v2 = serde_json::json!({
            "name": "MegaProject v2",
            "pages": [{"id": "page-1", "title": "Page 1"}],
            "frames": []
        });
        fs::write(dir.join("manifest.json"), manifest_v2.to_string()).unwrap();
        (edited_a, edited_b, added_a)
    }

    #[test]
    fn deduplicates_500_plus_html_files_into_disk_blobs_and_restores_accurately() {
        let proj = tempfile::tempdir().unwrap();
        let blobs = tempfile::tempdir().unwrap();
        let dir = proj.path();
        let blob_dir = blobs.path().join(BLOB_SUBDIR);
        let total_frames = 520usize;
        let pad = "X".repeat(5200);
        seed_mega_project(dir, total_frames, &pad);

        assert_eq!(read_manifest_only(dir).unwrap().frames.len(), total_frames);

        let snap1 = ProjectSnapshot::capture_with_blob_dir(dir, Some(&blob_dir)).unwrap();
        assert_eq!(snap1.file_count(), total_frames + 1);
        assert_eq!(snap1.disk_blob_count(), total_frames + 1);
        assert_eq!(snap1.inline_bytes(), 0);
        assert_eq!(fs::read_dir(&blob_dir).unwrap().count(), 271);

        let snap2 = ProjectSnapshot::capture_with_blob_dir(dir, Some(&blob_dir)).unwrap();
        assert_eq!(snap1, snap2);
        assert!(snap1.changed_files(&snap2).is_empty());
        assert_eq!(snap1.revision(None), snap2.revision(None));

        let mut store = CheckpointStore::default();
        store.record(dir, snap1, Some("turn-big".into()));

        let (edited_a, edited_b, added_a) = apply_mega_mutations(dir, &pad);
        let snap3 = ProjectSnapshot::capture_with_blob_dir(dir, Some(&blob_dir)).unwrap();
        let diff = snap2.diff(&snap3).unwrap();
        assert_eq!(diff.get(Path::new("pages/frame-0005.html")), Some(&None));
        assert_eq!(diff.get(Path::new("pages/frame-0519.html")), Some(&None));
        assert_eq!(
            diff.get(Path::new("pages/frame-0000.html")),
            Some(&Some(edited_a.as_bytes().to_vec()))
        );
        assert_eq!(
            diff.get(Path::new("pages/frame-extra.html")),
            Some(&Some(added_a.as_bytes().to_vec()))
        );

        let restored = store.restore(dir, false, Some("turn-big")).unwrap().unwrap();
        assert_eq!(restored.name, "MegaProject v1");
        assert!(!dir.join("pages/frame-extra.html").exists());
        assert!(dir.join("pages/frame-0005.html").is_file());
        assert!(dir.join("pages/frame-0519.html").is_file());
        assert!(fs::read_to_string(dir.join("pages/frame-0000.html"))
            .unwrap()
            .contains("Template 0"));
        assert!(fs::read_to_string(dir.join("pages/frame-0300.html"))
            .unwrap()
            .contains("Unique 300"));

        let redone = store.restore(dir, true, Some("turn-big")).unwrap().unwrap();
        assert_eq!(redone.name, "MegaProject v2");
        assert!(!dir.join("pages/frame-0005.html").exists());
        assert!(!dir.join("pages/frame-0519.html").exists());
        assert_eq!(fs::read_to_string(dir.join("pages/frame-extra.html")).unwrap(), added_a);
        assert_eq!(fs::read_to_string(dir.join("pages/frame-0000.html")).unwrap(), edited_a);
        assert_eq!(fs::read_to_string(dir.join("pages/frame-0300.html")).unwrap(), edited_b);
    }

    #[test]
    fn evicted_checkpoint_blobs_are_reclaimed_from_disk() {
        let project = tempfile::tempdir().unwrap();
        let blobs = tempfile::tempdir().unwrap();
        let dir = project.path();
        let blob_dir = blobs.path();
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"GC","frames":[{"id":"f1","file":"pages/f1.html"}]}"#,
        )
        .unwrap();

        let pad = "z".repeat(INLINE_BLOB_THRESHOLD + 256);
        let mut store = CheckpointStore::default();
        let mut oldest_hash = [0u8; 32];
        for i in 0..=(MAX_CHECKPOINTS_PER_PROJECT + 2) {
            let body = format!("<div>rev-{i}-{pad}</div>");
            if i == 0 {
                oldest_hash = sha256_bytes(body.as_bytes());
            }
            fs::write(dir.join("pages/f1.html"), &body).unwrap();
            let snap = ProjectSnapshot::capture_with_blob_dir(dir, Some(blob_dir)).unwrap();
            store.record(dir, snap, Some(format!("turn-{i}")));
        }

        assert!(
            !blob_path_for(blob_dir, &oldest_hash).exists(),
            "oldest evicted blob should be deleted once no checkpoint references it"
        );
        let remaining: usize = fs::read_dir(blob_dir).unwrap().flatten().count();
        assert!(
            remaining <= MAX_CHECKPOINTS_PER_PROJECT,
            "expected <= {MAX_CHECKPOINTS_PER_PROJECT} disk blobs, found {remaining}"
        );
    }

    #[test]
    fn turn_state_tracks_top_undo_redo_and_reverted_turns() {
        let project = tempfile::tempdir().unwrap();
        let dir = project.path();
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::write(dir.join("manifest.json"), r#"{"name":"Before"}"#).unwrap();
        fs::write(dir.join("pages/a.html"), "<h1>v1</h1>").unwrap();

        let before = ProjectSnapshot::capture(dir).unwrap();
        let mut store = CheckpointStore::default();
        store.record(dir, before, Some("turn-1".into()));
        fs::write(dir.join("manifest.json"), r#"{"name":"After Turn"}"#).unwrap();

        let state = store.turn_state(dir);
        assert_eq!(state.top_undo_turn_id.as_deref(), Some("turn-1"));
        assert_eq!(state.top_redo_turn_id, None);
        assert!(state.reverted_turn_ids.is_empty());

        let mut manual = FileChanges::new();
        text_change(&mut manual, "manifest.json", r#"{"name":"Manual Edit"}"#.into());
        assert!(store.apply_promotion(dir, manual).unwrap());

        let blocked = store.turn_state(dir);
        assert_eq!(blocked.top_undo_turn_id, None);
        assert!(store.restore(dir, false, Some("turn-1")).is_err());

        // Undo manual edit -> turn-1 is back on top.
        store.restore(dir, false, None).unwrap().unwrap();
        assert_eq!(store.turn_state(dir).top_undo_turn_id.as_deref(), Some("turn-1"));

        // Undo turn-1 via Cmd+Z (turn_id = None) -> turn-1 moves to redo/reverted list.
        store.restore(dir, false, None).unwrap().unwrap();
        let undone = store.turn_state(dir);
        assert_eq!(undone.top_undo_turn_id, None);
        assert_eq!(undone.top_redo_turn_id.as_deref(), Some("turn-1"));
        assert_eq!(undone.reverted_turn_ids, vec!["turn-1".to_string()]);

        // Redo turn-1 -> back on undo stack, reverted list cleared.
        store.restore(dir, true, Some("turn-1")).unwrap().unwrap();
        let redone = store.turn_state(dir);
        assert_eq!(redone.top_undo_turn_id.as_deref(), Some("turn-1"));
        assert_eq!(redone.top_redo_turn_id, None);
        assert!(redone.reverted_turn_ids.is_empty());
    }
}
