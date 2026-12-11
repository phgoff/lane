#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Bitmask flags for MetalFrameQuad.flags
enum {
    METAL_FRAME_SELECTED     = 1u << 0,
    METAL_FRAME_HOVERED      = 1u << 1,
    METAL_FRAME_WORKING      = 1u << 2,
    METAL_FRAME_DARK_MODE    = 1u << 3,
    METAL_FRAME_LIVE_COVERED = 1u << 4,
    METAL_FRAME_IS_REFERENCE = 1u << 5,
    METAL_FRAME_IS_RACE      = 1u << 6,
    METAL_FRAME_MARQUEE_BOX  = 1u << 7,
};

typedef struct MetalFrameQuad {
    uint64_t frame_hash;
    float x;
    float y;
    float w;
    float h;
    float radius;
    uint32_t bg_rgba;
    uint32_t border_rgba;
    uint32_t flags;
    int32_t overview_slice; // -1 if not uploaded yet
    float uv_x;
    float uv_y;
    float uv_w;
    float uv_h;
    int32_t tile_start;
    int32_t tile_count;
} MetalFrameQuad;

typedef struct MetalTileQuad {
    float x;
    float y;
    float w;
    float h;
    float uv_x;
    float uv_y;
    float uv_w;
    float uv_h;
    int32_t pool_id;
    int32_t slice_index;
} MetalTileQuad;

typedef struct MetalTileKey {
    uint64_t key_hash;
    int32_t tile_index; // -2 = 512px overview, -1 = 128px overview, >= 0 = Retina strip index
    int32_t pool_id;    // 0 = overviewPool, 1 = detailPool
} MetalTileKey;

typedef struct MetalCamera {
    double pan_x;
    double pan_y;
    double zoom;
    double world_origin_x;
    double world_origin_y;
} MetalCamera;

typedef struct MetalPerfStats {
    uint64_t frames_presented;
    uint64_t draw_calls;
    uint32_t visible_frames;
    uint32_t visible_tiles;
    uint64_t tile_hits;
    uint64_t tile_misses;
    uint64_t vram_bytes;
    double gpu_ms_last;
    double gpu_ms_p50;
    double gpu_ms_p95;
    double presented_dt_p50_ms;
    double presented_dt_p95_ms;
    double presented_dt_max_ms;
    double last_presented_sec;
    bool active;
} MetalPerfStats;

// Core lifecycle & rendering API (called from Rust canvas_host.rs)
void *metal_canvas_create(void);
void *metal_canvas_create_anchor(void);
void metal_canvas_attach_host(void *view, const char *host_test_id_utf8);
void metal_canvas_set_camera(
    void *view,
    double pan_x,
    double pan_y,
    double zoom,
    double world_origin_x,
    double world_origin_y
);
void metal_canvas_set_scene_json(
    void *view,
    const char *json_utf8,
    const char *cache_root_utf8,
    const char *slug_utf8
);
void metal_canvas_set_scene_state_json(
    void *view,
    const char *state_json_utf8
);
void metal_canvas_set_theme(
    void *view,
    bool dark_mode,
    uint32_t canvas_bg_rgba,
    uint32_t card_bg_rgba,
    uint32_t border_rgba,
    uint32_t accent_rgba
);
void metal_canvas_set_active(void *view, bool active);
void metal_canvas_invalidate_key(void *view, const char *snapshot_key_utf8);
void metal_canvas_get_perf_stats(void *view, MetalPerfStats *out_stats);
void metal_canvas_destroy(void *view);

// Coordination helpers for CanvasPerfProbe & VectorStage
void *metal_canvas_active_view(void);
bool metal_canvas_has_active_view(void);
void metal_canvas_invalidate_active_key(const char *snapshot_key_utf8);
void metal_canvas_notify_active_key(const char *snapshot_key_utf8);
void metal_canvas_set_active_marquee(bool active, double x, double y, double w, double h);
void metal_canvas_reset_perf_window(void *view);
void metal_canvas_set_presents_with_transaction(void *view, bool enabled);

// Lock-free / unfair-lock cached Quartz viewport rect table for zero-DFS cursor_in_view
void metal_canvas_register_viewport_rect(
    const char *test_id_utf8,
    double quartz_x,
    double quartz_y,
    double width,
    double height,
    bool visible
);
// Returns: 1 = cache hit & cursor inside (*out_x, *out_y written),
//          0 = cache hit & cursor outside (or view hidden),
//         -1 = cache miss (not registered yet or stale).
int metal_canvas_lookup_cursor_in_viewport(
    const char *test_id_utf8,
    double *out_x,
    double *out_y,
    double max_age_sec
);

// Weak capture-pause coordination (defined weak in webview_snapshot.m, overridable by Rust)
void set_capture_paused(bool paused);
bool is_capture_paused(void);

// Env-gated helper (`LANE_TEST_DISPLAY=secondary`): centers window on screens[1] without stealing focus
void maybe_move_window_to_secondary_display(void *ns_window);

#ifdef __cplusplus
}
#endif
