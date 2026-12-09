#![allow(dead_code)]

pub use crate::snapshots::TileLodLevel;
use crate::snapshots::{expected_tile_count, resolve_tile_path_for_lod, TILE_HEIGHT};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, RwLock};

/// World-space cell size (in CSS pixels) for the 2D spatial hash grid.
pub const CELL_SIZE: f64 = 1024.0;
const MAX_CELLS_PER_ITEM: i64 = 16;
const DIRECT_SCAN_CELL_THRESHOLD: i64 = 4096;

/// Flag bits packed into `MetalFrameDesc::flags`.
pub const METAL_FRAME_FLAG_SELECTED: u32 = 1 << 0;
pub const METAL_FRAME_FLAG_HOVERED: u32 = 1 << 1;
pub const METAL_FRAME_FLAG_WORKING: u32 = 1 << 2;
pub const METAL_FRAME_FLAG_LOCKED: u32 = 1 << 3;
pub const METAL_FRAME_FLAG_IS_REF: u32 = 1 << 4;

/// POD-friendly artboard frame node stored in the native scene index.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CanvasFrameNode {
    pub id: String,
    pub page: String,
    pub title: String,
    pub file: String,
    pub revision: String,
    pub theme: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub radius: f64,
    pub background_rgba: u32,
    pub selected: bool,
    pub hovered: bool,
    pub working: bool,
    pub hidden: bool,
    pub locked: bool,
    pub z_order: u32,
    pub snapshot_key: String,
}

impl CanvasFrameNode {
    pub fn is_renderable(&self) -> bool {
        !self.hidden
            && self.width > 0.0
            && self.height > 0.0
            && self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
    }

    pub fn bounds(&self) -> (f64, f64, f64, f64) {
        (self.x, self.y, self.x + self.width, self.y + self.height)
    }

    pub fn contains_point(&self, doc_x: f64, doc_y: f64) -> bool {
        self.is_renderable()
            && doc_x >= self.x
            && doc_x <= self.x + self.width
            && doc_y >= self.y
            && doc_y <= self.y + self.height
    }

    pub fn metal_flags(&self) -> u32 {
        let mut flags = 0u32;
        if self.selected {
            flags |= METAL_FRAME_FLAG_SELECTED;
        }
        if self.hovered {
            flags |= METAL_FRAME_FLAG_HOVERED;
        }
        if self.working {
            flags |= METAL_FRAME_FLAG_WORKING;
        }
        if self.locked {
            flags |= METAL_FRAME_FLAG_LOCKED;
        }
        flags
    }

    pub fn to_metal_frame_desc(
        &self,
        frame_index: u32,
        tile_offset: u32,
        tile_count: u32,
    ) -> MetalFrameDesc {
        MetalFrameDesc {
            x: self.x as f32,
            y: self.y as f32,
            width: self.width as f32,
            height: self.height as f32,
            radius: self.radius as f32,
            background_rgba: self.background_rgba,
            flags: self.metal_flags(),
            z_order: self.z_order,
            frame_index,
            tile_offset,
            tile_count,
            _reserved: 0,
        }
    }
}

/// POD-friendly reference image node stored alongside frames in the native scene index.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CanvasRefNode {
    pub id: String,
    pub page: String,
    pub title: String,
    pub src: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub radius: f64,
    pub selected: bool,
    pub hovered: bool,
    pub hidden: bool,
    pub locked: bool,
    pub z_order: u32,
}

impl CanvasRefNode {
    pub fn is_renderable(&self) -> bool {
        !self.hidden
            && self.width > 0.0
            && self.height > 0.0
            && self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
    }

    pub fn bounds(&self) -> (f64, f64, f64, f64) {
        (self.x, self.y, self.x + self.width, self.y + self.height)
    }

    pub fn metal_flags(&self) -> u32 {
        let mut flags = METAL_FRAME_FLAG_IS_REF;
        if self.selected {
            flags |= METAL_FRAME_FLAG_SELECTED;
        }
        if self.hovered {
            flags |= METAL_FRAME_FLAG_HOVERED;
        }
        if self.locked {
            flags |= METAL_FRAME_FLAG_LOCKED;
        }
        flags
    }
}

/// Full immutable snapshot of a canvas stage's scene graph.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CanvasSceneSnapshot {
    pub slug: String,
    pub page: String,
    pub theme: String,
    pub frames: Vec<CanvasFrameNode>,
    pub refs: Vec<CanvasRefNode>,
}

/// Viewport camera state in screen points (`screen = pan + doc * zoom`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasCamera {
    pub pan_x: f64,
    pub pan_y: f64,
    pub zoom: f64,
    pub viewport_w: f64,
    pub viewport_h: f64,
    pub backing_scale: f64,
}

impl Default for CanvasCamera {
    fn default() -> Self {
        Self {
            pan_x: 0.0,
            pan_y: 0.0,
            zoom: 1.0,
            viewport_w: 1440.0,
            viewport_h: 900.0,
            backing_scale: 2.0,
        }
    }
}

impl CanvasCamera {
    pub fn safe_zoom(&self) -> f64 {
        if self.zoom.is_finite() && self.zoom > 1e-6 {
            self.zoom
        } else {
            1.0
        }
    }

    pub fn required_density(&self) -> f64 {
        let scale = if self.backing_scale.is_finite() && self.backing_scale > 0.0 {
            self.backing_scale
        } else {
            1.0
        };
        self.safe_zoom() * scale
    }

    pub fn visible_doc_rect(&self, overscan_px: f64) -> (f64, f64, f64, f64) {
        let z = self.safe_zoom();
        let pad = if overscan_px.is_finite() && overscan_px > 0.0 {
            overscan_px
        } else {
            0.0
        };
        let vp_w = if self.viewport_w.is_finite() && self.viewport_w > 0.0 {
            self.viewport_w
        } else {
            0.0
        };
        let vp_h = if self.viewport_h.is_finite() && self.viewport_h > 0.0 {
            self.viewport_h
        } else {
            0.0
        };
        let min_x = (-pad - self.pan_x) / z;
        let min_y = (-pad - self.pan_y) / z;
        let max_x = (vp_w + pad - self.pan_x) / z;
        let max_y = (vp_h + pad - self.pan_y) / z;
        (min_x, min_y, max_x, max_y)
    }
}

/// Entity kind returned by scene hit testing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CanvasHitKind {
    Frame,
    Ref,
}

/// Topmost hit-test result in document coordinates.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasHitResult {
    pub kind: CanvasHitKind,
    pub index: usize,
    pub id: String,
    pub z_order: u32,
    pub local_x: f64,
    pub local_y: f64,
}

/// Resolved visible tile/mipmap texture request for a frame in the current camera frustum.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleTileRequest {
    pub frame_index: usize,
    pub frame_id: String,
    pub snapshot_key: String,
    pub lod: TileLodLevel,
    pub tile_row: usize,
    pub tile_count: usize,
    pub tile_y: i32,
    pub tile_height: i32,
    pub resolved_path: Option<PathBuf>,
}

/// C-ABI frame descriptor consumed directly by `canvas_metal.m` (48 bytes, 16-byte aligned size).
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct MetalFrameDesc {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub radius: f32,
    pub background_rgba: u32,
    pub flags: u32,
    pub z_order: u32,
    pub frame_index: u32,
    pub tile_offset: u32,
    pub tile_count: u32,
    pub _reserved: u32,
}

/// C-ABI tile descriptor consumed directly by `canvas_metal.m` (56 bytes, zero implicit padding).
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct MetalTileDesc {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub uv_min_x: f32,
    pub uv_min_y: f32,
    pub uv_max_x: f32,
    pub uv_max_y: f32,
    pub texture_id: u64,
    pub frame_index: u32,
    pub tile_row: u32,
    pub lod: u32,
    pub flags: u32,
}

/// Selects the coarsest power-of-two pyramid level that still preserves `src_density / required_density >= 1.0`
/// across 5%–100% zoom on 2x Retina displays (`required_density = zoom * backing_scale`).
pub fn select_lod_for_density(required_density: f64) -> TileLodLevel {
    if !required_density.is_finite() || required_density <= 0.13 {
        TileLodLevel::LEighth
    } else if required_density <= 0.26 {
        TileLodLevel::LQuarter
    } else if required_density <= 0.52 {
        TileLodLevel::LHalf
    } else if required_density <= 1.02 {
        TileLodLevel::L1x
    } else {
        TileLodLevel::L2x
    }
}

#[derive(Debug, Clone, Copy)]
struct DocRect {
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
}

#[derive(Debug, Clone, Copy)]
struct CellRange {
    cx0: i32,
    cy0: i32,
    cx1: i32,
    cy1: i32,
}

#[derive(Debug, Clone, Copy)]
struct ItemBounds {
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
    z_order: u32,
    hidden: bool,
}

impl ItemBounds {
    fn intersects(&self, rect: DocRect) -> bool {
        !self.hidden
            && self.max_x >= rect.min_x
            && self.min_x <= rect.max_x
            && self.max_y >= rect.min_y
            && self.min_y <= rect.max_y
    }

    fn contains(&self, x: f64, y: f64) -> bool {
        !self.hidden && x >= self.min_x && x <= self.max_x && y >= self.min_y && y <= self.max_y
    }
}

/// Reusable deduplication scratch buffer using a generation counter (zero heap churn per query).
#[derive(Debug, Default)]
pub struct QueryScratch {
    marks: Vec<u32>,
    generation: u32,
}

impl QueryScratch {
    fn begin(&mut self, item_count: usize) -> u32 {
        if self.marks.len() < item_count {
            self.marks.resize(item_count, 0);
        }
        self.generation = self.generation.wrapping_add(1);
        if self.generation == 0 {
            self.marks.fill(0);
            self.generation = 1;
        }
        self.generation
    }

    #[inline]
    fn try_mark(&mut self, idx: usize, generation: u32) -> bool {
        if self.marks[idx] == generation {
            return false;
        }
        self.marks[idx] = generation;
        true
    }
}

fn cell_coord(value: f64) -> i32 {
    let scaled = (value / CELL_SIZE).floor();
    if !scaled.is_finite() {
        return 0;
    }
    scaled.clamp(i32::MIN as f64 + 1.0, i32::MAX as f64 - 1.0) as i32
}

/// Fast 2D spatial hash grid (`CELL_SIZE = 1024.0`) with giant-item fallback bucket.
#[derive(Debug, Default)]
pub struct SpatialGrid2D {
    bounds: Vec<ItemBounds>,
    cells: HashMap<(i32, i32), Vec<usize>>,
    giants: Vec<usize>,
    scratch: QueryScratch,
}

impl SpatialGrid2D {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.bounds.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bounds.is_empty()
    }

    pub fn cell_count(&self) -> usize {
        self.cells.len()
    }

    pub fn giant_count(&self) -> usize {
        self.giants.len()
    }

    pub fn rebuild(&mut self, frames: &[CanvasFrameNode]) {
        self.rebuild_from_iter(frames.iter().map(|f| ItemBounds {
            min_x: f.x,
            min_y: f.y,
            max_x: f.x + f.width,
            max_y: f.y + f.height,
            z_order: f.z_order,
            hidden: !f.is_renderable(),
        }));
    }

    pub fn rebuild_refs(&mut self, refs: &[CanvasRefNode]) {
        self.rebuild_from_iter(refs.iter().map(|r| ItemBounds {
            min_x: r.x,
            min_y: r.y,
            max_x: r.x + r.width,
            max_y: r.y + r.height,
            z_order: r.z_order,
            hidden: !r.is_renderable(),
        }));
    }

    fn rebuild_from_iter(&mut self, items: impl ExactSizeIterator<Item = ItemBounds>) {
        self.bounds.clear();
        self.bounds.reserve(items.len());
        self.cells.clear();
        self.giants.clear();

        for (idx, item) in items.enumerate() {
            self.bounds.push(item);
            if item.hidden {
                continue;
            }
            let cx0 = cell_coord(item.min_x);
            let cy0 = cell_coord(item.min_y);
            let cx1 = cell_coord(item.max_x);
            let cy1 = cell_coord(item.max_y);
            let span_x = i64::from(cx1) - i64::from(cx0) + 1;
            let span_y = i64::from(cy1) - i64::from(cy0) + 1;
            if span_x <= 0 || span_y <= 0 || span_x.saturating_mul(span_y) > MAX_CELLS_PER_ITEM {
                self.giants.push(idx);
                continue;
            }
            for cy in cy0..=cy1 {
                for cx in cx0..=cx1 {
                    self.cells.entry((cx, cy)).or_default().push(idx);
                }
            }
        }

        if self.scratch.marks.len() < self.bounds.len() {
            self.scratch.marks.resize(self.bounds.len(), 0);
        }
    }

    /// Queries visible item indices intersecting `[min_x..max_x, min_y..max_y]`,
    /// deduplicated and sorted in ascending paint `z_order`.
    pub fn query_rect(&mut self, min_x: f64, min_y: f64, max_x: f64, max_y: f64) -> Vec<usize> {
        let mut out = Vec::new();
        let mut scratch = std::mem::take(&mut self.scratch);
        self.query_rect_with_scratch(min_x, min_y, max_x, max_y, &mut scratch, &mut out);
        self.scratch = scratch;
        out
    }

    /// Lock-free query variant taking an external `QueryScratch` and output `Vec<usize>`.
    pub fn query_rect_with_scratch(
        &self,
        min_x: f64,
        min_y: f64,
        max_x: f64,
        max_y: f64,
        scratch: &mut QueryScratch,
        out: &mut Vec<usize>,
    ) {
        out.clear();
        if self.bounds.is_empty() || !min_x.is_finite() || !min_y.is_finite() || !max_x.is_finite() || !max_y.is_finite() {
            return;
        }
        let rect = DocRect {
            min_x: min_x.min(max_x),
            min_y: min_y.min(max_y),
            max_x: min_x.max(max_x),
            max_y: min_y.max(max_y),
        };
        let cells = CellRange {
            cx0: cell_coord(rect.min_x),
            cy0: cell_coord(rect.min_y),
            cx1: cell_coord(rect.max_x),
            cy1: cell_coord(rect.max_y),
        };
        let span_x = i64::from(cells.cx1) - i64::from(cells.cx0) + 1;
        let span_y = i64::from(cells.cy1) - i64::from(cells.cy0) + 1;
        let query_cells = span_x.saturating_mul(span_y);

        if query_cells > DIRECT_SCAN_CELL_THRESHOLD || query_cells > (self.cells.len() as i64 * 2 + 64) {
            self.scan_all_bounds(rect, out);
        } else {
            let gen = scratch.begin(self.bounds.len());
            self.collect_cells(cells, rect, gen, scratch, out);
            self.collect_giants(rect, gen, scratch, out);
        }

        out.sort_unstable_by_key(|&idx| (self.bounds[idx].z_order, idx));
    }

    fn scan_all_bounds(&self, rect: DocRect, out: &mut Vec<usize>) {
        for (idx, item) in self.bounds.iter().enumerate() {
            if item.intersects(rect) {
                out.push(idx);
            }
        }
    }

    fn collect_cells(
        &self,
        cells: CellRange,
        rect: DocRect,
        generation: u32,
        scratch: &mut QueryScratch,
        out: &mut Vec<usize>,
    ) {
        for cy in cells.cy0..=cells.cy1 {
            for cx in cells.cx0..=cells.cx1 {
                let Some(bucket) = self.cells.get(&(cx, cy)) else {
                    continue;
                };
                for &idx in bucket {
                    if scratch.try_mark(idx, generation) && self.bounds[idx].intersects(rect) {
                        out.push(idx);
                    }
                }
            }
        }
    }

    fn collect_giants(
        &self,
        rect: DocRect,
        generation: u32,
        scratch: &mut QueryScratch,
        out: &mut Vec<usize>,
    ) {
        for &idx in &self.giants {
            if scratch.try_mark(idx, generation) && self.bounds[idx].intersects(rect) {
                out.push(idx);
            }
        }
    }

    /// Returns the topmost item index containing `(doc_x, doc_y)` in descending paint `z_order`.
    pub fn hit_test(&self, doc_x: f64, doc_y: f64) -> Option<usize> {
        if self.bounds.is_empty() || !doc_x.is_finite() || !doc_y.is_finite() {
            return None;
        }
        let mut best: Option<(u32, usize)> = None;
        let mut check_bucket = |bucket: &[usize]| {
            for &idx in bucket {
                let item = self.bounds[idx];
                if !item.contains(doc_x, doc_y) {
                    continue;
                }
                let candidate = (item.z_order, idx);
                if best.is_none_or(|cur| candidate > cur) {
                    best = Some(candidate);
                }
            }
        };

        let cell = (cell_coord(doc_x), cell_coord(doc_y));
        if let Some(bucket) = self.cells.get(&cell) {
            check_bucket(bucket);
        }
        if !self.giants.is_empty() {
            check_bucket(&self.giants);
        }
        best.map(|(_, idx)| idx)
    }
}

struct IndexedScene {
    snapshot: Arc<CanvasSceneSnapshot>,
    frame_grid: SpatialGrid2D,
    ref_grid: SpatialGrid2D,
}

impl IndexedScene {
    fn build(snapshot: CanvasSceneSnapshot) -> Self {
        let mut frame_grid = SpatialGrid2D::new();
        frame_grid.rebuild(&snapshot.frames);
        let mut ref_grid = SpatialGrid2D::new();
        ref_grid.rebuild_refs(&snapshot.refs);
        Self {
            snapshot: Arc::new(snapshot),
            frame_grid,
            ref_grid,
        }
    }
}

static SCENE_STORE: LazyLock<RwLock<HashMap<String, Arc<IndexedScene>>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

thread_local! {
    static TLS_SCRATCH: RefCell<QueryScratch> = RefCell::new(QueryScratch::default());
}

fn get_indexed_scene(stage_id: &str) -> Option<Arc<IndexedScene>> {
    SCENE_STORE.read().ok()?.get(stage_id).cloned()
}

/// Replaces the indexed scene snapshot for `stage_id` without holding the global write lock
/// during spatial-grid construction.
pub fn update_scene(stage_id: &str, snapshot: CanvasSceneSnapshot) {
    let indexed = Arc::new(IndexedScene::build(snapshot));
    if let Ok(mut guard) = SCENE_STORE.write() {
        guard.insert(stage_id.to_owned(), indexed);
    }
}

/// Removes the indexed scene for `stage_id` when a canvas stage is destroyed.
pub fn remove_scene(stage_id: &str) {
    if let Ok(mut guard) = SCENE_STORE.write() {
        guard.remove(stage_id);
    }
}

/// Returns the latest immutable scene snapshot for `stage_id`, if registered.
pub fn get_scene(stage_id: &str) -> Option<Arc<CanvasSceneSnapshot>> {
    get_indexed_scene(stage_id).map(|entry| Arc::clone(&entry.snapshot))
}

/// Returns visible frame indices in ascending `z_order` for `camera` with screen-pixel overscan.
pub fn query_visible_frame_indices(
    stage_id: &str,
    camera: CanvasCamera,
    overscan_px: f64,
) -> Vec<usize> {
    let Some(scene) = get_indexed_scene(stage_id) else {
        return Vec::new();
    };
    let (min_x, min_y, max_x, max_y) = camera.visible_doc_rect(overscan_px);
    let mut indices = Vec::new();
    TLS_SCRATCH.with(|cell| {
        let mut scratch = cell.borrow_mut();
        scene
            .frame_grid
            .query_rect_with_scratch(min_x, min_y, max_x, max_y, &mut scratch, &mut indices);
    });
    indices
}

/// Returns cloned visible frames for `stage_id` intersecting the camera frustum in ascending `z_order`.
pub fn query_visible_frames(stage_id: &str, camera: CanvasCamera) -> Vec<CanvasFrameNode> {
    let Some(scene) = get_indexed_scene(stage_id) else {
        return Vec::new();
    };
    let (min_x, min_y, max_x, max_y) = camera.visible_doc_rect(0.0);
    let mut indices = Vec::new();
    TLS_SCRATCH.with(|cell| {
        let mut scratch = cell.borrow_mut();
        scene
            .frame_grid
            .query_rect_with_scratch(min_x, min_y, max_x, max_y, &mut scratch, &mut indices);
    });
    indices
        .into_iter()
        .map(|idx| scene.snapshot.frames[idx].clone())
        .collect()
}

/// Returns cloned visible reference nodes for `stage_id` in ascending `z_order`.
pub fn query_visible_refs(stage_id: &str, camera: CanvasCamera) -> Vec<CanvasRefNode> {
    let Some(scene) = get_indexed_scene(stage_id) else {
        return Vec::new();
    };
    let (min_x, min_y, max_x, max_y) = camera.visible_doc_rect(0.0);
    let mut indices = Vec::new();
    TLS_SCRATCH.with(|cell| {
        let mut scratch = cell.borrow_mut();
        scene
            .ref_grid
            .query_rect_with_scratch(min_x, min_y, max_x, max_y, &mut scratch, &mut indices);
    });
    indices
        .into_iter()
        .map(|idx| scene.snapshot.refs[idx].clone())
        .collect()
}

/// Resolves a single frame tile/mipmap path on disk for the requested LOD level.
pub fn resolve_frame_tile_path(
    cache_root: &Path,
    slug: &str,
    snapshot_key: &str,
    lod: TileLodLevel,
    tile_row: usize,
) -> Option<PathBuf> {
    resolve_tile_path_for_lod(cache_root, slug, snapshot_key, lod, tile_row)
}

struct TileQueryCtx<'a> {
    slug: &'a str,
    cache_root: &'a Path,
    lod: TileLodLevel,
    vis_min_y: f64,
    vis_max_y: f64,
}

fn push_frame_tile_requests(
    ctx: &TileQueryCtx<'_>,
    frame_index: usize,
    frame: &CanvasFrameNode,
    out: &mut Vec<VisibleTileRequest>,
) {
    let frame_h = frame.height.round().max(1.0) as i32;
    if ctx.lod != TileLodLevel::L2x {
        let resolved_path = (!frame.snapshot_key.is_empty())
            .then(|| resolve_tile_path_for_lod(ctx.cache_root, ctx.slug, &frame.snapshot_key, ctx.lod, 0))
            .flatten();
        out.push(VisibleTileRequest {
            frame_index,
            frame_id: frame.id.clone(),
            snapshot_key: frame.snapshot_key.clone(),
            lod: ctx.lod,
            tile_row: 0,
            tile_count: 1,
            tile_y: 0,
            tile_height: frame_h,
            resolved_path,
        });
        return;
    }

    let tile_count = expected_tile_count(frame_h).max(1);
    for tile_row in 0..tile_count {
        let tile_y = (tile_row as i32).saturating_mul(TILE_HEIGHT);
        let tile_height = (frame_h - tile_y).clamp(0, TILE_HEIGHT);
        if tile_height <= 0 {
            break;
        }
        let world_top = frame.y + f64::from(tile_y);
        let world_bottom = world_top + f64::from(tile_height);
        if world_bottom < ctx.vis_min_y || world_top > ctx.vis_max_y {
            continue;
        }
        let resolved_path = (!frame.snapshot_key.is_empty())
            .then(|| {
                resolve_tile_path_for_lod(ctx.cache_root, ctx.slug, &frame.snapshot_key, ctx.lod, tile_row)
            })
            .flatten();
        out.push(VisibleTileRequest {
            frame_index,
            frame_id: frame.id.clone(),
            snapshot_key: frame.snapshot_key.clone(),
            lod: ctx.lod,
            tile_row,
            tile_count,
            tile_y,
            tile_height,
            resolved_path,
        });
    }
}

/// Computes the culled, LOD-selected tile/mipmap requests for all visible frames in `stage_id`.
pub fn query_visible_tiles(
    stage_id: &str,
    camera: CanvasCamera,
    cache_root: &Path,
    overscan_px: f64,
) -> Vec<VisibleTileRequest> {
    let Some(scene) = get_indexed_scene(stage_id) else {
        return Vec::new();
    };
    let (min_x, min_y, max_x, max_y) = camera.visible_doc_rect(overscan_px);
    let mut indices = Vec::new();
    TLS_SCRATCH.with(|cell| {
        let mut scratch = cell.borrow_mut();
        scene
            .frame_grid
            .query_rect_with_scratch(min_x, min_y, max_x, max_y, &mut scratch, &mut indices);
    });
    let ctx = TileQueryCtx {
        slug: &scene.snapshot.slug,
        cache_root,
        lod: select_lod_for_density(camera.required_density()),
        vis_min_y: min_y,
        vis_max_y: max_y,
    };
    let mut requests = Vec::with_capacity(indices.len());
    for idx in indices {
        push_frame_tile_requests(&ctx, idx, &scene.snapshot.frames[idx], &mut requests);
    }
    requests
}

/// Builds C-ABI `MetalFrameDesc` payloads for the supplied visible frame indices.
pub fn build_metal_frame_descs(
    frames: &[CanvasFrameNode],
    visible_indices: &[usize],
) -> Vec<MetalFrameDesc> {
    let mut descs = Vec::with_capacity(visible_indices.len());
    for &idx in visible_indices {
        if let Some(frame) = frames.get(idx) {
            descs.push(frame.to_metal_frame_desc(idx as u32, 0, 0));
        }
    }
    descs
}

/// Hit-tests frames only in descending paint `z_order`.
pub fn hit_test_frames(stage_id: &str, doc_x: f64, doc_y: f64) -> Option<CanvasHitResult> {
    let scene = get_indexed_scene(stage_id)?;
    let idx = scene.frame_grid.hit_test(doc_x, doc_y)?;
    let frame = &scene.snapshot.frames[idx];
    Some(CanvasHitResult {
        kind: CanvasHitKind::Frame,
        index: idx,
        id: frame.id.clone(),
        z_order: frame.z_order,
        local_x: doc_x - frame.x,
        local_y: doc_y - frame.y,
    })
}

/// Hit-tests both frames and reference nodes in descending paint `z_order` (frames win equal z ties).
pub fn hit_test_scene(stage_id: &str, doc_x: f64, doc_y: f64) -> Option<CanvasHitResult> {
    let scene = get_indexed_scene(stage_id)?;
    let frame_hit = scene.frame_grid.hit_test(doc_x, doc_y).map(|idx| {
        let f = &scene.snapshot.frames[idx];
        CanvasHitResult {
            kind: CanvasHitKind::Frame,
            index: idx,
            id: f.id.clone(),
            z_order: f.z_order,
            local_x: doc_x - f.x,
            local_y: doc_y - f.y,
        }
    });
    let ref_hit = scene.ref_grid.hit_test(doc_x, doc_y).map(|idx| {
        let r = &scene.snapshot.refs[idx];
        CanvasHitResult {
            kind: CanvasHitKind::Ref,
            index: idx,
            id: r.id.clone(),
            z_order: r.z_order,
            local_x: doc_x - r.x,
            local_y: doc_y - r.y,
        }
    });
    match (frame_hit, ref_hit) {
        (Some(f), Some(r)) => Some(if r.z_order > f.z_order { r } else { f }),
        (Some(f), None) => Some(f),
        (None, Some(r)) => Some(r),
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn make_frame(id: &str, x: f64, y: f64, width: f64, height: f64, z_order: u32) -> CanvasFrameNode {
        CanvasFrameNode {
            id: id.to_owned(),
            page: "page-1".to_owned(),
            title: id.to_owned(),
            file: format!("pages/{id}.html"),
            revision: "rev1".to_owned(),
            theme: "light".to_owned(),
            x,
            y,
            width,
            height,
            radius: 12.0,
            background_rgba: 0xFFFF_FFFF,
            z_order,
            snapshot_key: format!("wk-{id}-rev1-light-{}x{}", width as i32, height as i32),
            ..CanvasFrameNode::default()
        }
    }

    #[test]
    fn spatial_grid_rebuilds_1000_frames_fast_and_culls_accurately() {
        let mut frames = Vec::with_capacity(1000);
        for i in 0..1000usize {
            let col = (i % 25) as f64;
            let row = (i / 25) as f64;
            frames.push(make_frame(
                &format!("f-{i}"),
                col * 1600.0,
                row * 1200.0,
                1440.0,
                900.0,
                (1000 - i) as u32,
            ));
        }

        let ci_scale = if std::env::var_os("CI").is_some() { 4.0 } else { 1.0 };
        let mut grid = SpatialGrid2D::new();
        let t0 = Instant::now();
        grid.rebuild(&frames);
        let rebuild_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let rebuild_budget = 5.0 * ci_scale;
        assert!(
            rebuild_ms < rebuild_budget,
            "1,000-frame spatial rebuild took {rebuild_ms:.2}ms (budget < {rebuild_budget:.1}ms)"
        );
        assert_eq!(grid.len(), 1000);
        assert_eq!(grid.giant_count(), 0);

        // Query top-left 2x2 block of frames (cols 0..1, rows 0..1 -> indices 0, 1, 25, 26).
        let visible = grid.query_rect(0.0, 0.0, 2900.0, 2000.0);
        // Sorted by ascending z_order: 26 (z=974), 25 (z=975), 1 (z=999), 0 (z=1000).
        assert_eq!(visible, vec![26, 25, 1, 0]);

        // Hit-test latency across 1,000 frames.
        let t_hit = Instant::now();
        let hit = grid.hit_test(1650.0, 1250.0);
        let hit_ms = t_hit.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(hit, Some(26));
        assert!(hit_ms < 1.0 * ci_scale, "hit_test took {hit_ms:.3}ms");
        assert_eq!(grid.hit_test(1500.0, 100.0), None);
    }

    #[test]
    fn spatial_grid_handles_giants_hidden_and_descending_z_hit_test() {
        let mut hidden = make_frame("hidden", 100.0, 100.0, 500.0, 500.0, 999);
        hidden.hidden = true;
        let frames = vec![
            make_frame("bottom", 0.0, 0.0, 1200.0, 1200.0, 10),
            make_frame("giant", -5000.0, -5000.0, 12000.0, 12000.0, 5),
            make_frame("top", 200.0, 200.0, 400.0, 400.0, 50),
            hidden,
        ];
        let mut grid = SpatialGrid2D::new();
        grid.rebuild(&frames);
        assert_eq!(grid.giant_count(), 1);

        let vis = grid.query_rect(250.0, 250.0, 300.0, 300.0);
        assert_eq!(vis, vec![1, 0, 2]);
        assert_eq!(grid.hit_test(250.0, 250.0), Some(2));
        assert_eq!(grid.hit_test(50.0, 50.0), Some(0));
        assert_eq!(grid.hit_test(-4000.0, -4000.0), Some(1));
    }

    #[test]
    fn select_lod_preserves_unity_or_better_density_from_5_to_100_percent() {
        let backing_scale = 2.0;
        let cases = [
            (0.05, TileLodLevel::LEighth),
            (0.12, TileLodLevel::LQuarter),
            (0.25, TileLodLevel::LHalf),
            (0.47, TileLodLevel::L1x),
            (0.54, TileLodLevel::L2x),
            (0.99, TileLodLevel::L2x),
            (1.00, TileLodLevel::L2x),
            (2.00, TileLodLevel::L2x),
        ];
        for (zoom, expected) in cases {
            let density = zoom * backing_scale;
            let lod = select_lod_for_density(density);
            assert_eq!(lod, expected, "zoom={zoom} density={density}");
            if zoom <= 1.0 {
                let ratio = lod.density_scale() / density;
                assert!(
                    ratio >= 1.0,
                    "zoom={zoom} selected {lod:?} with ratio {ratio:.3} < 1.0"
                );
            }
        }
        assert_eq!(select_lod_for_density(f64::NAN), TileLodLevel::LEighth);
        assert_eq!(select_lod_for_density(-1.0), TileLodLevel::LEighth);
    }

    #[test]
    fn scene_store_queries_visible_frames_refs_tiles_and_hits() {
        let stage_id = "test-stage-scene-store";
        let root = tempfile::tempdir().unwrap();
        let frame_a = make_frame("hero", 0.0, 0.0, 1440.0, 1600.0, 1);
        let frame_b = make_frame("offscreen", 9000.0, 9000.0, 1440.0, 900.0, 2);
        let ref_top = CanvasRefNode {
            id: "ref-1".to_owned(),
            page: "page-1".to_owned(),
            title: "Ref".to_owned(),
            src: "references/ref.png".to_owned(),
            x: 100.0,
            y: 100.0,
            width: 300.0,
            height: 300.0,
            z_order: 20,
            ..CanvasRefNode::default()
        };

        update_scene(
            stage_id,
            CanvasSceneSnapshot {
                slug: "demo".to_owned(),
                page: "page-1".to_owned(),
                theme: "light".to_owned(),
                frames: vec![frame_a.clone(), frame_b],
                refs: vec![ref_top],
            },
        );

        let cam_2x = CanvasCamera {
            pan_x: 0.0,
            pan_y: 0.0,
            zoom: 0.8,
            viewport_w: 1440.0,
            viewport_h: 900.0,
            backing_scale: 2.0,
        };
        let vis_frames = query_visible_frames(stage_id, cam_2x);
        assert_eq!(vis_frames.len(), 1);
        assert_eq!(vis_frames[0].id, "hero");

        // At zoom 0.8 * 2.0 = 1.6 -> L2x tiles; viewport height 900 / 0.8 = 1125 CSS px -> rows 0 & 1 (0..720, 720..1440), row 2 (1440..1600) culled!
        let tiles = query_visible_tiles(stage_id, cam_2x, root.path(), 0.0);
        assert_eq!(tiles.len(), 2);
        assert_eq!(tiles[0].lod, TileLodLevel::L2x);
        assert_eq!(tiles[0].tile_row, 0);
        assert_eq!(tiles[1].tile_row, 1);

        let hit_ref = hit_test_scene(stage_id, 150.0, 150.0).unwrap();
        assert_eq!(hit_ref.kind, CanvasHitKind::Ref);
        assert_eq!(hit_ref.id, "ref-1");

        let hit_frame = hit_test_scene(stage_id, 800.0, 500.0).unwrap();
        assert_eq!(hit_frame.kind, CanvasHitKind::Frame);
        assert_eq!(hit_frame.id, "hero");
        assert_eq!(hit_test_frames(stage_id, 150.0, 150.0).unwrap().id, "hero");

        let vis_indices = query_visible_frame_indices(stage_id, cam_2x, 0.0);
        assert_eq!(vis_indices, vec![0]);
        let vis_refs = query_visible_refs(stage_id, cam_2x);
        assert_eq!(vis_refs.len(), 1);
        assert_eq!(vis_refs[0].bounds(), (100.0, 100.0, 400.0, 400.0));
        assert_eq!(vis_refs[0].metal_flags() & METAL_FRAME_FLAG_IS_REF, METAL_FRAME_FLAG_IS_REF);
        assert!(frame_a.contains_point(100.0, 100.0));
        assert_eq!(frame_a.bounds(), (0.0, 0.0, 1440.0, 1600.0));
        let metal_descs = build_metal_frame_descs(&[frame_a], &vis_indices);
        assert_eq!(metal_descs.len(), 1);
        assert_eq!(metal_descs[0].width, 1440.0);
        assert!(resolve_frame_tile_path(root.path(), "demo", "missing", TileLodLevel::L1x, 0).is_none());

        assert_eq!(std::mem::size_of::<MetalFrameDesc>(), 48);
        assert_eq!(std::mem::size_of::<MetalTileDesc>(), 56);

        remove_scene(stage_id);
        assert!(get_scene(stage_id).is_none());
    }
}
