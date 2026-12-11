//! Native macOS `lane/canvas` NSH component backed by `MetalCanvasView` (`CAMetalLayer`).
//!
//! Registered in `ext/core/src/lib.rs` via:
//! ```ignore
//! #[native_components(macos)]
//! fn register_native_components(components: &nsh_platform_macos::Components) {
//!     canvas_host::register(components);
//! }
//! ```

#[cfg(target_os = "macos")]
use nsh_platform_macos::{
    objc2::rc::Retained,
    objc2_app_kit::NSView,
    ComponentContext, Components, NativeComponent,
};
use serde_json::Value as JsonValue;
#[cfg(target_os = "macos")]
use std::ffi::{c_char, c_void, CString};
#[cfg(target_os = "macos")]
use std::rc::Rc;

const DEFAULT_LIGHT_CANVAS_BG: u32 = 0xF4F4_F5FF;
const DEFAULT_LIGHT_CARD_BG: u32 = 0xFFFF_FFFF;
const DEFAULT_LIGHT_BORDER: u32 = 0xD4D4_D8FF;
const DEFAULT_DARK_CANVAS_BG: u32 = 0x1111_13FF;
const DEFAULT_DARK_CARD_BG: u32 = 0x1818_1BFF;
const DEFAULT_DARK_BORDER: u32 = 0x2E2E_34FF;
const DEFAULT_ACCENT: u32 = 0x2563_EBFF;

/// Converts NSH animated ARGB (`0xAARRGGBB`) into Metal RGBA (`0xRRGGBBAA`).
fn argb_to_rgba(argb: u32) -> u32 {
    let alpha = (argb >> 24) & 0xFF;
    ((argb & 0x00FF_FFFF) << 8) | alpha
}

/// Parses hex (`#RGB`, `#RRGGBB`, `#RRGGBBAA`), `rgb(...)`, `rgba(...)`, or numeric RGBA into `0xRRGGBBAA`.
fn parse_color_rgba(value: &JsonValue, fallback: u32) -> u32 {
    if let Some(num) = value.as_u64() {
        return num as u32;
    }
    let Some(raw) = value.as_str() else {
        return fallback;
    };
    let trimmed = raw.trim();
    if let Some(hex) = trimmed.strip_prefix('#') {
        return parse_hex_rgba(hex).unwrap_or(fallback);
    }
    if let Some(inner) = trimmed
        .strip_prefix("rgba(")
        .or_else(|| trimmed.strip_prefix("rgb("))
        .and_then(|s| s.strip_suffix(')'))
    {
        return parse_rgb_fn(inner).unwrap_or(fallback);
    }
    fallback
}

fn parse_hex_rgba(hex: &str) -> Option<u32> {
    match hex.len() {
        3 => {
            let v = u32::from_str_radix(hex, 16).ok()?;
            let r = ((v >> 8) & 0xF) * 17;
            let g = ((v >> 4) & 0xF) * 17;
            let b = (v & 0xF) * 17;
            Some((r << 24) | (g << 16) | (b << 8) | 0xFF)
        }
        6 => {
            let v = u32::from_str_radix(hex, 16).ok()?;
            Some((v << 8) | 0xFF)
        }
        8 => u32::from_str_radix(hex, 16).ok(),
        _ => None,
    }
}

fn parse_rgb_fn(inner: &str) -> Option<u32> {
    let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
    if parts.len() < 3 || parts.len() > 4 {
        return None;
    }
    let r = parts[0].parse::<f64>().ok()?.clamp(0.0, 255.0).round() as u32;
    let g = parts[1].parse::<f64>().ok()?.clamp(0.0, 255.0).round() as u32;
    let b = parts[2].parse::<f64>().ok()?.clamp(0.0, 255.0).round() as u32;
    let a = if parts.len() == 4 {
        let raw_a = parts[3].parse::<f64>().ok()?;
        let scaled = if raw_a <= 1.0 { raw_a * 255.0 } else { raw_a };
        scaled.clamp(0.0, 255.0).round() as u32
    } else {
        255
    };
    Some((r << 24) | (g << 16) | (b << 8) | a)
}

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Default)]
struct MetalPerfStats {
    frames_presented: u64,
    draw_calls: u64,
    visible_frames: u32,
    visible_tiles: u32,
    tile_hits: u64,
    tile_misses: u64,
    vram_bytes: u64,
    gpu_ms_last: f64,
    gpu_ms_p50: f64,
    gpu_ms_p95: f64,
    presented_dt_p50_ms: f64,
    presented_dt_p95_ms: f64,
    presented_dt_max_ms: f64,
    last_presented_sec: f64,
    active: bool,
}

#[cfg(target_os = "macos")]
extern "C" {
    fn metal_canvas_create() -> *mut c_void;
    fn metal_canvas_create_anchor() -> *mut c_void;
    fn metal_canvas_attach_host(view: *mut c_void, host_test_id_utf8: *const c_char);
    fn metal_canvas_set_camera(
        view: *mut c_void,
        pan_x: f64,
        pan_y: f64,
        zoom: f64,
        world_origin_x: f64,
        world_origin_y: f64,
    );
    fn metal_canvas_set_scene_json(
        view: *mut c_void,
        json_utf8: *const c_char,
        cache_root_utf8: *const c_char,
        slug_utf8: *const c_char,
    );
    fn metal_canvas_set_scene_state_json(
        view: *mut c_void,
        state_json_utf8: *const c_char,
    );
    fn metal_canvas_set_theme(
        view: *mut c_void,
        dark_mode: bool,
        canvas_bg_rgba: u32,
        card_bg_rgba: u32,
        border_rgba: u32,
        accent_rgba: u32,
    );
    fn metal_canvas_set_active(view: *mut c_void, active: bool);
    fn metal_canvas_invalidate_key(view: *mut c_void, snapshot_key_utf8: *const c_char);
    fn metal_canvas_get_perf_stats(view: *mut c_void, out_stats: *mut MetalPerfStats);
    fn metal_canvas_reset_perf_window(view: *mut c_void);
    fn metal_canvas_set_presents_with_transaction(view: *mut c_void, enabled: bool);
    fn metal_canvas_destroy(view: *mut c_void);
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
struct CameraState {
    pan_x: f64,
    pan_y: f64,
    zoom: f64,
    world_origin_x: f64,
    world_origin_y: f64,
}

#[cfg(target_os = "macos")]
impl Default for CameraState {
    fn default() -> Self {
        Self {
            pan_x: 0.0,
            pan_y: 0.0,
            zoom: 1.0,
            world_origin_x: 0.0,
            world_origin_y: 0.0,
        }
    }
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
struct ThemeState {
    dark_mode: bool,
    canvas_bg: u32,
    card_bg: u32,
    border: u32,
    accent: u32,
    custom_canvas_bg: bool,
    custom_card_bg: bool,
    custom_border: bool,
}

#[cfg(target_os = "macos")]
impl Default for ThemeState {
    fn default() -> Self {
        Self {
            dark_mode: false,
            canvas_bg: DEFAULT_LIGHT_CANVAS_BG,
            card_bg: DEFAULT_LIGHT_CARD_BG,
            border: DEFAULT_LIGHT_BORDER,
            accent: DEFAULT_ACCENT,
            custom_canvas_bg: false,
            custom_card_bg: false,
            custom_border: false,
        }
    }
}

#[cfg(target_os = "macos")]
impl ThemeState {
    fn set_dark_mode(&mut self, dark: bool) {
        self.dark_mode = dark;
        if !self.custom_canvas_bg {
            self.canvas_bg = if dark { DEFAULT_DARK_CANVAS_BG } else { DEFAULT_LIGHT_CANVAS_BG };
        }
        if !self.custom_card_bg {
            self.card_bg = if dark { DEFAULT_DARK_CARD_BG } else { DEFAULT_LIGHT_CARD_BG };
        }
        if !self.custom_border {
            self.border = if dark { DEFAULT_DARK_BORDER } else { DEFAULT_LIGHT_BORDER };
        }
    }
}

#[cfg(target_os = "macos")]
struct MetalCanvasHost {
    ctx: ComponentContext,
    raw: *mut c_void,
    view: Retained<NSView>,
    camera: CameraState,
    theme: ThemeState,
    scene_json: String,
    scene_state_json: String,
    cache_root: String,
    slug: String,
    host_test_id: String,
    viewport_w: f64,
    viewport_h: f64,
}

#[cfg(target_os = "macos")]
impl MetalCanvasHost {
    fn new(ctx: ComponentContext) -> Self {
        // SAFETY: `metal_canvas_create` returns a +1 retained `MetalCanvasView` (released
        // in `Drop` via `metal_canvas_destroy`). `metal_canvas_create_anchor` returns a +1
        // retained hidden 0x0 `NSView` owned by `Retained::from_raw` for NSH's NativeComponent
        // slot, while `MetalCanvasView` attaches directly to the `absolute inset-0` host `<View>`.
        let raw = unsafe { metal_canvas_create() };
        let anchor_raw = unsafe { metal_canvas_create_anchor() };
        let view = unsafe { Retained::from_raw(anchor_raw.cast::<NSView>()) }
            .expect("metal_canvas_create_anchor returned null");
        Self {
            ctx,
            raw,
            view,
            camera: CameraState::default(),
            theme: ThemeState::default(),
            scene_json: String::new(),
            scene_state_json: String::new(),
            cache_root: String::new(),
            slug: String::new(),
            host_test_id: String::new(),
            viewport_w: 0.0,
            viewport_h: 0.0,
        }
    }

    fn attach_host(&self) {
        if self.host_test_id.is_empty() {
            return;
        }
        if let Ok(c_id) = CString::new(self.host_test_id.as_str()) {
            // SAFETY: `self.raw` is live until `Drop` and `c_id` is valid UTF-8.
            unsafe { metal_canvas_attach_host(self.raw, c_id.as_ptr()) };
        }
    }

    fn sync_component_size(&self) {
        if self.viewport_w >= 1.0 && self.viewport_h >= 1.0 {
            self.ctx.set_size(self.viewport_w as f32, self.viewport_h as f32);
        }
        self.attach_host();
    }

    fn push_camera(&self) {
        // SAFETY: `self.raw` is a live `MetalCanvasView` until `Drop`.
        unsafe {
            metal_canvas_set_camera(
                self.raw,
                self.camera.pan_x,
                self.camera.pan_y,
                self.camera.zoom,
                self.camera.world_origin_x,
                self.camera.world_origin_y,
            );
        }
    }

    fn push_theme(&self) {
        // SAFETY: `self.raw` is a live `MetalCanvasView` until `Drop`.
        unsafe {
            metal_canvas_set_theme(
                self.raw,
                self.theme.dark_mode,
                self.theme.canvas_bg,
                self.theme.card_bg,
                self.theme.border,
                self.theme.accent,
            );
        }
    }

    fn push_scene(&self) {
        let Ok(json) = CString::new(self.scene_json.as_str()) else {
            return;
        };
        let Ok(cache_root) = CString::new(self.cache_root.as_str()) else {
            return;
        };
        let Ok(slug) = CString::new(self.slug.as_str()) else {
            return;
        };
        // SAFETY: All pointers are valid NUL-terminated UTF-8 strings for the duration of the call.
        unsafe {
            metal_canvas_set_scene_json(
                self.raw,
                json.as_ptr(),
                cache_root.as_ptr(),
                slug.as_ptr(),
            );
        }
    }

    fn apply_scene_prop(&mut self, value: Option<&JsonValue>) {
        self.scene_json = match value {
            Some(JsonValue::String(s)) => s.clone(),
            Some(other) if !other.is_null() => serde_json::to_string(other).unwrap_or_default(),
            _ => String::new(),
        };
        self.push_scene();
    }

    fn apply_scene_state_prop(&mut self, value: Option<&JsonValue>) {
        let next = match value {
            Some(JsonValue::String(s)) => s.clone(),
            Some(other) if !other.is_null() => serde_json::to_string(other).unwrap_or_default(),
            _ => String::new(),
        };
        if next == self.scene_state_json {
            return;
        }
        self.scene_state_json = next;
        if let Ok(c_state) = CString::new(self.scene_state_json.as_str()) {
            // SAFETY: `self.raw` is live until `Drop` and `c_state` is valid UTF-8.
            unsafe { metal_canvas_set_scene_state_json(self.raw, c_state.as_ptr()) };
        }
    }

    fn apply_theme_prop(&mut self, name: &str, value: Option<&JsonValue>) -> bool {
        match name {
            "darkMode" => {
                self.theme.set_dark_mode(value.and_then(JsonValue::as_bool).unwrap_or(false));
            }
            "canvasBg" => {
                let fallback = if self.theme.dark_mode { DEFAULT_DARK_CANVAS_BG } else { DEFAULT_LIGHT_CANVAS_BG };
                self.theme.custom_canvas_bg = value.is_some();
                self.theme.canvas_bg = value.map_or(fallback, |v| parse_color_rgba(v, fallback));
            }
            "cardBg" => {
                let fallback = if self.theme.dark_mode { DEFAULT_DARK_CARD_BG } else { DEFAULT_LIGHT_CARD_BG };
                self.theme.custom_card_bg = value.is_some();
                self.theme.card_bg = value.map_or(fallback, |v| parse_color_rgba(v, fallback));
            }
            "borderColor" => {
                let fallback = if self.theme.dark_mode { DEFAULT_DARK_BORDER } else { DEFAULT_LIGHT_BORDER };
                self.theme.custom_border = value.is_some();
                self.theme.border = value.map_or(fallback, |v| parse_color_rgba(v, fallback));
            }
            "accentColor" => {
                self.theme.accent = value.map_or(DEFAULT_ACCENT, |v| parse_color_rgba(v, DEFAULT_ACCENT));
            }
            _ => return false,
        }
        self.push_theme();
        true
    }

    fn handle_set_scene_cmd(&mut self, args: &JsonValue) {
        if let Some(s) = args.as_str() {
            self.scene_json = s.to_owned();
            self.push_scene();
            return;
        }
        let Some(obj) = args.as_object() else {
            return;
        };
        if let Some(root) = obj.get("cacheRoot").and_then(JsonValue::as_str) {
            self.cache_root = root.to_owned();
        }
        if let Some(slug) = obj.get("slug").and_then(JsonValue::as_str) {
            self.slug = slug.to_owned();
        }
        if let Some(scene_val) = obj.get("sceneJson") {
            self.apply_scene_prop(Some(scene_val));
        } else {
            self.scene_json = serde_json::to_string(args).unwrap_or_default();
            self.push_scene();
        }
    }

    fn handle_set_camera_cmd(&mut self, args: &JsonValue) {
        let Some(obj) = args.as_object() else {
            return;
        };
        if let Some(v) = obj.get("panX").and_then(JsonValue::as_f64) {
            self.camera.pan_x = v;
        }
        if let Some(v) = obj.get("panY").and_then(JsonValue::as_f64) {
            self.camera.pan_y = v;
        }
        if let Some(v) = obj.get("zoom").and_then(JsonValue::as_f64) {
            self.camera.zoom = v;
        }
        if let Some(v) = obj.get("worldOriginX").and_then(JsonValue::as_f64) {
            self.camera.world_origin_x = v;
        }
        if let Some(v) = obj.get("worldOriginY").and_then(JsonValue::as_f64) {
            self.camera.world_origin_y = v;
        }
        self.push_camera();
    }

    fn emit_perf_stats(&self) {
        let mut stats = MetalPerfStats::default();
        // SAFETY: `self.raw` is valid and `stats` is initialized C-layout memory.
        unsafe { metal_canvas_get_perf_stats(self.raw, &mut stats) };
        self.ctx.emit(
            "perfStats",
            serde_json::json!({
                "active": stats.active,
                "framesPresented": stats.frames_presented,
                "drawCalls": stats.draw_calls,
                "visibleFrames": stats.visible_frames,
                "visibleTiles": stats.visible_tiles,
                "tileHits": stats.tile_hits,
                "tileMisses": stats.tile_misses,
                "vramBytes": stats.vram_bytes,
                "gpuMsLast": stats.gpu_ms_last,
                "gpuMsP50": stats.gpu_ms_p50,
                "gpuMsP95": stats.gpu_ms_p95,
                "presentedP50Ms": stats.presented_dt_p50_ms,
                "presentedP95Ms": stats.presented_dt_p95_ms,
                "presentedMaxMs": stats.presented_dt_max_ms,
                "lastPresentedSec": stats.last_presented_sec,
            }),
        );
    }
}

#[cfg(target_os = "macos")]
impl Drop for MetalCanvasHost {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            // SAFETY: Transfers and releases the +1 ownership from `metal_canvas_create`.
            unsafe { metal_canvas_destroy(self.raw) };
            self.raw = std::ptr::null_mut();
        }
    }
}

#[cfg(target_os = "macos")]
impl NativeComponent for MetalCanvasHost {
    fn view(&self) -> Retained<NSView> {
        self.view.clone()
    }

    fn set_animated_number(&mut self, name: &str, value: f64) {
        if !value.is_finite() {
            return;
        }
        match name {
            "panX" => self.camera.pan_x = value,
            "panY" => self.camera.pan_y = value,
            "zoom" => self.camera.zoom = value,
            "worldOriginX" => self.camera.world_origin_x = value,
            "worldOriginY" => self.camera.world_origin_y = value,
            _ => return,
        }
        self.push_camera();
    }

    fn set_animated_color(&mut self, name: &str, argb: u32) {
        let rgba = argb_to_rgba(argb);
        match name {
            "canvasBg" => {
                self.theme.custom_canvas_bg = true;
                self.theme.canvas_bg = rgba;
            }
            "cardBg" => {
                self.theme.custom_card_bg = true;
                self.theme.card_bg = rgba;
            }
            "borderColor" => {
                self.theme.custom_border = true;
                self.theme.border = rgba;
            }
            "accentColor" => {
                self.theme.accent = rgba;
            }
            _ => return,
        }
        self.push_theme();
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        if self.apply_theme_prop(name, value) {
            return;
        }
        match name {
            "panX" | "panY" | "zoom" | "worldOriginX" | "worldOriginY" => {
                if let Some(v) = value.and_then(JsonValue::as_f64) {
                    self.set_animated_number(name, v);
                }
            }
            "active" => {
                let active = value.and_then(JsonValue::as_bool).unwrap_or(true);
                // SAFETY: `self.raw` is a live `MetalCanvasView`.
                unsafe { metal_canvas_set_active(self.raw, active) };
            }
            "presentsWithTransaction" => {
                let enabled = value.and_then(JsonValue::as_bool).unwrap_or(true);
                // SAFETY: `self.raw` is a live `MetalCanvasView`.
                unsafe { metal_canvas_set_presents_with_transaction(self.raw, enabled) };
            }
            "cacheRoot" => {
                self.cache_root = value
                    .and_then(JsonValue::as_str)
                    .unwrap_or_default()
                    .to_owned();
                if !self.scene_json.is_empty() {
                    self.push_scene();
                }
            }
            "slug" => {
                self.slug = value
                    .and_then(JsonValue::as_str)
                    .unwrap_or_default()
                    .to_owned();
                if !self.scene_json.is_empty() {
                    self.push_scene();
                }
            }
            "hostTestId" => {
                self.host_test_id = value
                    .and_then(JsonValue::as_str)
                    .unwrap_or_default()
                    .to_owned();
                self.attach_host();
            }
            "viewportWidth" => {
                if let Some(v) = value.and_then(JsonValue::as_f64) {
                    if v.is_finite() && v >= 0.0 {
                        self.viewport_w = v;
                        self.sync_component_size();
                    }
                }
            }
            "viewportHeight" => {
                if let Some(v) = value.and_then(JsonValue::as_f64) {
                    if v.is_finite() && v >= 0.0 {
                        self.viewport_h = v;
                        self.sync_component_size();
                    }
                }
            }
            "sceneJson" => self.apply_scene_prop(value),
            "sceneStateJson" => self.apply_scene_state_prop(value),
            _ => {}
        }
    }

    fn command(&mut self, name: &str, args: &JsonValue) {
        match name {
            "setScene" => self.handle_set_scene_cmd(args),
            "setCamera" => self.handle_set_camera_cmd(args),
            "invalidateKey" => {
                let key = args
                    .as_str()
                    .or_else(|| args.get("key").and_then(JsonValue::as_str))
                    .unwrap_or_default();
                if let Ok(c_key) = CString::new(key) {
                    // SAFETY: `self.raw` and `c_key` are valid for the call duration.
                    unsafe { metal_canvas_invalidate_key(self.raw, c_key.as_ptr()) };
                }
            }
            "getPerfStats" => self.emit_perf_stats(),
            "resetPerfWindow" => {
                // SAFETY: `self.raw` is a live `MetalCanvasView`.
                unsafe { metal_canvas_reset_perf_window(self.raw) };
            }
            _ => {}
        }
    }
}

/// Registers the native macOS Metal canvas component under `"lane/canvas"`.
#[cfg(target_os = "macos")]
pub fn register(components: &Components) {
    components.register("lane/canvas", Rc::new(|ctx| Box::new(MetalCanvasHost::new(ctx))));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_rgb_and_argb_colors_into_rgba() {
        assert_eq!(parse_color_rgba(&serde_json::json!("#2563EB"), 0), 0x2563_EBFF);
        assert_eq!(parse_color_rgba(&serde_json::json!("#2563EB80"), 0), 0x2563_EB80);
        assert_eq!(parse_color_rgba(&serde_json::json!("#abc"), 0), 0xAABB_CCFF);
        assert_eq!(parse_color_rgba(&serde_json::json!("rgb(16, 32, 48)"), 0), 0x1020_30FF);
        assert_eq!(parse_color_rgba(&serde_json::json!("rgba(255, 0, 128, 0.5)"), 0), 0xFF00_8080);
        assert_eq!(parse_color_rgba(&serde_json::json!(0x1122_3344u64), 0), 0x1122_3344);
        assert_eq!(parse_color_rgba(&serde_json::json!("invalid"), 0xDEAD_BEEF), 0xDEAD_BEEF);
        assert_eq!(argb_to_rgba(0x8012_3456), 0x1234_5680);
    }
}
