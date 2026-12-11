use crate::{checkpoints::safe_path, frame_server, schema::DesignFrame};
use base64::{engine::general_purpose::STANDARD, Engine};
use event_listener::{Event, Listener};
use image::codecs::jpeg::JpegEncoder;
use image::{ImageReader, RgbImage};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Cursor, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const QUOTA_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const EVICT_TARGET_NUM: u64 = 80;
const EVICT_TARGET_DEN: u64 = 100;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const JPEG_SIGNATURE: &[u8] = b"\xFF\xD8\xFF";
const TEMP_FILE: &str = ".snapshot.tmp";
pub const TILE_HEIGHT: i32 = 720;
const TILE_MIN_FRAME_HEIGHT: i32 = 0;
const TILE_SUFFIX: &str = "-r";
const MIP_SUFFIXES: [&str; 4] = ["-m1", "-m2", "-m4", "-m8"];
const MAX_MIP1_WIDTH: u32 = 1440;
const MAX_MIP1_HEIGHT: u32 = 16384;
const MIN_MIP_SOURCE_DIM: u32 = 16;
const MTIME_TOUCH_INTERVAL_SECS: u64 = 3600;
#[cfg(target_os = "macos")]
const CAPTURE_WORKERS: usize = 8;
#[cfg(not(target_os = "macos"))]
const CAPTURE_WORKERS: usize = 1;
const CACHE_BYTES_UNINIT: u64 = u64::MAX;
const MAX_CACHED_MANIFESTS: usize = 64;
const MAX_CACHED_SLUG_INDICES: usize = 128;
const MAX_WAIT_READY_MS: u32 = 10_000;

static CACHE_BYTES: AtomicU64 = AtomicU64::new(CACHE_BYTES_UNINIT);
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
static CAPTURE_PAUSED: AtomicBool = AtomicBool::new(false);

struct SnapshotWaitSlot {
    event: Event,
    generation: AtomicU64,
    waiters: AtomicU64,
}

static SNAPSHOT_WAITERS: LazyLock<Mutex<HashMap<String, Arc<SnapshotWaitSlot>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn snapshot_wait_key(slug: &str, key: &str) -> String {
    format!("{slug}/{key}")
}

fn notify_wait_slot(slot: &SnapshotWaitSlot) {
    slot.generation.fetch_add(1, Ordering::Release);
    slot.event.notify(usize::MAX);
}

fn notify_snapshot_key_ready(slug: &str, key: &str) {
    let wait_key = snapshot_wait_key(slug, key);
    let slot = SNAPSHOT_WAITERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&wait_key)
        .cloned();
    if let Some(slot) = slot {
        notify_wait_slot(&slot);
    }
}

fn notify_snapshot_keys_ready(slug: &str, keys: &[&str]) {
    let slots: Vec<Arc<SnapshotWaitSlot>> = {
        let guard = SNAPSHOT_WAITERS.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_empty() {
            return;
        }
        keys.iter()
            .filter_map(|key| guard.get(&snapshot_wait_key(slug, key)).cloned())
            .collect()
    };
    for slot in slots {
        notify_wait_slot(&slot);
    }
}

fn notify_capture_dedup_done(dedup_key: &str) {
    let tile_prefix = format!("{dedup_key}{TILE_SUFFIX}");
    let slots: Vec<Arc<SnapshotWaitSlot>> = {
        let guard = SNAPSHOT_WAITERS.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_empty() {
            return;
        }
        guard
            .iter()
            .filter(|(k, _)| k.as_str() == dedup_key || k.starts_with(&tile_prefix))
            .map(|(_, v)| Arc::clone(v))
            .collect()
    };
    for slot in slots {
        notify_wait_slot(&slot);
    }
}

struct SnapshotWaitGuard {
    wait_key: String,
    slot: Arc<SnapshotWaitSlot>,
}

impl SnapshotWaitGuard {
    fn register(slug: &str, key: &str) -> Self {
        let wait_key = snapshot_wait_key(slug, key);
        let slot = {
            let mut guard = SNAPSHOT_WAITERS.lock().unwrap_or_else(|e| e.into_inner());
            let entry = guard.entry(wait_key.clone()).or_insert_with(|| {
                Arc::new(SnapshotWaitSlot {
                    event: Event::new(),
                    generation: AtomicU64::new(0),
                    waiters: AtomicU64::new(0),
                })
            });
            entry.waiters.fetch_add(1, Ordering::Relaxed);
            Arc::clone(entry)
        };
        Self { wait_key, slot }
    }
}

impl Drop for SnapshotWaitGuard {
    fn drop(&mut self) {
        let mut guard = SNAPSHOT_WAITERS.lock().unwrap_or_else(|e| e.into_inner());
        if self.slot.waiters.fetch_sub(1, Ordering::AcqRel) == 1 {
            if let Some(current) = guard.get(&self.wait_key) {
                if Arc::ptr_eq(current, &self.slot) {
                    guard.remove(&self.wait_key);
                }
            }
        }
    }
}

/// Blocks the calling worker thread until `key` exists in `thumbs/<slug>/` or `timeout_ms`
/// (capped at 10s) elapses, waking only waiters registered for this exact `(slug, key)`.
pub fn wait_for_snapshot_ready(
    cache_root: &Path,
    slug: &str,
    key: &str,
    timeout_ms: u32,
) -> Result<bool, String> {
    validate_key(key)?;
    let _ = snapshot_dir(slug)?;
    if resolve_snapshot_path_existing(cache_root, slug, key)?.is_some() {
        return Ok(true);
    }
    let clamped_ms = timeout_ms.min(MAX_WAIT_READY_MS);
    if clamped_ms == 0 {
        return Ok(false);
    }
    let deadline = Instant::now() + Duration::from_millis(u64::from(clamped_ms));
    let registration = SnapshotWaitGuard::register(slug, key);
    loop {
        let gen_before = registration.slot.generation.load(Ordering::Acquire);
        let listener = registration.slot.event.listen();
        if resolve_snapshot_path_existing(cache_root, slug, key)?.is_some() {
            return Ok(true);
        }
        if registration.slot.generation.load(Ordering::Acquire) != gen_before {
            continue;
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        if listener.wait_deadline(deadline).is_none() {
            return Ok(resolve_snapshot_path_existing(cache_root, slug, key)?.is_some());
        }
    }
}

/// Power-of-two snapshot pyramid level from native 2x Retina strips down to 1/8x overview.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum TileLodLevel {
    L2x = 0,
    L1x = 1,
    LHalf = 2,
    LQuarter = 3,
    LEighth = 4,
}

#[allow(dead_code)]
impl TileLodLevel {
    pub const fn as_u8(self) -> u8 {
        self as u8
    }

    pub const fn from_u8(raw: u8) -> Option<Self> {
        match raw {
            0 => Some(Self::L2x),
            1 => Some(Self::L1x),
            2 => Some(Self::LHalf),
            3 => Some(Self::LQuarter),
            4 => Some(Self::LEighth),
            _ => None,
        }
    }

    pub const fn density_scale(self) -> f64 {
        match self {
            Self::L2x => 2.0,
            Self::L1x => 1.0,
            Self::LHalf => 0.5,
            Self::LQuarter => 0.25,
            Self::LEighth => 0.125,
        }
    }

    pub const fn mip_suffix(self) -> Option<&'static str> {
        match self {
            Self::L2x => None,
            Self::L1x => Some("-m1"),
            Self::LHalf => Some("-m2"),
            Self::LQuarter => Some("-m4"),
            Self::LEighth => Some("-m8"),
        }
    }
}

/// Combined single-scan snapshot index for a project slug.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotIndex {
    pub keys: Vec<String>,
    pub tiled_keys: Vec<String>,
}

fn detect_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(PNG_SIGNATURE) {
        Some("png")
    } else if bytes.starts_with(JPEG_SIGNATURE) {
        Some("jpg")
    } else {
        None
    }
}

fn is_key_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-')
}

fn sanitize_key_part(raw: &str) -> String {
    raw.chars()
        .map(|ch| if is_key_char(ch) { ch } else { '_' })
        .collect()
}

fn validate_key(key: &str) -> Result<(), String> {
    if key.is_empty() || key.len() > 251 || key.starts_with('.') || !key.chars().all(is_key_char) {
        return Err("Invalid thumbnail key".into());
    }
    Ok(())
}

fn validate_theme_and_viewport(theme: &str, width: i32, height: i32) -> Result<(), String> {
    if !matches!(theme, "light" | "dark") {
        return Err("Invalid thumbnail theme".into());
    }
    if width <= 0 || height <= 0 {
        return Err("Invalid thumbnail viewport".into());
    }
    Ok(())
}

fn snapshot_dir(slug: &str) -> Result<PathBuf, String> {
    if slug.len() > 255 || slug.contains([':', '%']) || slug.chars().any(char::is_control) {
        return Err("Invalid thumbnail project slug".into());
    }
    crate::paths::project_dir_for_slug(Path::new("thumbs"), slug)
}

pub fn resolve_snapshot_path_with_ext(
    cache_root: &Path,
    slug: &str,
    key: &str,
    ext: &str,
) -> Result<PathBuf, String> {
    if !matches!(ext, "png" | "jpg") {
        return Err("Invalid thumbnail extension".into());
    }
    validate_key(key)?;
    safe_path(cache_root, &snapshot_dir(slug)?.join(format!("{key}.{ext}")))
}

pub fn resolve_snapshot_path(cache_root: &Path, slug: &str, key: &str) -> Result<PathBuf, String> {
    resolve_snapshot_path_with_ext(cache_root, slug, key, "png")
}

/// Checks `.jpg` first, then `.png`, rejecting unsafe path segments or symlinks.
pub fn resolve_snapshot_path_existing(
    cache_root: &Path,
    slug: &str,
    key: &str,
) -> Result<Option<PathBuf>, String> {
    validate_key(key)?;
    let dir = snapshot_dir(slug)?;
    for ext in ["jpg", "png"] {
        let candidate = safe_path(cache_root, &dir.join(format!("{key}.{ext}")))?;
        if fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.file_type().is_file()) {
            return Ok(Some(candidate));
        }
    }
    Ok(None)
}

/// Resolves the best available local disk file for a requested LOD level and tile row
/// so Metal can stream directly from disk without HTTP/1.1 overhead.
#[allow(dead_code)]
pub fn resolve_tile_path_for_lod(
    cache_root: &Path,
    slug: &str,
    key: &str,
    lod: TileLodLevel,
    tile_row: usize,
) -> Option<PathBuf> {
    if validate_key(key).is_err() {
        return None;
    }
    if lod == TileLodLevel::L2x {
        let tile_key = format!("{key}{TILE_SUFFIX}{tile_row}");
        return resolve_snapshot_path_existing(cache_root, slug, &tile_key)
            .ok()
            .flatten();
    }
    let candidates: &[&str] = match lod {
        TileLodLevel::L1x => &["-m1", "", "-m2", "-m4", "-m8"],
        TileLodLevel::LHalf => &["-m2", "-m1", "", "-m4", "-m8"],
        TileLodLevel::LQuarter => &["-m4", "-m2", "-m8", "-m1", ""],
        TileLodLevel::LEighth => &["-m8", "-m4", "-m2", "-m1", ""],
        TileLodLevel::L2x => &[],
    };
    for suffix in candidates {
        let probe = if suffix.is_empty() {
            key.to_owned()
        } else {
            format!("{key}{suffix}")
        };
        if let Ok(Some(path)) = resolve_snapshot_path_existing(cache_root, slug, &probe) {
            return Some(path);
        }
    }
    None
}

fn snapshot_key_any(name: &std::ffi::OsStr) -> Option<&str> {
    let s = name.to_str()?;
    let key = s.strip_suffix(".jpg").or_else(|| s.strip_suffix(".png"))?;
    validate_key(key).ok()?;
    Some(key)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DerivedKeyKind {
    Base,
    Tile(usize),
    Mip(TileLodLevel),
}

fn classify_snapshot_key(key: &str) -> (&str, DerivedKeyKind) {
    for (suffix, lod) in [
        ("-m1", TileLodLevel::L1x),
        ("-m2", TileLodLevel::LHalf),
        ("-m4", TileLodLevel::LQuarter),
        ("-m8", TileLodLevel::LEighth),
    ] {
        if let Some(base) = key.strip_suffix(suffix).filter(|b| !b.is_empty()) {
            return (base, DerivedKeyKind::Mip(lod));
        }
    }
    if let Some((base, suffix)) = key.rsplit_once(TILE_SUFFIX) {
        if !base.is_empty() && !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) {
            if let Ok(idx) = suffix.parse::<usize>() {
                return (base, DerivedKeyKind::Tile(idx));
            }
        }
    }
    (key, DerivedKeyKind::Base)
}

pub fn expected_tile_count(height: i32) -> usize {
    if height <= TILE_MIN_FRAME_HEIGHT {
        0
    } else {
        (height as usize).div_ceil(TILE_HEIGHT as usize)
    }
}

fn parse_snapshot_dimensions(key: &str) -> Option<(i32, i32)> {
    let dims = key.rsplit_once('-')?.1;
    let (w, h) = dims.split_once('x')?;
    let width = w.parse::<i32>().ok().filter(|&v| v > 0)?;
    let height = h.parse::<i32>().ok().filter(|&v| v > 0)?;
    Some((width, height))
}

fn parse_snapshot_height(key: &str) -> Option<i32> {
    parse_snapshot_dimensions(key).map(|(_, h)| h)
}

type TileSets = HashMap<String, HashSet<usize>>;

fn is_key_tiled(key: &str, tile_sets: &TileSets) -> bool {
    parse_snapshot_height(key)
        .map(expected_tile_count)
        .filter(|&n| n > 0)
        .is_some_and(|n| {
            tile_sets
                .get(key)
                .is_some_and(|s| s.len() >= n && (0..n).all(|i| s.contains(&i)))
        })
}

type SlotKey = (bool, String, String);

#[derive(Default)]
struct SlugIndexEntry {
    dir_mtime: Option<SystemTime>,
    base_keys: BTreeSet<String>,
    tile_sets: TileSets,
    tiled_keys: BTreeSet<String>,
    slot_bases: HashMap<SlotKey, BTreeSet<String>>,
}

impl SlugIndexEntry {
    fn to_snapshot_index(&self) -> SnapshotIndex {
        SnapshotIndex {
            keys: self.base_keys.iter().cloned().collect(),
            tiled_keys: self.tiled_keys.iter().cloned().collect(),
        }
    }

    fn insert_key(&mut self, key: &str) {
        match classify_snapshot_key(key) {
            (base, DerivedKeyKind::Base) => {
                self.base_keys.insert(base.to_owned());
                if let Some((is_race, slot, theme)) = parse_wk_frame_theme(base) {
                    self.slot_bases
                        .entry((is_race, slot.to_owned(), theme.to_owned()))
                        .or_default()
                        .insert(base.to_owned());
                }
                if is_key_tiled(base, &self.tile_sets) {
                    self.tiled_keys.insert(base.to_owned());
                }
            }
            (base, DerivedKeyKind::Tile(idx)) => {
                self.tile_sets.entry(base.to_owned()).or_default().insert(idx);
                if self.base_keys.contains(base) && is_key_tiled(base, &self.tile_sets) {
                    self.tiled_keys.insert(base.to_owned());
                }
            }
            (_, DerivedKeyKind::Mip(_)) => {}
        }
    }

    fn remove_key(&mut self, key: &str) {
        match classify_snapshot_key(key) {
            (base, DerivedKeyKind::Base) => {
                self.base_keys.remove(base);
                self.tiled_keys.remove(base);
                if let Some((is_race, slot, theme)) = parse_wk_frame_theme(base) {
                    let slot_key = (is_race, slot.to_owned(), theme.to_owned());
                    if let Some(bases) = self.slot_bases.get_mut(&slot_key) {
                        bases.remove(base);
                        if bases.is_empty() {
                            self.slot_bases.remove(&slot_key);
                        }
                    }
                }
            }
            (base, DerivedKeyKind::Tile(idx)) => {
                if let Some(set) = self.tile_sets.get_mut(base) {
                    set.remove(&idx);
                    if set.is_empty() {
                        self.tile_sets.remove(base);
                    }
                }
                if !is_key_tiled(base, &self.tile_sets) {
                    self.tiled_keys.remove(base);
                }
            }
            (_, DerivedKeyKind::Mip(_)) => {}
        }
    }
}

static SLUG_INDEX_CACHE: LazyLock<RwLock<HashMap<PathBuf, SlugIndexEntry>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

fn dir_modified_time(dir: &Path) -> Option<SystemTime> {
    fs::metadata(dir).ok().and_then(|m| m.modified().ok())
}

fn index_record_insert(dir: &Path, key: &str) {
    let mtime = dir_modified_time(dir);
    if let Ok(mut guard) = SLUG_INDEX_CACHE.write() {
        if let Some(entry) = guard.get_mut(dir) {
            entry.insert_key(key);
            entry.dir_mtime = mtime;
        }
    }
}

fn index_record_remove(dir: &Path, key: &str) {
    let mtime = dir_modified_time(dir);
    if let Ok(mut guard) = SLUG_INDEX_CACHE.write() {
        if let Some(entry) = guard.get_mut(dir) {
            entry.remove_key(key);
            entry.dir_mtime = mtime;
        }
    }
}

fn scan_slug_index_entry(dir: &Path, dir_mtime: Option<SystemTime>) -> Result<SlugIndexEntry, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(SlugIndexEntry::default()),
        Err(err) => return Err(err.to_string()),
    };
    let mut base_keys = BTreeSet::new();
    let mut tile_sets: TileSets = HashMap::new();
    for entry in entries {
        let entry = entry.map_err(|err| err.to_string())?;
        if !entry.file_type().map_err(|err| err.to_string())?.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(key) = snapshot_key_any(&name) else {
            continue;
        };
        match classify_snapshot_key(key) {
            (base, DerivedKeyKind::Base) => {
                base_keys.insert(base.to_owned());
            }
            (base, DerivedKeyKind::Tile(idx)) => {
                tile_sets.entry(base.to_owned()).or_default().insert(idx);
            }
            (_, DerivedKeyKind::Mip(_)) => {}
        }
    }
    let mut slot_bases: HashMap<SlotKey, BTreeSet<String>> = HashMap::new();
    for base in &base_keys {
        if let Some((is_race, slot, theme)) = parse_wk_frame_theme(base) {
            slot_bases
                .entry((is_race, slot.to_owned(), theme.to_owned()))
                .or_default()
                .insert(base.clone());
        }
    }
    let tiled_keys: BTreeSet<String> = base_keys
        .iter()
        .filter(|key| is_key_tiled(key, &tile_sets))
        .cloned()
        .collect();
    Ok(SlugIndexEntry {
        dir_mtime,
        base_keys,
        tile_sets,
        tiled_keys,
        slot_bases,
    })
}

/// Scans `thumbs/<slug>/` once and caches the incremental per-slug index in memory,
/// avoiding redundant directory walks on frequent polling ticks.
pub fn list_snapshot_index(cache_root: &Path, slug: &str) -> Result<SnapshotIndex, String> {
    let dir = safe_path(cache_root, &snapshot_dir(slug)?)?;
    let meta = match fs::metadata(&dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            if let Ok(mut guard) = SLUG_INDEX_CACHE.write() {
                guard.remove(&dir);
            }
            return Ok(SnapshotIndex::default());
        }
        Err(err) => return Err(err.to_string()),
    };
    let mtime = meta.modified().ok();
    if mtime.is_some() {
        if let Ok(guard) = SLUG_INDEX_CACHE.read() {
            if let Some(cached) = guard.get(&dir) {
                if cached.dir_mtime == mtime {
                    return Ok(cached.to_snapshot_index());
                }
            }
        }
    }
    let entry = scan_slug_index_entry(&dir, mtime)?;
    let snapshot = entry.to_snapshot_index();
    if let Ok(mut guard) = SLUG_INDEX_CACHE.write() {
        if guard.len() >= MAX_CACHED_SLUG_INDICES && !guard.contains_key(&dir) {
            guard.clear();
        }
        guard.insert(dir, entry);
    }
    Ok(snapshot)
}

pub fn list_snapshots(cache_root: &Path, slug: &str) -> Result<Vec<String>, String> {
    Ok(list_snapshot_index(cache_root, slug)?.keys)
}

/// Returns base snapshot keys that already have their complete set of native 2x Retina vertical `-r0..r{N-1}` tiles on disk.
pub fn list_tiled_snapshots(cache_root: &Path, slug: &str) -> Result<Vec<String>, String> {
    Ok(list_snapshot_index(cache_root, slug)?.tiled_keys)
}

#[cfg(any(target_os = "macos", test))]
fn has_complete_snapshot_set(cache_root: &Path, slug: &str, key: &str, height: i32) -> Result<bool, String> {
    if resolve_snapshot_path_existing(cache_root, slug, key)?.is_none() {
        return Ok(false);
    }
    for tile_idx in 0..expected_tile_count(height) {
        if resolve_snapshot_path_existing(cache_root, slug, &format!("{key}{TILE_SUFFIX}{tile_idx}"))?.is_none() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Checks whether the platform's expected snapshot artifacts already exist on disk.
/// macOS captures overview + vertical `-rN` tile strips; Linux and Windows capture a single overview PNG.
fn has_complete_platform_snapshot_set(cache_root: &Path, slug: &str, key: &str, height: i32) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        has_complete_snapshot_set(cache_root, slug, key, height)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = height;
        Ok(resolve_snapshot_path_existing(cache_root, slug, key)?.is_some())
    }
}

pub fn save_snapshot(cache_root: &Path, slug: &str, key: &str, image_bytes: &[u8]) -> Result<String, String> {
    save_with_quota(cache_root, slug, key, image_bytes, QUOTA_BYTES)
}

/// Caches a real MCP reference image under `thumbs/_mcp/mcp-<hash>.<ext>` and returns `/design-thumbs/_mcp/mcp-<hash>.<ext>`.
pub fn cache_mcp_thumbnail(cache_root: &Path, raw_bytes: &[u8]) -> Option<String> {
    if raw_bytes.len() < 32 {
        return None;
    }
    let decoded = image::load_from_memory(raw_bytes).ok()?;
    let (w, h) = (decoded.width(), decoded.height());
    if w == 0 || h == 0 {
        return None;
    }
    let digest = Sha256::digest(raw_bytes);
    let hex: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    let key = format!("mcp-{hex}");
    if let Ok(Some(existing)) = resolve_snapshot_path_existing(cache_root, "_mcp", &key) {
        let ext = existing.extension().and_then(|e| e.to_str()).unwrap_or("jpg");
        return Some(format!("/design-thumbs/_mcp/{key}.{ext}"));
    }
    let jpeg_bytes =
        if detect_image_ext(raw_bytes) == Some("jpg") && w <= 960 && h <= 960 && raw_bytes.len() <= 250_000 {
            raw_bytes.to_vec()
        } else {
            let resized = if w > 960 || h > 960 {
                decoded.thumbnail(960, 960)
            } else {
                decoded
            };
            let rgb = resized.to_rgb8();
            encode_rgb_jpeg(&rgb, 82)?
        };
    save_snapshot(cache_root, "_mcp", &key, &jpeg_bytes).ok()?;
    Some(format!("/design-thumbs/_mcp/{key}.jpg"))
}

pub fn save_base64_snapshot(
    cache_root: &Path,
    slug: &str,
    key: &str,
    image_base64: &str,
) -> Result<String, String> {
    let encoded = image_base64
        .strip_prefix("data:image/png;base64,")
        .or_else(|| image_base64.strip_prefix("data:image/jpeg;base64,"))
        .or_else(|| image_base64.strip_prefix("data:image/jpg;base64,"))
        .unwrap_or(image_base64);
    if encoded.len() as u64 > QUOTA_BYTES.div_ceil(3) * 4 {
        return Err("Thumbnail exceeds the cache quota".into());
    }
    let bytes = STANDARD.decode(encoded).map_err(|err| err.to_string())?;
    save_snapshot(cache_root, slug, key, &bytes)
}

fn srgb_to_linear_lut() -> &'static [f32; 256] {
    static LUT: OnceLock<[f32; 256]> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut lut = [0.0f32; 256];
        for (i, slot) in lut.iter_mut().enumerate() {
            let c = i as f32 / 255.0;
            *slot = if c <= 0.04045 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            };
        }
        lut
    })
}

fn linear_to_srgb_lut() -> &'static [u8; 4096] {
    static LUT: OnceLock<[u8; 4096]> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut lut = [0u8; 4096];
        for (i, slot) in lut.iter_mut().enumerate() {
            let l = i as f32 / 4095.0;
            let s = if l <= 0.003_130_8 {
                l * 12.92
            } else {
                1.055 * l.powf(1.0 / 2.4) - 0.055
            };
            *slot = (s.clamp(0.0, 1.0) * 255.0).round() as u8;
        }
        lut
    })
}

#[inline]
fn encode_linear_channel(value: f32, lut: &[u8; 4096]) -> u8 {
    let idx = (value.clamp(0.0, 1.0) * 4095.0).round() as usize;
    lut[idx.min(4095)]
}

fn downsample_linear_srgb_half_exact(src: &RgbImage, dst_w: u32, dst_h: u32) -> RgbImage {
    let to_lin = srgb_to_linear_lut();
    let to_srgb = linear_to_srgb_lut();
    let src_raw = src.as_raw();
    let src_stride = (src.width() as usize) * 3;
    let mut dst_raw = vec![0u8; (dst_w as usize) * (dst_h as usize) * 3];

    for dy in 0..dst_h as usize {
        let row0 = (dy * 2) * src_stride;
        let row1 = row0 + src_stride;
        let dst_row = dy * (dst_w as usize) * 3;
        for dx in 0..dst_w as usize {
            let x0 = dx * 6;
            let x1 = x0 + 3;
            let out_i = dst_row + dx * 3;
            for c in 0..3 {
                let avg = 0.25
                    * (to_lin[src_raw[row0 + x0 + c] as usize]
                        + to_lin[src_raw[row0 + x1 + c] as usize]
                        + to_lin[src_raw[row1 + x0 + c] as usize]
                        + to_lin[src_raw[row1 + x1 + c] as usize]);
                dst_raw[out_i + c] = encode_linear_channel(avg, to_srgb);
            }
        }
    }
    RgbImage::from_raw(dst_w, dst_h, dst_raw).expect("exact 2x downsample dimensions")
}

fn downsample_linear_horizontal(src: &RgbImage, dst_w: u32) -> Vec<[f32; 3]> {
    let to_lin = srgb_to_linear_lut();
    let src_w = src.width() as usize;
    let src_h = src.height() as usize;
    let dst_w_u = dst_w as usize;
    let src_raw = src.as_raw();
    let scale_x = src_w as f32 / dst_w_u as f32;
    let mut horiz = vec![[0.0f32; 3]; src_h * dst_w_u];

    for y in 0..src_h {
        let src_row = y * src_w * 3;
        let dst_row = y * dst_w_u;
        for dx in 0..dst_w_u {
            let x0 = dx as f32 * scale_x;
            let x1 = ((dx + 1) as f32 * scale_x).min(src_w as f32);
            let i0 = (x0.floor() as usize).min(src_w - 1);
            let i1 = ((x1.ceil() as usize).max(i0 + 1)).min(src_w);
            let mut acc = [0.0f32; 3];
            let mut w_sum = 0.0f32;
            for sx in i0..i1 {
                let left = (sx as f32).max(x0);
                let right = ((sx + 1) as f32).min(x1);
                let w = (right - left).max(0.0);
                if w > 0.0 {
                    let p = src_row + sx * 3;
                    acc[0] += to_lin[src_raw[p] as usize] * w;
                    acc[1] += to_lin[src_raw[p + 1] as usize] * w;
                    acc[2] += to_lin[src_raw[p + 2] as usize] * w;
                    w_sum += w;
                }
            }
            if w_sum > 0.0 {
                let inv = 1.0 / w_sum;
                horiz[dst_row + dx] = [acc[0] * inv, acc[1] * inv, acc[2] * inv];
            } else {
                let p = src_row + i0 * 3;
                horiz[dst_row + dx] = [
                    to_lin[src_raw[p] as usize],
                    to_lin[src_raw[p + 1] as usize],
                    to_lin[src_raw[p + 2] as usize],
                ];
            }
        }
    }
    horiz
}

/// Downsamples an sRGB `RgbImage` to `(dst_w, dst_h)` in linear light using a separable
/// area-box filter so thin borders and UI typography never suffer gamma-darkening halos.
pub fn downsample_linear_srgb(src: &RgbImage, dst_w: u32, dst_h: u32) -> RgbImage {
    let dst_w = dst_w.max(1);
    let dst_h = dst_h.max(1);
    if src.width() == dst_w && src.height() == dst_h {
        return src.clone();
    }
    if src.width() == dst_w.saturating_mul(2) && src.height() == dst_h.saturating_mul(2) {
        return downsample_linear_srgb_half_exact(src, dst_w, dst_h);
    }

    let horiz = downsample_linear_horizontal(src, dst_w);
    let to_srgb = linear_to_srgb_lut();
    let src_h = src.height() as usize;
    let dst_w_u = dst_w as usize;
    let dst_h_u = dst_h as usize;
    let scale_y = src_h as f32 / dst_h_u as f32;
    let mut dst_raw = vec![0u8; dst_w_u * dst_h_u * 3];

    for dy in 0..dst_h_u {
        let y0 = dy as f32 * scale_y;
        let y1 = ((dy + 1) as f32 * scale_y).min(src_h as f32);
        let j0 = (y0.floor() as usize).min(src_h - 1);
        let j1 = ((y1.ceil() as usize).max(j0 + 1)).min(src_h);
        let dst_row = dy * dst_w_u * 3;
        for dx in 0..dst_w_u {
            let mut acc = [0.0f32; 3];
            let mut w_sum = 0.0f32;
            for sy in j0..j1 {
                let top = (sy as f32).max(y0);
                let bot = ((sy + 1) as f32).min(y1);
                let w = (bot - top).max(0.0);
                if w > 0.0 {
                    let px = horiz[sy * dst_w_u + dx];
                    acc[0] += px[0] * w;
                    acc[1] += px[1] * w;
                    acc[2] += px[2] * w;
                    w_sum += w;
                }
            }
            let lin = if w_sum > 0.0 {
                let inv = 1.0 / w_sum;
                [acc[0] * inv, acc[1] * inv, acc[2] * inv]
            } else {
                horiz[j0 * dst_w_u + dx]
            };
            let out_i = dst_row + dx * 3;
            dst_raw[out_i] = encode_linear_channel(lin[0], to_srgb);
            dst_raw[out_i + 1] = encode_linear_channel(lin[1], to_srgb);
            dst_raw[out_i + 2] = encode_linear_channel(lin[2], to_srgb);
        }
    }
    RgbImage::from_raw(dst_w, dst_h, dst_raw).expect("separable downsample dimensions")
}

fn encode_rgb_jpeg(img: &RgbImage, quality: u8) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality)
        .encode_image(img)
        .ok()?;
    Some(out)
}

fn target_m1_dimensions(frame_w: u32, frame_h: u32) -> (u32, u32) {
    let w = frame_w.clamp(1, MAX_MIP1_WIDTH);
    let scale = f64::from(w) / f64::from(frame_w.max(1));
    let mut h = (f64::from(frame_h.max(1)) * scale).round().max(1.0) as u32;
    if h > MAX_MIP1_HEIGHT {
        let h_scale = f64::from(MAX_MIP1_HEIGHT) / f64::from(h);
        let clamped_w = (f64::from(w) * h_scale).round().max(1.0) as u32;
        h = MAX_MIP1_HEIGHT;
        return (clamped_w, h);
    }
    (w, h)
}

fn peek_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()
}

fn build_m1_from_tiles(key: &str, tiles: &[(usize, Vec<u8>)]) -> Option<RgbImage> {
    let (frame_w, frame_h) = parse_snapshot_dimensions(key)?;
    let expected = expected_tile_count(frame_h);
    if expected == 0 || tiles.len() < expected {
        return None;
    }
    let mut by_row: Vec<Option<&[u8]>> = vec![None; expected];
    for (idx, bytes) in tiles {
        if *idx < expected {
            by_row[*idx] = Some(bytes.as_slice());
        }
    }
    if by_row.iter().any(Option::is_none) {
        return None;
    }

    let (m1_w, m1_h) = target_m1_dimensions(frame_w as u32, frame_h as u32);
    let mut canvas = RgbImage::new(m1_w, m1_h);
    let row_stride = (m1_w as usize) * 3;
    for (idx, tile_opt) in by_row.into_iter().enumerate() {
        let decoded = image::load_from_memory(tile_opt?).ok()?.to_rgb8();
        if idx == 0 && (decoded.width() < MIN_MIP_SOURCE_DIM || decoded.height() < MIN_MIP_SOURCE_DIM) {
            return None;
        }
        let css_y0 = (idx as i32) * TILE_HEIGHT;
        let css_y1 = ((idx as i32 + 1) * TILE_HEIGHT).min(frame_h);
        let dst_y0 = ((f64::from(css_y0) * f64::from(m1_h)) / f64::from(frame_h)).round() as u32;
        let dst_y1 = ((f64::from(css_y1) * f64::from(m1_h)) / f64::from(frame_h))
            .round()
            .min(f64::from(m1_h)) as u32;
        let strip_h = dst_y1.saturating_sub(dst_y0);
        if strip_h == 0 {
            continue;
        }
        let strip = downsample_linear_srgb(&decoded, m1_w, strip_h);
        let dst_offset = (dst_y0 as usize) * row_stride;
        let dst_slice = &mut canvas.as_mut()[dst_offset..dst_offset + strip.as_raw().len()];
        dst_slice.copy_from_slice(strip.as_raw());
    }
    Some(canvas)
}

fn save_mipmap_pyramid(cache_root: &Path, slug: &str, key: &str, m1: &RgbImage) -> Option<Vec<u8>> {
    let m1_jpeg = encode_rgb_jpeg(m1, 90)?;
    let _ = save_snapshot(cache_root, slug, &format!("{key}-m1"), &m1_jpeg);

    let m2 = downsample_linear_srgb(m1, (m1.width() / 2).max(1), (m1.height() / 2).max(1));
    if let Some(bytes) = encode_rgb_jpeg(&m2, 88) {
        let _ = save_snapshot(cache_root, slug, &format!("{key}-m2"), &bytes);
    }

    let m4 = downsample_linear_srgb(&m2, (m2.width() / 2).max(1), (m2.height() / 2).max(1));
    if let Some(bytes) = encode_rgb_jpeg(&m4, 86) {
        let _ = save_snapshot(cache_root, slug, &format!("{key}-m4"), &bytes);
    }

    let m8 = downsample_linear_srgb(&m4, (m4.width() / 2).max(1), (m4.height() / 2).max(1));
    if let Some(bytes) = encode_rgb_jpeg(&m8, 84) {
        let _ = save_snapshot(cache_root, slug, &format!("{key}-m8"), &bytes);
    }
    Some(m1_jpeg)
}

fn save_mips_from_overview(cache_root: &Path, slug: &str, key: &str, overview_bytes: &[u8]) {
    let Some((w, h)) = peek_image_dimensions(overview_bytes) else {
        return;
    };
    if w < MIN_MIP_SOURCE_DIM || h < MIN_MIP_SOURCE_DIM {
        return;
    }
    let Ok(decoded) = image::load_from_memory(overview_bytes) else {
        return;
    };
    let rgb = decoded.to_rgb8();
    let (m1_w, m1_h) = target_m1_dimensions(rgb.width(), rgb.height());
    let m1 = if rgb.width() == m1_w && rgb.height() == m1_h {
        rgb
    } else {
        downsample_linear_srgb(&rgb, m1_w, m1_h)
    };
    let _ = save_mipmap_pyramid(cache_root, slug, key, &m1);
}

/// Saves the overview snapshot (`key`), vertical 2x Retina strips (`key-r0..N`),
/// and linear-sRGB power-of-two mipmap pyramid (`-m1`, `-m2`, `-m4`, `-m8`).
pub fn save_canvas_capture_tiled(
    cache_root: &Path,
    slug: &str,
    key: &str,
    overview_bytes: &[u8],
    tiles: &[(usize, Vec<u8>)],
) -> Result<String, String> {
    for (tile_idx, tile_bytes) in tiles {
        let tile_key = format!("{key}{TILE_SUFFIX}{tile_idx}");
        if validate_key(&tile_key).is_ok() {
            let _ = save_snapshot(cache_root, slug, &tile_key, tile_bytes);
        }
    }

    if let Some(m1_img) = build_m1_from_tiles(key, tiles) {
        let m1_jpeg = save_mipmap_pyramid(cache_root, slug, key, &m1_img);
        let overview_crushed = overview_bytes.is_empty()
            || peek_image_dimensions(overview_bytes)
                .is_some_and(|(ow, _)| ow < m1_img.width());
        let saved = if overview_crushed {
            if let Some(ref crisp_overview) = m1_jpeg {
                save_snapshot(cache_root, slug, key, crisp_overview)?
            } else {
                save_snapshot(cache_root, slug, key, overview_bytes)?
            }
        } else {
            save_snapshot(cache_root, slug, key, overview_bytes)?
        };
        native_ffi::invalidate_metal_key(key);
        return Ok(saved);
    }

    let saved = save_snapshot(cache_root, slug, key, overview_bytes)?;
    save_mips_from_overview(cache_root, slug, key, overview_bytes);
    native_ffi::invalidate_metal_key(key);
    Ok(saved)
}

fn is_stale_temp_snapshot_file(entry: &fs::DirEntry) -> bool {
    let name = entry.file_name();
    if name == TEMP_FILE {
        return true;
    }
    let is_seq_tmp = name
        .to_str()
        .is_some_and(|s| s.starts_with(".snapshot.") && s.ends_with(".tmp"));
    if !is_seq_tmp {
        return false;
    }
    // Only reap sequence temp files older than 60s so concurrent cross-slug writers' live temp files stay intact.
    entry
        .metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|mod_time| SystemTime::now().duration_since(mod_time).ok())
        .is_some_and(|age| age.as_secs() >= 60)
}

fn walk_cache_entries(thumbs: &Path, mut on_file: impl FnMut(PathBuf, &fs::Metadata)) -> io::Result<u64> {
    let mut total = 0u64;
    for project in fs::read_dir(thumbs)? {
        let project = project?;
        if !project.file_type()?.is_dir() {
            continue;
        }
        for entry in fs::read_dir(project.path())? {
            let entry = entry?;
            let ft = entry.file_type()?;
            if !ft.is_dir() && is_stale_temp_snapshot_file(&entry) {
                let _ = fs::remove_file(entry.path());
            } else if ft.is_file()
                && (snapshot_key_any(&entry.file_name()).is_some()
                    || entry.file_name() == "overview.latlas")
            {
                if let Ok(meta) = entry.metadata() {
                    total = total.saturating_add(meta.len());
                    on_file(entry.path(), &meta);
                }
            }
        }
    }
    Ok(total)
}

fn load_or_init_cache_bytes(thumbs: &Path) -> io::Result<u64> {
    let current = CACHE_BYTES.load(Ordering::Relaxed);
    if current != CACHE_BYTES_UNINIT {
        return Ok(current);
    }
    let scanned = walk_cache_entries(thumbs, |_, _| {})?;
    let _ = CACHE_BYTES.compare_exchange(CACHE_BYTES_UNINIT, scanned, Ordering::Relaxed, Ordering::Relaxed);
    Ok(CACHE_BYTES.load(Ordering::Relaxed))
}

fn adjust_cache_bytes(delta: u64, add: bool) {
    let _ = CACHE_BYTES.try_update(Ordering::Relaxed, Ordering::Relaxed, |cur| {
        (cur != CACHE_BYTES_UNINIT).then(|| {
            if add {
                cur.saturating_add(delta).min(CACHE_BYTES_UNINIT - 1)
            } else {
                cur.saturating_sub(delta)
            }
        })
    });
}

fn evict_to_fit(thumbs: &Path, remaining: u64) -> io::Result<u64> {
    let mut files = Vec::new();
    let mut total = walk_cache_entries(thumbs, |path, meta| {
        files.push((meta.modified().unwrap_or(UNIX_EPOCH), path, meta.len()));
    })?;
    files.sort_unstable();
    for (_, path, size) in files {
        if total <= remaining {
            break;
        }
        let parent = path.parent().map(Path::to_path_buf);
        let key_owned = path
            .file_name()
            .and_then(snapshot_key_any)
            .map(str::to_owned);
        match fs::remove_file(&path) {
            Ok(()) => {
                total = total.saturating_sub(size);
                if let (Some(dir), Some(key)) = (parent, key_owned) {
                    index_record_remove(&dir, &key);
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                total = total.saturating_sub(size);
            }
            Err(err) => return Err(err),
        }
    }
    Ok(total)
}

fn acquire_lock_file(dir: &Path) -> Result<File, String> {
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(safe_path(dir, Path::new(".lock"))?)
        .map_err(|err| err.to_string())?;
    lock.lock().map_err(|err| err.to_string())?;
    Ok(lock)
}

fn write_atomic_snapshot(dir: &Path, target: &Path, bytes: &[u8]) -> io::Result<()> {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = dir.join(format!(".snapshot.{seq}.tmp"));
    if fs::symlink_metadata(&temp).is_ok() {
        let _ = fs::remove_file(&temp);
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)?;
    let write_res = file.write_all(bytes);
    drop(file);
    let res = write_res.and_then(|()| fs::rename(&temp, target));
    if res.is_err() {
        let _ = fs::remove_file(&temp);
    }
    res
}

fn ensure_quota_headroom(thumbs: &Path, bytes_len: u64, quota: u64, use_fast: bool) -> Result<(), String> {
    let remaining = quota
        .checked_sub(bytes_len)
        .ok_or("Thumbnail exceeds the cache quota")?;
    if !use_fast {
        evict_to_fit(thumbs, remaining).map_err(|err| err.to_string())?;
        return Ok(());
    }
    let current = load_or_init_cache_bytes(thumbs).map_err(|err| err.to_string())?;
    if current.saturating_add(bytes_len) > quota {
        let _global_lock = acquire_lock_file(thumbs)?;
        let refreshed = load_or_init_cache_bytes(thumbs).map_err(|err| err.to_string())?;
        if refreshed.saturating_add(bytes_len) > quota {
            let target_bytes = (quota.saturating_mul(EVICT_TARGET_NUM) / EVICT_TARGET_DEN).min(remaining);
            CACHE_BYTES.store(
                evict_to_fit(thumbs, target_bytes).map_err(|err| err.to_string())?,
                Ordering::Relaxed,
            );
        }
    }
    Ok(())
}

fn save_with_quota(cache_root: &Path, slug: &str, key: &str, bytes: &[u8], quota: u64) -> Result<String, String> {
    let ext = detect_image_ext(bytes).ok_or("Thumbnail must be a PNG or JPEG")?;
    let bytes_len = bytes.len() as u64;
    if bytes_len > quota {
        return Err("Thumbnail exceeds the cache quota".into());
    }
    let target = resolve_snapshot_path_with_ext(cache_root, slug, key, ext)?;
    let dir = target.parent().unwrap();
    let thumbs = dir.parent().unwrap();
    fs::create_dir_all(dir).map_err(|err| err.to_string())?;

    let use_fast = quota >= QUOTA_BYTES;
    let _lock = if use_fast {
        acquire_lock_file(dir)?
    } else {
        acquire_lock_file(thumbs)?
    };

    // An immutable URL always serves the first image saved for its key.
    if resolve_snapshot_path_existing(cache_root, slug, key)
        .ok()
        .flatten()
        .is_some_and(|existing| open_snapshot(&existing).is_ok())
    {
        return Ok(key.to_owned());
    }

    ensure_quota_headroom(thumbs, bytes_len, quota, use_fast)?;
    write_atomic_snapshot(dir, &target, bytes).map_err(|err| err.to_string())?;

    if use_fast {
        adjust_cache_bytes(bytes_len, true);
    }
    index_record_insert(dir, key);
    if classify_snapshot_key(key).1 == DerivedKeyKind::Base {
        let pruned = prune_superseded_revisions(dir, key);
        if use_fast && pruned > 0 {
            adjust_cache_bytes(pruned, false);
        }
    }
    notify_snapshot_key_ready(slug, key);
    Ok(key.to_owned())
}

fn save_snapshots_batch(cache_root: &Path, slug: &str, items: &[(String, &[u8])]) -> Result<usize, String> {
    if items.is_empty() {
        return Ok(0);
    }
    let dir = safe_path(cache_root, &snapshot_dir(slug)?)?;
    let thumbs = dir.parent().ok_or("Invalid thumbnail path")?;
    fs::create_dir_all(&dir).map_err(|err| err.to_string())?;

    let total_bytes: u64 = items.iter().map(|(_, b)| b.len() as u64).sum();
    let _lock = acquire_lock_file(&dir)?;
    ensure_quota_headroom(thumbs, total_bytes, QUOTA_BYTES, true)?;

    let mut saved_keys = Vec::with_capacity(items.len());
    let mut added_bytes = 0u64;
    for (key, bytes) in items {
        let Some(ext) = detect_image_ext(bytes) else {
            continue;
        };
        let Ok(target) = resolve_snapshot_path_with_ext(cache_root, slug, key, ext) else {
            continue;
        };
        if resolve_snapshot_path_existing(cache_root, slug, key)
            .ok()
            .flatten()
            .is_some_and(|existing| open_snapshot(&existing).is_ok())
        {
            continue;
        }
        if write_atomic_snapshot(&dir, &target, bytes).is_ok() {
            added_bytes = added_bytes.saturating_add(bytes.len() as u64);
            saved_keys.push(key.as_str());
        }
    }

    if !saved_keys.is_empty() {
        adjust_cache_bytes(added_bytes, true);
        let mtime = dir_modified_time(&dir);
        if let Ok(mut guard) = SLUG_INDEX_CACHE.write() {
            if let Some(entry) = guard.get_mut(&dir) {
                for key in &saved_keys {
                    entry.insert_key(key);
                }
                entry.dir_mtime = mtime;
            }
        }
        notify_snapshot_keys_ready(slug, &saved_keys);
    }
    Ok(saved_keys.len())
}

/// Parses `wk-<frameId>-<rev>-<theme>-<w>x<h>` or `wk-race-<race>-<cand>[-vN]-<theme>-<w>x<h>`
/// into `(is_race, slot, theme)` so race and regular frame slots never collide during pruning.
fn parse_wk_frame_theme(key: &str) -> Option<(bool, &str, &str)> {
    let rest = key.strip_prefix("wk-")?;
    if let Some(race_rest) = rest.strip_prefix("race-") {
        let (before_theme, theme) = race_rest.rsplit_once('-')?.0.rsplit_once('-')?;
        if !matches!(theme, "light" | "dark") {
            return None;
        }
        let slot = match before_theme.rsplit_once("-v") {
            Some((prefix, digits))
                if !prefix.is_empty()
                    && !digits.is_empty()
                    && digits.bytes().all(|b| b.is_ascii_digit()) =>
            {
                prefix
            }
            _ => before_theme,
        };
        return (!slot.is_empty()).then_some((true, slot, theme));
    }
    let (before_theme, theme) = rest.rsplit_once('-')?.0.rsplit_once('-')?;
    if !matches!(theme, "light" | "dark") {
        return None;
    }
    let (frame_id, rev) = before_theme.rsplit_once('-')?;
    (!frame_id.is_empty() && !rev.is_empty()).then_some((false, frame_id, theme))
}

fn remove_snapshot_files_for_key(dir: &Path, key: &str) -> (u64, bool) {
    let mut removed = 0u64;
    let mut all_gone = true;
    for ext in ["jpg", "png"] {
        let path = dir.join(format!("{key}.{ext}"));
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.file_type().is_file() {
                if fs::remove_file(&path).is_ok() {
                    removed = removed.saturating_add(meta.len());
                } else {
                    all_gone = false;
                }
            }
        }
    }
    (removed, all_gone)
}

fn find_superseded_bases(dir: &Path, is_race: bool, slot: &str, theme: &str, kept_key: &str) -> Vec<(String, Vec<usize>)> {
    let mtime = dir_modified_time(dir);
    let slot_key: SlotKey = (is_race, slot.to_owned(), theme.to_owned());
    let collect = |entry: &SlugIndexEntry| -> Vec<(String, Vec<usize>)> {
        let Some(bases) = entry.slot_bases.get(&slot_key) else {
            return Vec::new();
        };
        bases
            .iter()
            .filter(|base| base.as_str() != kept_key)
            .map(|base| {
                let tiles = entry
                    .tile_sets
                    .get(base)
                    .map(|set| set.iter().copied().collect())
                    .unwrap_or_default();
                (base.clone(), tiles)
            })
            .collect()
    };

    if mtime.is_some() {
        if let Ok(guard) = SLUG_INDEX_CACHE.read() {
            if let Some(cached) = guard.get(dir) {
                if cached.dir_mtime == mtime {
                    return collect(cached);
                }
            }
        }
    }

    let Ok(entry) = scan_slug_index_entry(dir, mtime) else {
        return Vec::new();
    };
    let out = collect(&entry);
    if let Ok(mut guard) = SLUG_INDEX_CACHE.write() {
        if guard.len() >= MAX_CACHED_SLUG_INDICES && !guard.contains_key(dir) {
            guard.clear();
        }
        guard.insert(dir.to_path_buf(), entry);
    }
    out
}

fn prune_superseded_revisions(dir: &Path, kept_key: &str) -> u64 {
    let Some((is_race, slot, theme)) = parse_wk_frame_theme(kept_key) else {
        return 0;
    };
    let superseded = find_superseded_bases(dir, is_race, slot, theme, kept_key);
    if superseded.is_empty() {
        return 0;
    }

    let mut removed = 0u64;
    let mut removed_keys = Vec::new();
    for (old_base, tile_indices) in superseded {
        let (b_bytes, b_gone) = remove_snapshot_files_for_key(dir, &old_base);
        removed = removed.saturating_add(b_bytes);
        if b_gone {
            removed_keys.push(old_base.clone());
        }
        for idx in tile_indices {
            let tile_key = format!("{old_base}{TILE_SUFFIX}{idx}");
            let (t_bytes, t_gone) = remove_snapshot_files_for_key(dir, &tile_key);
            removed = removed.saturating_add(t_bytes);
            if t_gone {
                removed_keys.push(tile_key);
            }
        }
        for suffix in MIP_SUFFIXES {
            let mip_key = format!("{old_base}{suffix}");
            let (m_bytes, _) = remove_snapshot_files_for_key(dir, &mip_key);
            removed = removed.saturating_add(m_bytes);
        }
    }

    if !removed_keys.is_empty() {
        let mtime = dir_modified_time(dir);
        if let Ok(mut guard) = SLUG_INDEX_CACHE.write() {
            if let Some(entry) = guard.get_mut(dir) {
                for k in &removed_keys {
                    entry.remove_key(k);
                }
                entry.dir_mtime = mtime;
            }
        }
    }
    removed
}

pub fn open_snapshot(path: &Path) -> io::Result<File> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.file_type().is_file() {
        return Err(io::Error::from(ErrorKind::InvalidInput));
    }
    let file = File::open(path)?;
    let now = SystemTime::now();
    let stale = match meta.modified() {
        Ok(m) => now
            .duration_since(m)
            .is_ok_and(|a| a.as_secs() >= MTIME_TOUCH_INTERVAL_SECS),
        Err(_) => true,
    };
    if stale {
        #[cfg(windows)]
        {
            if let Ok(rw) = fs::OpenOptions::new().write(true).open(path) {
                let _ = rw.set_modified(now);
            }
        }
        #[cfg(not(windows))]
        {
            let _ = file.set_modified(now);
        }
    }
    Ok(file)
}

/// Pauses or resumes background snapshot captures so WebKit GPU readbacks never
/// steal frames while the user is actively panning or pinching the canvas.
#[allow(dead_code)]
pub fn set_capture_paused(paused: bool) {
    CAPTURE_PAUSED.store(paused, Ordering::Release);
    native_ffi::set_capture_paused(paused);
    if !paused {
        if let Some(pool) = CAPTURE_POOL.get() {
            pool.notify_resume();
        }
    }
}

/// Returns whether background snapshot capture is currently paused for an active gesture.
pub fn is_capture_paused() -> bool {
    CAPTURE_PAUSED.load(Ordering::Acquire)
}

type CaptureJob = Box<dyn FnOnce() + Send + 'static>;

#[derive(Default)]
struct CapturePoolState {
    queue: VecDeque<(String, CaptureJob)>,
    in_flight: HashSet<String>,
}

struct CapturePool {
    state: Mutex<CapturePoolState>,
    cv: Condvar,
    use_global_pause: bool,
    local_pause: Option<Arc<AtomicBool>>,
    max_queue: Option<usize>,
}

impl CapturePool {
    #[cfg(test)]
    fn new(workers: usize) -> Arc<Self> {
        Self::new_configured(workers, false, None, None)
    }

    fn new_configured(
        workers: usize,
        use_global_pause: bool,
        local_pause: Option<Arc<AtomicBool>>,
        max_queue: Option<usize>,
    ) -> Arc<Self> {
        let pool = Arc::new(Self {
            state: Mutex::new(CapturePoolState::default()),
            cv: Condvar::new(),
            use_global_pause,
            local_pause,
            max_queue,
        });
        for idx in 0..workers.max(1) {
            let p = Arc::clone(&pool);
            let _ = std::thread::Builder::new()
                .name(format!("lane-snapshot-{idx}"))
                .spawn(move || p.worker_loop());
        }
        pool
    }

    fn is_paused(&self) -> bool {
        (self.use_global_pause && is_capture_paused())
            || self
                .local_pause
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire))
    }

    #[allow(dead_code)]
    fn notify_resume(&self) {
        let _guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        self.cv.notify_all();
    }

    fn enqueue(&self, dedup_key: String, job: CaptureJob) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if self.max_queue.is_some_and(|cap| guard.queue.len() >= cap) {
            return false;
        }
        if !guard.in_flight.insert(dedup_key.clone()) {
            return false;
        }
        guard.queue.push_back((dedup_key, job));
        self.cv.notify_one();
        true
    }

    fn worker_loop(&self) {
        struct InFlightGuard<'a>(&'a CapturePool, String);
        impl Drop for InFlightGuard<'_> {
            fn drop(&mut self) {
                self.0
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .in_flight
                    .remove(&self.1);
                notify_capture_dedup_done(&self.1);
            }
        }
        loop {
            let (dedup_key, job) = {
                let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                while guard.queue.is_empty() || self.is_paused() {
                    guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
                guard.queue.pop_front().unwrap()
            };
            let _guard = InFlightGuard(self, dedup_key);
            job();
        }
    }
}

static CAPTURE_POOL: OnceLock<Arc<CapturePool>> = OnceLock::new();
static MIP_POOL: OnceLock<Arc<CapturePool>> = OnceLock::new();

const MIP_POOL_MAX_QUEUE: usize = 256;

fn capture_pool() -> &'static Arc<CapturePool> {
    CAPTURE_POOL.get_or_init(|| CapturePool::new_configured(CAPTURE_WORKERS, true, None, None))
}

fn mip_pool() -> &'static Arc<CapturePool> {
    MIP_POOL.get_or_init(|| CapturePool::new_configured(2, false, None, Some(MIP_POOL_MAX_QUEUE)))
}

fn frame_snapshot_key_parts(
    frame_id: &str,
    width: i32,
    height: i32,
    revision: &str,
    theme: &str,
) -> Result<String, String> {
    validate_theme_and_viewport(theme, width, height)?;
    validate_key(revision)?;
    Ok(sanitize_key_part(&format!(
        "{frame_id}-{revision}-{theme}-{width}x{height}"
    )))
}

pub fn frame_snapshot_key(frame: &DesignFrame, revision: &str, theme: &str) -> Result<String, String> {
    frame_snapshot_key_parts(&frame.id, frame.width, frame.height, revision, theme)
}

#[cfg(test)]
pub fn race_snapshot_key(
    race_id: &str,
    candidate_id: &str,
    theme: &str,
    width: i32,
    height: i32,
) -> Result<String, String> {
    race_snapshot_key_for_revision(race_id, candidate_id, 0, theme, width, height)
}

pub fn race_snapshot_key_for_revision(
    race_id: &str,
    candidate_id: &str,
    revision: u32,
    theme: &str,
    width: i32,
    height: i32,
) -> Result<String, String> {
    validate_theme_and_viewport(theme, width, height)?;
    let raw = if revision > 0 {
        format!("wk-race-{race_id}-{candidate_id}-v{revision}-{theme}-{width}x{height}")
    } else {
        format!("wk-race-{race_id}-{candidate_id}-{theme}-{width}x{height}")
    };
    let clean = sanitize_key_part(&raw);
    validate_key(&clean)?;
    Ok(clean)
}

type FrameGeoMap = HashMap<String, (String, i32, i32)>;

struct CachedManifestGeo {
    modified: Option<SystemTime>,
    len: u64,
    frames: Arc<FrameGeoMap>,
}

#[derive(Deserialize)]
struct ManifestGeoPayload {
    #[serde(default)]
    frames: Vec<ManifestFrameGeo>,
}

#[derive(Deserialize)]
struct ManifestFrameGeo {
    id: String,
    file: String,
    width: i32,
    height: i32,
}

static MANIFEST_GEO_CACHE: LazyLock<RwLock<HashMap<PathBuf, CachedManifestGeo>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

fn lookup_frame_geometry(dir: &Path, frame_id: &str) -> Result<(String, i32, i32), String> {
    let manifest_path = safe_path(dir, Path::new("manifest.json"))?;
    let meta = fs::metadata(&manifest_path).map_err(|e| e.to_string())?;
    let modified = meta.modified().ok();
    let len = meta.len();

    if modified.is_some() {
        if let Ok(guard) = MANIFEST_GEO_CACHE.read() {
            if let Some(cached) = guard.get(&manifest_path) {
                if cached.modified == modified && cached.len == len {
                    return cached
                        .frames
                        .get(frame_id)
                        .cloned()
                        .ok_or_else(|| "Unknown frame".to_string());
                }
            }
        }
    }

    let bytes = fs::read(&manifest_path).map_err(|e| e.to_string())?;
    let parsed: ManifestGeoPayload = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let mut map = HashMap::with_capacity(parsed.frames.len());
    for f in parsed.frames {
        map.entry(f.id).or_insert((f.file, f.width, f.height));
    }
    let frames = Arc::new(map);
    let found = frames
        .get(frame_id)
        .cloned()
        .ok_or_else(|| "Unknown frame".to_string());

    if modified.is_some() && bytes.len() as u64 == len {
        if let Ok(mut guard) = MANIFEST_GEO_CACHE.write() {
            if guard.len() >= MAX_CACHED_MANIFESTS && !guard.contains_key(&manifest_path) {
                guard.clear();
            }
            guard.insert(
                manifest_path,
                CachedManifestGeo {
                    modified,
                    len,
                    frames,
                },
            );
        }
    }
    found
}

struct TiledCaptureJob {
    slug: String,
    key: String,
    webview_id: String,
    url: String,
    revision: String,
    theme: String,
    width: i32,
    height: i32,
    verify_fresh: Option<(PathBuf, String)>,
}

fn enqueue_tiled_capture(job: TiledCaptureJob) -> Result<String, String> {
    let cache_root = crate::paths::resolve_cache_root();
    if has_complete_platform_snapshot_set(&cache_root, &job.slug, &job.key, job.height)? {
        return Ok(job.key);
    }
    let dedup_key = format!("{}/{}", job.slug, job.key);
    capture_pool().enqueue(
        dedup_key,
        Box::new(move || {
            let mut published_overview = false;
            let verify_fresh_for_ov = job.verify_fresh.clone();
            let cache_root_for_ov = cache_root.clone();
            let slug_for_ov = job.slug.clone();
            let key_for_ov = job.key.clone();
            let rev_for_ov = job.revision.clone();
            let mut on_overview = |ov_bytes: &[u8], atlas_packet: Option<&[u8]>| {
                if ov_bytes.is_empty() {
                    return;
                }
                let fresh = verify_fresh_for_ov.as_ref().is_none_or(|(dir, file)| {
                    frame_server::frame_revision_in_dir(dir, file).as_deref() == Ok(&rev_for_ov)
                });
                if fresh {
                    if let Some(packet) = atlas_packet {
                        native_ffi::append_overview_atlas_packet(
                            &cache_root_for_ov,
                            &slug_for_ov,
                            &key_for_ov,
                            packet,
                        );
                    }
                    if save_snapshot(&cache_root_for_ov, &slug_for_ov, &key_for_ov, ov_bytes).is_ok() {
                        published_overview = true;
                        native_ffi::notify_metal_key(&key_for_ov);
                    }
                }
            };
            if let Some((overview, tiles)) = native_ffi::capture_canvas_tiled_with_progress(
                &job.webview_id,
                &job.url,
                &job.revision,
                &job.theme,
                job.width,
                job.height,
                Some(&mut on_overview),
            ) {
                let fresh = job.verify_fresh.as_ref().is_none_or(|(dir, file)| {
                    frame_server::frame_revision_in_dir(dir, file).as_deref() == Ok(&job.revision)
                });
                if fresh {
                    if !overview.is_empty() {
                        let batch_items: Vec<(String, &[u8])> = tiles
                            .iter()
                            .filter_map(|(tile_idx, tile_bytes)| {
                                let tile_key = format!("{}{TILE_SUFFIX}{tile_idx}", job.key);
                                validate_key(&tile_key).ok().map(|()| (tile_key, tile_bytes.as_slice()))
                            })
                            .collect();
                        let saved_any_tile = save_snapshots_batch(&cache_root, &job.slug, &batch_items)
                            .is_ok_and(|n| n > 0);
                        if !published_overview {
                            if save_snapshot(&cache_root, &job.slug, &job.key, &overview).is_ok() {
                                native_ffi::notify_metal_key(&job.key);
                            }
                        } else if saved_any_tile {
                            // Non-evicting wakeup: lets Metal decode the newly landed 2x strips
                            // seamlessly over the already-painted overview with zero white flash.
                            native_ffi::notify_metal_key(&job.key);
                        }
                        let (target_m1_w, _) =
                            target_m1_dimensions(job.width.max(1) as u32, job.height.max(1) as u32);
                        let overview_crushed = peek_image_dimensions(&overview)
                            .is_some_and(|(ow, _)| ow < target_m1_w);
                        if overview_crushed {
                            let mip_root = cache_root.clone();
                            let mip_slug = job.slug.clone();
                            let mip_key = job.key.clone();
                            let mip_verify = job.verify_fresh.clone();
                            let mip_rev = job.revision.clone();
                            let tile_indices: Vec<usize> = tiles.iter().map(|(idx, _)| *idx).collect();
                            let mip_dedup = format!("mip:{}/{}", mip_slug, mip_key);
                            mip_pool().enqueue(
                                mip_dedup,
                                Box::new(move || {
                                    // Preserve FreshWhenStored: skip writing mips if revision moved on
                                    // or the base key was already pruned by a newer revision.
                                    let still_fresh = mip_verify.as_ref().is_none_or(|(dir, file)| {
                                        frame_server::frame_revision_in_dir(dir, file).as_deref() == Ok(&mip_rev)
                                    });
                                    let base_exists = resolve_snapshot_path_existing(&mip_root, &mip_slug, &mip_key)
                                        .ok()
                                        .flatten()
                                        .is_some();
                                    if !still_fresh || !base_exists {
                                        return;
                                    }
                                    // Read strips back on demand from disk so queued mip jobs retain
                                    // zero encoded image buffers in RAM.
                                    let disk_tiles: Vec<(usize, Vec<u8>)> = tile_indices
                                        .into_iter()
                                        .filter_map(|idx| {
                                            let tk = format!("{mip_key}{TILE_SUFFIX}{idx}");
                                            let p = resolve_snapshot_path_existing(&mip_root, &mip_slug, &tk)
                                                .ok()
                                                .flatten()?;
                                            let bytes = fs::read(&p).ok()?;
                                            Some((idx, bytes))
                                        })
                                        .collect();
                                    if let Some(m1_img) = build_m1_from_tiles(&mip_key, &disk_tiles) {
                                        let _ = save_mipmap_pyramid(&mip_root, &mip_slug, &mip_key, &m1_img);
                                        native_ffi::invalidate_metal_key(&mip_key);
                                    }
                                }),
                            );
                        }
                    } else {
                        let _ = save_canvas_capture_tiled(&cache_root, &job.slug, &job.key, &overview, &tiles);
                    }
                }
            }
        }),
    );
    Ok(String::new())
}

pub fn schedule_canvas_capture(
    origin: Option<String>,
    slug: String,
    frame_id: String,
    revision: String,
    theme: String,
) -> Result<String, String> {
    #[cfg(not(target_os = "macos"))]
    if frame_server::find_chromium_binary().is_none() {
        return Ok(String::new());
    }
    let origin = origin.ok_or("Frame server unavailable")?;
    let dir = crate::paths::project_dir_for_slug(&crate::paths::resolve_design_root(), &slug)?;
    let (file, width, height) = lookup_frame_geometry(&dir, &frame_id)?;
    let key = format!(
        "wk-{}",
        frame_snapshot_key_parts(&frame_id, width, height, &revision, &theme)?
    );
    let url = format!("{origin}/design-files/{slug}/{file}");
    enqueue_tiled_capture(TiledCaptureJob {
        slug,
        key,
        webview_id: frame_id,
        url,
        revision,
        theme,
        width,
        height,
        verify_fresh: Some((dir, file)),
    })
}

pub struct RaceCaptureRequest {
    pub slug: String,
    pub race_id: String,
    pub candidate_id: String,
    pub file: String,
    pub theme: String,
    pub width: i32,
    pub height: i32,
    pub revision: u32,
}

pub fn schedule_race_canvas_capture(
    origin: Option<String>,
    req: RaceCaptureRequest,
) -> Result<String, String> {
    #[cfg(not(target_os = "macos"))]
    if frame_server::find_chromium_binary().is_none() {
        return Ok(String::new());
    }
    let origin = origin.ok_or("Frame server unavailable")?;
    let key = race_snapshot_key_for_revision(
        &req.race_id,
        &req.candidate_id,
        req.revision,
        &req.theme,
        req.width,
        req.height,
    )?;
    let webview_id = format!("race-{}-{}", req.race_id, req.candidate_id);
    let url = format!(
        "{origin}/design-race/{}/{}/{}/{}",
        req.slug, req.race_id, req.candidate_id, req.file
    );
    let revision = if req.revision > 0 {
        format!("r{}", req.revision)
    } else {
        String::new()
    };
    enqueue_tiled_capture(TiledCaptureJob {
        slug: req.slug,
        key,
        webview_id,
        url,
        revision,
        theme: req.theme,
        width: req.width,
        height: req.height,
        verify_fresh: None,
    })
}

#[cfg(any(not(target_os = "macos"), test))]
fn url_with_theme(url: &str, theme: &str) -> String {
    let trimmed = theme.trim();
    if !matches!(trimmed, "light" | "dark") || url.contains("theme=") {
        return url.to_string();
    }
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{url}{sep}theme={trimmed}")
}

/// Captures a PNG for an arbitrary local loopback URL using WKWebView on macOS
/// or headless Chromium on Windows and Linux.
/// Returns `None` when capture is unavailable (e.g. headless unit tests without a browser).
pub fn capture_url_to_png_bytes(
    id: &str,
    url: &str,
    theme: &str,
    width: i32,
    height: i32,
) -> Option<Vec<u8>> {
    #[cfg(target_os = "macos")]
    {
        let (overview, mut tiles) = native_ffi::capture_canvas_tiled(id, url, "", theme, width, height)?;
        if !tiles.is_empty() {
            tiles.sort_by_key(|(idx, _)| *idx);
            let mut decoded = Vec::with_capacity(tiles.len());
            let mut max_w = 0u32;
            let mut total_h = 0u32;
            for (_, bytes) in &tiles {
                if let Ok(img) = image::load_from_memory(bytes) {
                    let rgba = img.into_rgba8();
                    max_w = max_w.max(rgba.width());
                    total_h = total_h.saturating_add(rgba.height());
                    decoded.push(rgba);
                }
            }
            if max_w > 0 && total_h > 0 && decoded.len() == tiles.len() {
                let mut stitched = image::RgbaImage::new(max_w, total_h);
                let mut y = 0u32;
                for tile in decoded {
                    image::imageops::overlay(&mut stitched, &tile, 0, i64::from(y));
                    y = y.saturating_add(tile.height());
                }
                let mut out = Vec::new();
                if image::DynamicImage::ImageRgba8(stitched)
                    .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                    .is_ok()
                {
                    return Some(out);
                }
            }
        }
        if !overview.is_empty() {
            if let Ok(img) = image::load_from_memory(&overview) {
                let mut out = Vec::new();
                if img
                    .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                    .is_ok()
                {
                    return Some(out);
                }
            }
        }
        None
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = id;
        let target_url = url_with_theme(url, theme);
        let w = u32::try_from(width.max(1)).unwrap_or(1280);
        let h = u32::try_from(height.max(1)).unwrap_or(800);
        frame_server::render_url_to_png_with_chromium(&target_url, w, h).ok()
    }
}

#[cfg(target_os = "macos")]
mod native_ffi {
    use std::ffi::{c_void, CString};

    pub(super) type TiledCapture = (Vec<u8>, Vec<(usize, Vec<u8>)>);
    pub(super) type OverviewCallback<'a> = &'a mut dyn FnMut(&[u8], Option<&[u8]>);

    mod c_ffi {
        use std::ffi::{c_char, c_void};

        extern "C" {
            pub(super) fn capture_canvas_tiled(
                id: *const c_char,
                url: *const c_char,
                revision: *const c_char,
                theme: *const c_char,
                width: i32,
                height: i32,
                receive: extern "C" fn(*mut c_void, i32, *const u8, usize),
                context: *mut c_void,
            );
            pub(super) fn overview_atlas_append_bgra(
                cache_root_utf8: *const c_char,
                slug_utf8: *const c_char,
                snapshot_key_utf8: *const c_char,
                bgra_bytes: *const u8,
                bgra_len: usize,
                uv_x: f32,
                uv_y: f32,
                uv_w: f32,
                uv_h: f32,
                src_w: i32,
                src_h: i32,
            );
            pub(super) fn extract_video_frame_jpeg(
                video_path: *const c_char,
                time_ms: f64,
                receive: extern "C" fn(*mut c_void, *const u8, usize),
                context: *mut c_void,
            );
            pub(super) fn cursor_in_view(test_id: *const c_char, out_x: *mut f64, out_y: *mut f64) -> bool;
            pub(super) fn vector_stage_sync(stage_id: *const c_char, origin: *const c_char, json: *const c_char);
            pub(super) fn vector_stage_set_camera(
                stage_id: *const c_char,
                pan_x: f64,
                pan_y: f64,
                zoom: f64,
                vp_w: f64,
                vp_h: f64,
                active: bool,
            );
            pub(super) fn vector_stage_eval(stage_id: *const c_char, frame_id: *const c_char, script: *const c_char);
            pub(super) fn vector_stage_destroy(stage_id: *const c_char);
            pub(super) fn set_capture_paused(paused: bool);
            pub(super) fn prewarm_capture_host();
            pub(super) fn metal_canvas_invalidate_active_key(snapshot_key_utf8: *const c_char);
            pub(super) fn metal_canvas_notify_active_key(snapshot_key_utf8: *const c_char);
            pub(super) fn metal_canvas_set_active_marquee(
                active: bool,
                x: f64,
                y: f64,
                w: f64,
                h: f64,
            );
        }
    }

    fn cstr(s: &str) -> Option<CString> {
        CString::new(s).ok()
    }

    pub(super) fn capture_canvas_tiled(
        id: &str,
        url: &str,
        rev: &str,
        theme: &str,
        w: i32,
        h: i32,
    ) -> Option<TiledCapture> {
        capture_canvas_tiled_with_progress(id, url, rev, theme, w, h, None)
    }

    pub(super) fn capture_canvas_tiled_with_progress(
        id: &str,
        url: &str,
        rev: &str,
        theme: &str,
        w: i32,
        h: i32,
        on_overview: Option<OverviewCallback<'_>>,
    ) -> Option<TiledCapture> {
        struct CaptureCtx<'a> {
            out: TiledCapture,
            atlas_packet: Option<Vec<u8>>,
            on_overview: Option<OverviewCallback<'a>>,
        }
        extern "C" fn rx(ctx: *mut c_void, idx: i32, ptr: *const u8, len: usize) {
            let state = unsafe { &mut *ctx.cast::<CaptureCtx<'_>>() };
            let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
            if idx == -2 {
                state.atlas_packet = Some(slice.to_vec());
            } else if idx == -1 {
                if let Some(cb) = state.on_overview.as_deref_mut() {
                    cb(slice, state.atlas_packet.as_deref());
                }
                state.out.0 = slice.to_vec();
            } else if idx >= 0 {
                state.out.1.push((idx as usize, slice.to_vec()));
            }
        }
        let (id, url, rev, theme) = (cstr(id)?, cstr(url)?, cstr(rev)?, cstr(theme)?);
        let mut state = CaptureCtx {
            out: (Vec::new(), Vec::new()),
            atlas_packet: None,
            on_overview,
        };
        unsafe {
            c_ffi::capture_canvas_tiled(
                id.as_ptr(),
                url.as_ptr(),
                rev.as_ptr(),
                theme.as_ptr(),
                w,
                h,
                rx,
                (&mut state as *mut CaptureCtx<'_>).cast(),
            );
        }
        (!state.out.0.is_empty() || !state.out.1.is_empty()).then_some(state.out)
    }

    pub(super) fn append_overview_atlas_packet(
        cache_root: &std::path::Path,
        slug: &str,
        key: &str,
        packet: &[u8],
    ) {
        const RAW_BYTES: usize = 128 * 128 * 4;
        if packet.len() != 24 + RAW_BYTES {
            return;
        }
        let Some(root_str) = cache_root.to_str() else {
            return;
        };
        let (Some(root_c), Some(slug_c), Some(key_c)) = (cstr(root_str), cstr(slug), cstr(key)) else {
            return;
        };
        let uv_x = f32::from_ne_bytes(packet[0..4].try_into().unwrap());
        let uv_y = f32::from_ne_bytes(packet[4..8].try_into().unwrap());
        let uv_w = f32::from_ne_bytes(packet[8..12].try_into().unwrap());
        let uv_h = f32::from_ne_bytes(packet[12..16].try_into().unwrap());
        let src_w = i32::from_ne_bytes(packet[16..20].try_into().unwrap());
        let src_h = i32::from_ne_bytes(packet[20..24].try_into().unwrap());
        unsafe {
            c_ffi::overview_atlas_append_bgra(
                root_c.as_ptr(),
                slug_c.as_ptr(),
                key_c.as_ptr(),
                packet[24..].as_ptr(),
                RAW_BYTES,
                uv_x,
                uv_y,
                uv_w,
                uv_h,
                src_w,
                src_h,
            );
        }
    }

    pub fn extract_video_frame_jpeg(video_path: &str, time_ms: f64) -> Option<Vec<u8>> {
        extern "C" fn rx(ctx: *mut c_void, ptr: *const u8, len: usize) {
            *unsafe { &mut *ctx.cast::<Vec<u8>>() } =
                unsafe { std::slice::from_raw_parts(ptr, len).to_vec() };
        }
        let path = cstr(video_path)?;
        let mut out = Vec::new();
        let t = if time_ms.is_finite() { time_ms } else { 500.0 };
        unsafe {
            c_ffi::extract_video_frame_jpeg(path.as_ptr(), t, rx, (&mut out as *mut Vec<u8>).cast());
        }
        (!out.is_empty()).then_some(out)
    }

    pub fn cursor_in_view(test_id: &str) -> Option<(f64, f64)> {
        let id = cstr(test_id)?;
        let (mut x, mut y) = (0.0_f64, 0.0_f64);
        let ok = unsafe { c_ffi::cursor_in_view(id.as_ptr(), &mut x, &mut y) };
        (ok && x.is_finite() && y.is_finite()).then_some((x, y))
    }

    pub fn vector_stage_sync(stage_host_test_id: &str, origin_url: &str, frames_json: &str) {
        if let (Some(id), Some(origin), Some(json)) = (
            cstr(stage_host_test_id),
            cstr(origin_url),
            cstr(frames_json),
        ) {
            unsafe {
                c_ffi::vector_stage_sync(id.as_ptr(), origin.as_ptr(), json.as_ptr());
            }
        }
    }

    pub fn vector_stage_set_camera(
        stage_host_test_id: &str,
        pan_x: f64,
        pan_y: f64,
        zoom: f64,
        vp_w: f64,
        vp_h: f64,
        active: bool,
    ) {
        if let Some(id) = cstr(stage_host_test_id) {
            unsafe {
                c_ffi::vector_stage_set_camera(id.as_ptr(), pan_x, pan_y, zoom, vp_w, vp_h, active);
            }
        }
    }

    pub fn vector_stage_eval(stage_host_test_id: &str, frame_id: &str, script: &str) {
        if let (Some(id), Some(fid), Some(script)) = (
            cstr(stage_host_test_id),
            cstr(frame_id),
            cstr(script),
        ) {
            unsafe {
                c_ffi::vector_stage_eval(id.as_ptr(), fid.as_ptr(), script.as_ptr());
            }
        }
    }

    pub fn vector_stage_destroy(stage_host_test_id: &str) {
        if let Some(id) = cstr(stage_host_test_id) {
            unsafe {
                c_ffi::vector_stage_destroy(id.as_ptr());
            }
        }
    }

    pub fn set_capture_paused(paused: bool) {
        unsafe {
            c_ffi::set_capture_paused(paused);
        }
    }

    pub fn prewarm_capture_host() {
        unsafe {
            c_ffi::prewarm_capture_host();
        }
    }

    pub fn invalidate_metal_key(key: &str) {
        if let Some(k) = cstr(key) {
            unsafe {
                c_ffi::metal_canvas_invalidate_active_key(k.as_ptr());
            }
        }
    }

    pub fn notify_metal_key(key: &str) {
        if let Some(k) = cstr(key) {
            unsafe {
                c_ffi::metal_canvas_notify_active_key(k.as_ptr());
            }
        }
    }

    pub fn set_metal_marquee(active: bool, x: f64, y: f64, w: f64, h: f64) {
        unsafe {
            c_ffi::metal_canvas_set_active_marquee(active, x, y, w, h);
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod native_ffi {
    pub(super) type TiledCapture = (Vec<u8>, Vec<(usize, Vec<u8>)>);
    pub(super) type OverviewCallback<'a> = &'a mut dyn FnMut(&[u8], Option<&[u8]>);
    pub(super) fn capture_canvas_tiled_with_progress(
        id: &str,
        url: &str,
        _rev: &str,
        theme: &str,
        w: i32,
        h: i32,
        on_overview: Option<OverviewCallback<'_>>,
    ) -> Option<TiledCapture> {
        let png = super::capture_url_to_png_bytes(id, url, theme, w, h)?;
        if let Some(cb) = on_overview {
            cb(&png, None);
        }
        Some((png, Vec::new()))
    }
    pub(super) fn append_overview_atlas_packet(
        _cache_root: &std::path::Path,
        _slug: &str,
        _key: &str,
        _packet: &[u8],
    ) {}
    pub fn extract_video_frame_jpeg(_: &str, _: f64) -> Option<Vec<u8>> {
        None
    }
    pub fn cursor_in_view(_: &str) -> Option<(f64, f64)> {
        None
    }
    pub fn vector_stage_sync(_: &str, _: &str, _: &str) {}
    pub fn vector_stage_set_camera(_: &str, _: f64, _: f64, _: f64, _: f64, _: f64, _: bool) {}
    pub fn vector_stage_eval(_: &str, _: &str, _: &str) {}
    pub fn vector_stage_destroy(_: &str) {}
    pub fn set_capture_paused(_: bool) {}
    pub fn prewarm_capture_host() {}
    pub fn invalidate_metal_key(_: &str) {}
    pub fn notify_metal_key(_: &str) {}
    pub fn set_metal_marquee(_: bool, _: f64, _: f64, _: f64, _: f64) {}
}

pub use native_ffi::{
    cursor_in_view, extract_video_frame_jpeg, invalidate_metal_key, prewarm_capture_host,
    set_metal_marquee, vector_stage_destroy, vector_stage_eval, vector_stage_set_camera,
    vector_stage_sync,
};

pub fn capture_frame_snapshot_png(
    cache_root: &Path,
    project_dir: &Path,
    slug: &str,
    frame: &DesignFrame,
    revision: &str,
    theme: &str,
) -> Result<String, String> {
    let key = frame_snapshot_key(frame, revision, theme)?;
    let canvas_key = format!("wk-{key}");
    if resolve_snapshot_path(cache_root, slug, &canvas_key).is_ok_and(|p| open_snapshot(&p).is_ok()) {
        return Ok(canvas_key);
    }
    if open_snapshot(&resolve_snapshot_path(cache_root, slug, &key)?).is_ok() {
        return Ok(key);
    }
    if let Ok(jpg_path) = resolve_snapshot_path_with_ext(cache_root, slug, &canvas_key, "jpg") {
        if open_snapshot(&jpg_path).is_ok() {
            if let Some(img) = fs::read(&jpg_path)
                .ok()
                .and_then(|b| image::load_from_memory(&b).ok())
            {
                let mut png = Vec::new();
                if img
                    .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
                    .is_ok()
                {
                    return save_snapshot(cache_root, slug, &key, &png);
                }
            }
        }
    }
    if frame_server::frame_revision_in_dir(project_dir, &frame.file)? != revision {
        return Ok(String::new());
    }
    let Ok(png) = frame_server::render_frame_png(
        project_dir,
        &frame.file,
        Some(theme),
        frame.width as u32,
        frame.height as u32,
    ) else {
        return Ok(String::new());
    };
    if frame_server::frame_revision_in_dir(project_dir, &frame.file)? != revision {
        return Ok(String::new());
    }
    save_snapshot(cache_root, slug, &key, &png)
}

fn copy_snapshot_if_present(
    cache_root: &Path,
    src_slug: &str,
    src_key: &str,
    dst_slug: &str,
    dst_key: &str,
) -> Option<String> {
    let src_path = resolve_snapshot_path_existing(cache_root, src_slug, src_key).ok()??;
    open_snapshot(&src_path).ok()?;
    if resolve_snapshot_path_existing(cache_root, dst_slug, dst_key)
        .ok()
        .flatten()
        .is_some_and(|p| open_snapshot(&p).is_ok())
    {
        return Some(dst_key.to_owned());
    }
    let bytes = fs::read(&src_path).ok()?;
    save_snapshot(cache_root, dst_slug, dst_key, &bytes).ok()
}

pub struct FrameSnapshotRef<'a> {
    pub slug: &'a str,
    pub frame_id: &'a str,
    pub revision: &'a str,
}

/// Copies any existing light/dark cached canvas thumbnails (and Retina tiles / mipmap levels)
/// to a newly cloned frame revision.
pub fn clone_frame_snapshots(
    cache_root: &Path,
    source: &FrameSnapshotRef<'_>,
    target: &FrameSnapshotRef<'_>,
    width: i32,
    height: i32,
) -> Result<Vec<String>, String> {
    if width <= 0 || height <= 0 {
        return Ok(Vec::new());
    }
    validate_key(source.revision)?;
    validate_key(target.revision)?;
    let mut cloned = Vec::new();
    for theme in ["light", "dark"] {
        let src_key = sanitize_key_part(&format!(
            "wk-{}-{}-{theme}-{width}x{height}",
            source.frame_id, source.revision
        ));
        let dst_key = sanitize_key_part(&format!(
            "wk-{}-{}-{theme}-{width}x{height}",
            target.frame_id, target.revision
        ));
        if let Some(saved) = copy_snapshot_if_present(cache_root, source.slug, &src_key, target.slug, &dst_key) {
            for idx in 0..expected_tile_count(height) {
                let _ = copy_snapshot_if_present(
                    cache_root,
                    source.slug,
                    &format!("{src_key}{TILE_SUFFIX}{idx}"),
                    target.slug,
                    &format!("{dst_key}{TILE_SUFFIX}{idx}"),
                );
            }
            for suffix in MIP_SUFFIXES {
                let _ = copy_snapshot_if_present(
                    cache_root,
                    source.slug,
                    &format!("{src_key}{suffix}"),
                    target.slug,
                    &format!("{dst_key}{suffix}"),
                );
            }
            cloned.push(saved);
        }
    }
    Ok(cloned)
}

#[cfg(test)]
pub(crate) const TEST_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNT8AAAAASUVORK5CYII=";

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageEncoder;

    fn encode_solid_png(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = RgbImage::from_pixel(w, h, image::Rgb(rgb));
        let mut out = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn saves_lists_and_preserves_immutable_keys() {
        let root = tempfile::tempdir().unwrap();
        let key = "home-v1-dark-320x180";
        assert!(list_snapshots(root.path(), "demo").unwrap().is_empty());
        assert_eq!(save_base64_snapshot(root.path(), "demo", key, TEST_PNG).unwrap(), key);
        let path = resolve_snapshot_path(root.path(), "demo", key).unwrap();
        assert_eq!(path, root.path().join(format!("thumbs/demo/{key}.png")));
        let png = STANDARD.decode(TEST_PNG).unwrap();
        assert_eq!(fs::read(&path).unwrap(), png);
        assert!(save_snapshot(root.path(), "demo", key, b"not a PNG").is_err());
        save_snapshot(root.path(), "demo", key, PNG_SIGNATURE).unwrap();
        assert_eq!(fs::read(&path).unwrap(), png);
        assert_eq!(list_snapshots(root.path(), "demo").unwrap(), [key]);
        assert!(list_snapshots(root.path(), "other").unwrap().is_empty());
    }

    #[test]
    fn rejects_unsafe_path_segments() {
        let root = tempfile::tempdir().unwrap();
        for bad in ["", ".", "..", "../outside", "/absolute", "a\\b", "a/b", "%2e%2e", "a\0b"] {
            assert!(resolve_snapshot_path(root.path(), bad, "key").is_err());
            assert!(resolve_snapshot_path(root.path(), "demo", bad).is_err());
            assert!(list_snapshots(root.path(), bad).is_err());
        }
    }

    #[test]
    fn capture_reuses_the_exact_key_and_skips_outdated_revisions() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let project = root.join("project");
        let frame: DesignFrame = serde_json::from_str(
            r#"{"id":"home.1","title":"Home","file":"pages/home.html","width":320,"height":180,"x":0,"y":0,"status":"draft"}"#,
        )
        .unwrap();
        frame_server::save_frame_html_in_dir(&project, &frame.file, "Home").unwrap();
        let revision = frame_server::frame_revision_in_dir(&project, &frame.file).unwrap();
        assert_eq!(frame_server::project_file_revisions(&project).unwrap()[&frame.file], revision);
        let key = format!("home.1-{revision}-dark-320x180");
        save_base64_snapshot(root, "demo", &key, TEST_PNG).unwrap();
        assert_eq!(
            capture_frame_snapshot_png(root, &project, "demo", &frame, &revision, "dark").unwrap(),
            key
        );
        assert!(capture_frame_snapshot_png(root, &project, "demo", &frame, "outdated", "light")
            .unwrap()
            .is_empty());
        assert_eq!(list_snapshots(root, "demo").unwrap(), std::slice::from_ref(&key));
        let canvas = format!("wk-{key}");
        save_base64_snapshot(root, "demo", &canvas, TEST_PNG).unwrap();
        assert_eq!(
            capture_frame_snapshot_png(root, &project, "demo", &frame, &revision, "dark").unwrap(),
            canvas
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_in_thumbnail_paths() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let thumbs = root.path().join("thumbs");
        symlink(outside.path(), &thumbs).unwrap();
        assert!(resolve_snapshot_path(root.path(), "demo", "key").is_err());
        fs::remove_file(&thumbs).unwrap();
        fs::create_dir(&thumbs).unwrap();
        let project = thumbs.join("demo");
        symlink(outside.path(), &project).unwrap();
        assert!(list_snapshots(root.path(), "demo").is_err());
        assert!(save_snapshot(root.path(), "demo", "key", PNG_SIGNATURE).is_err());
        fs::remove_file(&project).unwrap();
        fs::create_dir(&project).unwrap();
        symlink(outside.path().join("secret.png"), project.join("key.png")).unwrap();
        assert!(resolve_snapshot_path(root.path(), "demo", "key").is_err());
        assert!(list_snapshots(root.path(), "demo").unwrap().is_empty());
    }

    #[test]
    fn evicts_least_recently_used_across_projects_and_cleans_partial_writes() {
        use std::time::Duration;
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let png = STANDARD.decode(TEST_PNG).unwrap();
        let quota = 2 * png.len() as u64;
        save_with_quota(root, "one", "used", &png, quota).unwrap();
        save_with_quota(root, "two", "unused", &png, quota).unwrap();
        for (slug, key, seconds) in [("one", "used", 1), ("two", "unused", 2)] {
            let path = resolve_snapshot_path(root, slug, key).unwrap();
            fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_secs(seconds))
                .unwrap();
        }
        open_snapshot(&resolve_snapshot_path(root, "one", "used").unwrap()).unwrap();
        let torn = root.join("thumbs/two").join(TEMP_FILE);
        fs::write(&torn, b"partial PNG").unwrap();

        save_with_quota(root, "three", "new", &png, quota).unwrap();
        assert_eq!(list_snapshots(root, "one").unwrap(), ["used"]);
        assert!(list_snapshots(root, "two").unwrap().is_empty());
        assert_eq!(list_snapshots(root, "three").unwrap(), ["new"]);
        assert!(!torn.exists());
        assert!(save_with_quota(root, "three", "oversize", &png, quota / 3).is_err());
        assert_eq!(list_snapshots(root, "three").unwrap(), ["new"]);
    }

    #[test]
    fn clones_existing_light_and_dark_thumbnails_for_copied_frames() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.decode(TEST_PNG).unwrap();
        save_snapshot(root.path(), "demo", "wk-src-v1-light-390x844", &png).unwrap();
        save_snapshot(root.path(), "demo", "wk-src-v1-dark-390x844", &png).unwrap();

        let cloned = clone_frame_snapshots(
            root.path(),
            &FrameSnapshotRef { slug: "demo", frame_id: "src", revision: "v1" },
            &FrameSnapshotRef { slug: "demo", frame_id: "src-copy", revision: "v2" },
            390,
            844,
        )
        .unwrap();
        assert_eq!(cloned, vec!["wk-src-copy-v2-light-390x844", "wk-src-copy-v2-dark-390x844"]);
        let listed = list_snapshots(root.path(), "demo").unwrap();
        assert!(listed.contains(&"wk-src-copy-v2-light-390x844".to_string()));
        assert!(listed.contains(&"wk-src-copy-v2-dark-390x844".to_string()));
    }

    #[test]
    fn prunes_stale_revisions_for_same_frame_and_theme_without_touching_others() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.decode(TEST_PNG).unwrap();
        save_snapshot(root.path(), "demo", "wk-landing-home-rev1-light-1440x4473", &png).unwrap();
        save_snapshot(root.path(), "demo", "wk-landing-home-rev1-dark-1440x4473", &png).unwrap();
        save_snapshot(root.path(), "demo", "wk-landing-home-copy-rev1-light-1440x4473", &png).unwrap();
        let race_key = race_snapshot_key("race-1", "cand-1", "light", 1440, 4473).unwrap();
        save_snapshot(root.path(), "demo", &race_key, &png).unwrap();

        save_snapshot(root.path(), "demo", "wk-landing-home-rev2-light-1440x4473", &png).unwrap();
        let listed = list_snapshots(root.path(), "demo").unwrap();
        assert!(!listed.contains(&"wk-landing-home-rev1-light-1440x4473".to_string()));
        assert!(listed.contains(&"wk-landing-home-rev2-light-1440x4473".to_string()));
        assert!(listed.contains(&"wk-landing-home-rev1-dark-1440x4473".to_string()));
        assert!(listed.contains(&"wk-landing-home-copy-rev1-light-1440x4473".to_string()));
        assert!(listed.contains(&race_key));
    }

    #[test]
    fn prunes_stale_race_revisions_without_touching_sibling_candidates() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.decode(TEST_PNG).unwrap();
        let v0 = race_snapshot_key("race-1", "cand-1", "light", 393, 852).unwrap();
        let sibling = race_snapshot_key("race-1", "cand-2", "light", 393, 852).unwrap();
        let v2 = race_snapshot_key_for_revision("race-1", "cand-1", 2, "light", 393, 852).unwrap();
        save_snapshot(root.path(), "demo", &v0, &png).unwrap();
        save_snapshot(root.path(), "demo", &sibling, &png).unwrap();
        save_snapshot(root.path(), "demo", &v2, &png).unwrap();
        let listed = list_snapshots(root.path(), "demo").unwrap();
        assert!(listed.contains(&v2));
        assert!(listed.contains(&sibling));
        assert!(!listed.contains(&v0));
    }

    #[test]
    fn saves_jpeg_transcodes_for_png_lookup_and_prunes_on_supersede() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        let frame: DesignFrame = serde_json::from_str(
            r#"{"id":"hero","title":"Hero","file":"pages/hero.html","width":720,"height":360,"x":0,"y":0,"status":"draft"}"#,
        )
        .unwrap();
        frame_server::save_frame_html_in_dir(&project, &frame.file, "Hero").unwrap();
        let rev = frame_server::frame_revision_in_dir(&project, &frame.file).unwrap();

        let img = RgbImage::from_fn(720, 360, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, 128])
        });
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 82)
            .write_image(img.as_raw(), img.width(), img.height(), image::ExtendedColorType::Rgb8)
            .unwrap();
        assert!(jpeg.starts_with(JPEG_SIGNATURE));

        let base_key = frame_snapshot_key(&frame, &rev, "light").unwrap();
        let wk_key = format!("wk-{base_key}");
        save_canvas_capture_tiled(root.path(), "demo", &wk_key, &jpeg, &[]).unwrap();

        let jpg_path = resolve_snapshot_path_existing(root.path(), "demo", &wk_key)
            .unwrap()
            .expect("expected overview jpeg to resolve");
        assert_eq!(jpg_path, root.path().join(format!("thumbs/demo/{wk_key}.jpg")));
        assert_eq!(fs::read(&jpg_path).unwrap(), jpeg);
        assert_eq!(list_snapshots(root.path(), "demo").unwrap(), std::slice::from_ref(&wk_key));

        // capture_frame_snapshot_png must transcode existing wk-{key}.jpg to a valid PNG file.
        let png_key =
            capture_frame_snapshot_png(root.path(), &project, "demo", &frame, &rev, "light").unwrap();
        assert_eq!(png_key, base_key);
        let png_path = resolve_snapshot_path(root.path(), "demo", &png_key).unwrap();
        let png_bytes = fs::read(&png_path).unwrap();
        assert!(png_bytes.starts_with(PNG_SIGNATURE));
        let decoded = image::load_from_memory(&png_bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (720, 360));

        // Superseding wk revision prunes the older wk JPEG and its mipmap pyramid.
        let wk_v2 = "wk-hero-rev2-light-720x360";
        save_canvas_capture_tiled(root.path(), "demo", wk_v2, &jpeg, &[]).unwrap();
        assert!(!jpg_path.exists());
        assert!(resolve_snapshot_path_existing(root.path(), "demo", &format!("{wk_key}-m2"))
            .unwrap()
            .is_none());
    }

    #[test]
    fn capture_pool_deduplicates_in_flight_keys_and_bounds_concurrency() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::mpsc;
        use std::time::Duration;

        let pool = CapturePool::new(2);
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let (done_tx, done_rx) = mpsc::channel();

        let active_a = Arc::clone(&active);
        let max_a = Arc::clone(&max_active);
        let rx_a = Arc::clone(&release_rx);
        let done_a = done_tx.clone();
        assert!(pool.enqueue(
            "demo/k1".into(),
            Box::new(move || {
                let cur = active_a.fetch_add(1, Ordering::SeqCst) + 1;
                max_a.fetch_max(cur, Ordering::SeqCst);
                let _ = started_tx.send("k1");
                let _ = rx_a.lock().unwrap().recv();
                active_a.fetch_sub(1, Ordering::SeqCst);
                let _ = done_a.send("k1");
            })
        ));
        assert_eq!(started_rx.recv_timeout(Duration::from_secs(2)).unwrap(), "k1");
        assert!(!pool.enqueue("demo/k1".into(), Box::new(|| {})));

        for key in ["demo/k2", "demo/k3", "demo/k4"] {
            let active_i = Arc::clone(&active);
            let max_i = Arc::clone(&max_active);
            let done_i = done_tx.clone();
            assert!(pool.enqueue(
                key.into(),
                Box::new(move || {
                    let cur = active_i.fetch_add(1, Ordering::SeqCst) + 1;
                    max_i.fetch_max(cur, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(15));
                    active_i.fetch_sub(1, Ordering::SeqCst);
                    let _ = done_i.send(key);
                })
            ));
        }
        assert!(!pool.enqueue("demo/k4".into(), Box::new(|| {})));

        release_tx.send(()).unwrap();
        let mut finished = Vec::new();
        for _ in 0..4 {
            finished.push(done_rx.recv_timeout(Duration::from_secs(5)).unwrap());
        }
        assert_eq!(finished.len(), 4);
        assert!(max_active.load(Ordering::SeqCst) <= 2);

        let (again_tx, again_rx) = mpsc::channel();
        let mut enqueued = false;
        for _ in 0..50 {
            let tx = again_tx.clone();
            if pool.enqueue("demo/k1".into(), Box::new(move || { let _ = tx.send(()); })) {
                enqueued = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(enqueued, "expected completed key to be re-enqueueable");
        again_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn saves_vertical_retina_tiles_hides_from_list_and_prunes_on_supersede() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.decode(TEST_PNG).unwrap();
        let key_v1 = "wk-landing-rev1-light-1440x4473";
        let tiles: Vec<(usize, Vec<u8>)> = (0..7).map(|i| (i, png.clone())).collect();
        save_canvas_capture_tiled(root.path(), "demo", key_v1, &png, &tiles).unwrap();

        assert_eq!(expected_tile_count(0), 0);
        assert_eq!(expected_tile_count(852), 2);
        assert_eq!(expected_tile_count(900), 2);
        assert_eq!(expected_tile_count(1600), 3);
        assert_eq!(expected_tile_count(4473), 7);
        assert_eq!(expected_tile_count(5100), 8);
        assert!(has_complete_snapshot_set(root.path(), "demo", key_v1, 4473).unwrap());
        assert_eq!(list_snapshots(root.path(), "demo").unwrap(), [key_v1]);
        assert_eq!(list_tiled_snapshots(root.path(), "demo").unwrap(), [key_v1]);
        assert!(resolve_snapshot_path_existing(root.path(), "demo", &format!("{key_v1}-r6"))
            .unwrap()
            .is_some());

        let partial_key = "wk-partial-rev1-light-1440x4473";
        let partial_tiles: Vec<(usize, Vec<u8>)> = (0..4).map(|i| (i, png.clone())).collect();
        save_canvas_capture_tiled(root.path(), "demo", partial_key, &png, &partial_tiles).unwrap();
        assert_eq!(list_tiled_snapshots(root.path(), "demo").unwrap(), [key_v1]);

        let key_v2 = "wk-landing-rev2-light-1440x4473";
        save_canvas_capture_tiled(root.path(), "demo", key_v2, &png, &tiles).unwrap();
        assert_eq!(list_snapshots(root.path(), "demo").unwrap(), [key_v2, partial_key]);
        assert_eq!(list_tiled_snapshots(root.path(), "demo").unwrap(), [key_v2]);
        assert!(resolve_snapshot_path_existing(root.path(), "demo", &format!("{key_v1}-r0"))
            .unwrap()
            .is_none());
        assert!(resolve_snapshot_path_existing(root.path(), "demo", &format!("{key_v2}-r6"))
            .unwrap()
            .is_some());
    }

    #[test]
    fn generates_linear_srgb_pyramid_for_short_and_tall_frames_and_resolves_lods() {
        let root = tempfile::tempdir().unwrap();
        // Short frame: 1440x900 -> 2 vertical 2x tiles (r0: 0..720, r1: 720..900).
        let short_key = "wk-short-rev1-light-1440x900";
        let tile0 = encode_solid_png(128, 128, [255, 255, 255]);
        let tile1 = encode_solid_png(128, 32, [0, 0, 0]);
        save_canvas_capture_tiled(
            root.path(),
            "demo",
            short_key,
            &[],
            &[(0, tile0), (1, tile1)],
        )
        .unwrap();

        let idx = list_snapshot_index(root.path(), "demo").unwrap();
        assert_eq!(idx.keys, vec![short_key]);
        assert_eq!(idx.tiled_keys, vec![short_key]);

        let expected_dims = [
            (TileLodLevel::L1x, 1440, 900),
            (TileLodLevel::LHalf, 720, 450),
            (TileLodLevel::LQuarter, 360, 225),
            (TileLodLevel::LEighth, 180, 112),
        ];
        for (lod, exp_w, exp_h) in expected_dims {
            let p = resolve_tile_path_for_lod(root.path(), "demo", short_key, lod, 0)
                .expect("mip level must resolve");
            let img = image::open(&p).unwrap();
            assert_eq!((img.width(), img.height()), (exp_w, exp_h), "lod={lod:?}");
        }
        assert!(resolve_tile_path_for_lod(root.path(), "demo", short_key, TileLodLevel::L2x, 0).is_some());
        assert!(resolve_tile_path_for_lod(root.path(), "demo", short_key, TileLodLevel::L2x, 1).is_some());
        assert!(resolve_tile_path_for_lod(root.path(), "demo", short_key, TileLodLevel::L2x, 2).is_none());

        // Tall frame: 1440x5100 -> 8 vertical tiles; crushed 723x2560 overview gets upgraded to crisp 1440w!
        let tall_key = "wk-tall-rev1-light-1440x5100";
        let crushed_img = RgbImage::from_pixel(723, 2560, image::Rgb([100, 100, 100]));
        let crushed_jpg = encode_rgb_jpeg(&crushed_img, 80).unwrap();
        let strip_png = encode_solid_png(64, 32, [40, 120, 220]);
        let tall_tiles: Vec<(usize, Vec<u8>)> = (0..8).map(|i| (i, strip_png.clone())).collect();
        save_canvas_capture_tiled(root.path(), "demo", tall_key, &crushed_jpg, &tall_tiles).unwrap();
        let tall_overview = resolve_snapshot_path_existing(root.path(), "demo", tall_key)
            .unwrap()
            .expect("tall overview must exist");
        let tall_overview_img = image::open(&tall_overview).unwrap();
        assert_eq!((tall_overview_img.width(), tall_overview_img.height()), (1440, 5100));
        let tall_m8 = resolve_tile_path_for_lod(root.path(), "demo", tall_key, TileLodLevel::LEighth, 0)
            .expect("tall m8 must exist");
        let tall_m8_img = image::open(&tall_m8).unwrap();
        assert_eq!((tall_m8_img.width(), tall_m8_img.height()), (180, 637));

        assert_eq!(TileLodLevel::L2x.as_u8(), 0);
        assert_eq!(TileLodLevel::from_u8(4), Some(TileLodLevel::LEighth));
        assert_eq!(TileLodLevel::from_u8(9), None);
        assert_eq!(TileLodLevel::L2x.mip_suffix(), None);
        assert_eq!(TileLodLevel::LHalf.mip_suffix(), Some("-m2"));

        // Linear-sRGB check: 50% black + 50% white averages to ~188 sRGB (linear 0.5), NOT 128!
        let checker = RgbImage::from_fn(4, 4, |x, _| {
            if x % 2 == 0 {
                image::Rgb([255, 255, 255])
            } else {
                image::Rgb([0, 0, 0])
            }
        });
        let half = downsample_linear_srgb(&checker, 2, 2);
        let px = half.get_pixel(0, 0).0[0];
        assert!(
            (184..=192).contains(&px),
            "expected linear-sRGB midpoint ~188, got {px}"
        );
    }

    #[test]
    fn caches_manifest_geometry_and_pauses_capture_workers_cleanly() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("manifest.json"),
            r#"{"name":"Demo","frames":[{"id":"f1","file":"pages/f1.html","width":1440,"height":900}]}"#,
        )
        .unwrap();
        assert_eq!(
            lookup_frame_geometry(dir.path(), "f1").unwrap(),
            ("pages/f1.html".to_owned(), 1440, 900)
        );
        assert!(lookup_frame_geometry(dir.path(), "missing").is_err());

        // Update manifest with different length to verify invalidation.
        fs::write(
            dir.path().join("manifest.json"),
            r#"{"name":"Demo","frames":[{"id":"f1","file":"pages/f1-updated.html","width":1440,"height":1600}]}"#,
        )
        .unwrap();
        assert_eq!(
            lookup_frame_geometry(dir.path(), "f1").unwrap(),
            ("pages/f1-updated.html".to_owned(), 1440, 1600)
        );

        // Verify gesture-pause flag and isolated worker pause/resume.
        set_capture_paused(true);
        assert!(is_capture_paused());
        set_capture_paused(false);
        assert!(!is_capture_paused());

        let pause_flag = Arc::new(AtomicBool::new(true));
        let pool = CapturePool::new_configured(1, false, Some(Arc::clone(&pause_flag)), None);
        let (tx, rx) = mpsc::channel();
        assert!(pool.enqueue("demo/paused-job".into(), Box::new(move || { let _ = tx.send(()); })));
        assert!(rx.recv_timeout(Duration::from_millis(60)).is_err());
        pause_flag.store(false, Ordering::Release);
        pool.notify_resume();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn url_with_theme_appends_only_valid_missing_theme() {
        assert_eq!(
            url_with_theme("http://127.0.0.1:4300/design-files/a/pages/home.html", "dark"),
            "http://127.0.0.1:4300/design-files/a/pages/home.html?theme=dark"
        );
        assert_eq!(
            url_with_theme("http://127.0.0.1:4300/design-files/a/pages/home.html?v=2", "light"),
            "http://127.0.0.1:4300/design-files/a/pages/home.html?v=2&theme=light"
        );
        assert_eq!(
            url_with_theme("http://127.0.0.1:4300/design-files/a/pages/home.html?theme=dark", "light"),
            "http://127.0.0.1:4300/design-files/a/pages/home.html?theme=dark"
        );
        assert_eq!(
            url_with_theme("http://127.0.0.1:4300/design-files/a/pages/home.html", ""),
            "http://127.0.0.1:4300/design-files/a/pages/home.html"
        );
    }

    #[test]
    fn wait_for_snapshot_ready_wakes_immediately_when_capture_completes() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.decode(TEST_PNG).unwrap();
        let key = "wk-push-rev1-light-393x852";

        // Missing key times out cleanly without hanging.
        assert!(!wait_for_snapshot_ready(root.path(), "demo", key, 20).unwrap());
        assert!(wait_for_snapshot_ready(root.path(), "../bad", key, 20).is_err());
        assert!(wait_for_snapshot_ready(root.path(), "demo", "../bad", 20).is_err());

        // Background worker completes capture after a brief delay; waiter must wake right away.
        let pool = CapturePool::new(1);
        let root_bg = root.path().to_path_buf();
        let png_bg = png.clone();
        let t0 = Instant::now();
        assert!(pool.enqueue(
            format!("demo/{key}"),
            Box::new(move || {
                std::thread::sleep(Duration::from_millis(25));
                save_snapshot(&root_bg, "demo", key, &png_bg).unwrap();
            }),
        ));

        let ready = wait_for_snapshot_ready(root.path(), "demo", key, 5_000).unwrap();
        let elapsed = t0.elapsed();
        assert!(ready, "expected push wakeup once snapshot was saved");
        assert!(
            elapsed < Duration::from_secs(2),
            "wait_for_snapshot_ready should wake immediately on capture progress, took {elapsed:?}"
        );

        // Already-present key returns immediately even with a zero timeout.
        assert!(wait_for_snapshot_ready(root.path(), "demo", key, 0).unwrap());
    }

    #[test]
    fn platform_snapshot_completeness_matches_target_tiling_support() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.decode(TEST_PNG).unwrap();
        let key = "wk-platform-rev1-light-393x852";

        assert!(!has_complete_platform_snapshot_set(root.path(), "demo", key, 852).unwrap());

        save_snapshot(root.path(), "demo", key, &png).unwrap();
        #[cfg(target_os = "macos")]
        {
            assert!(!has_complete_platform_snapshot_set(root.path(), "demo", key, 852).unwrap());
            for tile_idx in 0..expected_tile_count(852) {
                save_snapshot(root.path(), "demo", &format!("{key}{TILE_SUFFIX}{tile_idx}"), &png).unwrap();
            }
            assert!(has_complete_platform_snapshot_set(root.path(), "demo", key, 852).unwrap());
            assert_eq!(CAPTURE_WORKERS, 8);
        }
        #[cfg(not(target_os = "macos"))]
        {
            assert!(has_complete_platform_snapshot_set(root.path(), "demo", key, 852).unwrap());
            assert_eq!(CAPTURE_WORKERS, 1);
        }
    }

    #[test]
    fn quota_accounts_for_overview_atlas_and_capture_pool_bounds_queue() {
        let root = tempfile::tempdir().unwrap();
        let demo_dir = root.path().join("thumbs/demo");
        fs::create_dir_all(&demo_dir).unwrap();
        let atlas_path = demo_dir.join("overview.latlas");
        fs::write(&atlas_path, vec![0u8; 4096]).unwrap();

        let total = walk_cache_entries(&root.path().join("thumbs"), |_, _| {}).unwrap();
        assert_eq!(total, 4096);
        let remaining = evict_to_fit(&root.path().join("thumbs"), 1024).unwrap();
        assert_eq!(remaining, 0);
        assert!(!atlas_path.exists());

        let pause_flag = Arc::new(AtomicBool::new(true));
        let bounded = CapturePool::new_configured(1, false, Some(Arc::clone(&pause_flag)), Some(2));
        assert!(bounded.enqueue("demo/q1".into(), Box::new(|| {})));
        assert!(bounded.enqueue("demo/q2".into(), Box::new(|| {})));
        assert!(!bounded.enqueue("demo/q3".into(), Box::new(|| {})));
        pause_flag.store(false, Ordering::Release);
        bounded.notify_resume();
    }
}
