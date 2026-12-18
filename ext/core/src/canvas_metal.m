#import "canvas_metal.h"
#import "native_common.h"
#import "overview_atlas.h"
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreText/CoreText.h>
#import <CoreVideo/CoreVideo.h>
#import <ImageIO/ImageIO.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <malloc/malloc.h>
#import <math.h>
#import <os/lock.h>
#import <stdatomic.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>

// Single-CAMetalLayer GPU Tiled Pyramid Compositor (`MetalCanvasView` v2) for Lane:
// - Multi-bank MTLTextureType2DArray pools (zero-copy lazy bank allocation, zero main-thread hitch):
//     Pool 0 (`overviewPool`): 128x128 BGRA8Unorm_sRGB mipmapped, up to 8 banks x 1024-2048 slices (10,000+ frames)
//     Pool 1 (`detailPool`):   512x512 BGRA8Unorm_sRGB mipmapped, up to 4 banks x 48 slices (192 slices)
// - Pass 1 (1 instanced draw): Rounded-rect artboard chrome with analytical SDF soft drop shadow,
//   crisp 1-device-pixel hairline border, and hover/selection/working accent rings.
// - Pass 2 (<= 2 instanced draws): Multi-bank mipmapped overview + 2x Retina 510px(+1px apron) pyramid
//   clipped analytically to each frame's rounded-rect SDF.
// - Pass 3 (1 instanced draw): GPU shelf-packed CoreText Metal Label Atlas + SDF status dots
//   (0 CATextLayers, 0 CATransactions, 100% frame-locked to artboards).
// - Instant mmap `overview.latlas` LZ4 parallel preload (< 15ms for 1,000+ frames).
// - Coalesced vsync-batched async decode queue + O(1) incremental `sceneStateJson` overlay.

enum {
    OVERVIEW_TEX_SIZE        = 128,
    OVERVIEW_LARGE_TEX_SIZE  = 64,   // 4x less VRAM (~89 MiB vs 358 MiB for 4K frames); hi: 512px takes over past 104px
    OVERVIEW_LARGE_THRESHOLD = 1024,
    OVERVIEW_BANK_SLICES     = 1024,
    OVERVIEW_MAX_BANKS       = 8,
    DETAIL_TEX_SIZE          = 512,
    DETAIL_CONTENT           = 510,  // 1px apron on each side for zero-seam filtering
    DETAIL_BANK_SLICES       = 16,   // ~21.3 MiB per bank (async off-main-thread alloc, <= 85 MiB across 4 banks)
    DETAIL_MAX_BANKS         = 4,
    DETAIL_CAPACITY          = DETAIL_BANK_SLICES * DETAIL_MAX_BANKS,
    MAX_TEX_BANKS         = 8,
    LABEL_ATLAS_W         = 2048,
    LABEL_ATLAS_H         = 2048,
    DEFAULT_TILE_H        = 720,
    PERF_RING_CAP         = 512,
    MAX_DECODE_INFLIGHT   = 6,
    MAX_SUBTILES_PER_JOB  = 8,
    SPATIAL_GRID_CELL     = 1024,
};

static inline NSString *stripTierTag(int32_t tier) {
    switch (tier) {
        case 0: return @"sf1";
        case 1: return @"sf2";
        case 2: return @"sf4";
        default: return @"st";
    }
}

static inline uint32_t stripTierMaxPx(int32_t tier) {
    switch (tier) {
        case 0: return DETAIL_TEX_SIZE - 1; // 511px (1:1 slot fit without 512->511 double-resample!)
        case 1: return DETAIL_CONTENT * 2;  // 1020px (2x1 slices for 2:1 strips)
        case 2: return DETAIL_CONTENT * 4;  // 2040px (4x2 slices for 2:1 strips)
        default: return 0;                     // native full resolution
    }
}

typedef struct {
    NSUInteger fStart, fCount;
    NSUInteger ovStart, ovCount;
    NSUInteger dtStart, dtCount;
} DrawBatch;

typedef struct {
    float x0, y0, x1, y1;
} ScreenBox;

static inline BOOL ensureArrayCapacity(void **buf, NSUInteger *cap, NSUInteger needed, size_t elemSize) {
    if (needed <= *cap && *buf != NULL) return YES;
    NSUInteger nextCap = (*cap > 0) ? *cap : 64;
    while (nextCap < needed) {
        if (nextCap > (NSUIntegerMax / 2)) return NO;
        nextCap *= 2;
    }
    void *grown = realloc(*buf, nextCap * elemSize);
    if (!grown) return NO;
    *buf = grown;
    *cap = nextCap;
    return YES;
}

static inline uint64_t gridCellKey(int32_t gx, int32_t gy) {
    return (((uint64_t)(uint32_t)gx) << 32) | (uint64_t)(uint32_t)gy;
}

static inline uint64_t fnv1a64(const char *str) {
    uint64_t h = 14695981039346656037ULL;
    if (!str) return h;
    for (const unsigned char *p = (const unsigned char *)str; *p; ++p) {
        h ^= (uint64_t)(*p);
        h *= 1099511628211ULL;
    }
    return h;
}

static inline float srgbToLinear(float c) {
    c = fminf(fmaxf(c, 0.0f), 1.0f);
    return (c <= 0.04045f) ? (c / 12.92f) : powf((c + 0.055f) / 1.055f, 2.4f);
}

static inline void unpackRgbaLinear(uint32_t rgba, float *r, float *g, float *b, float *a) {
    *r = srgbToLinear((float)((rgba >> 24) & 0xFFu) / 255.0f);
    *g = srgbToLinear((float)((rgba >> 16) & 0xFFu) / 255.0f);
    *b = srgbToLinear((float)((rgba >> 8)  & 0xFFu) / 255.0f);
    *a = (float)(rgba & 0xFFu) / 255.0f;
}

static inline uint32_t parseColorValue(id val, uint32_t fallback) {
    if (!val) return fallback;
    if ([val isKindOfClass:NSNumber.class]) {
        return [(NSNumber *)val unsignedIntValue];
    }
    if ([val isKindOfClass:NSString.class]) {
        NSString *s = [(NSString *)val stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if ([s hasPrefix:@"#"]) {
            NSString *hex = [s substringFromIndex:1];
            unsigned long long v = 0;
            NSScanner *sc = [NSScanner scannerWithString:hex];
            if (![sc scanHexLongLong:&v]) return fallback;
            if (hex.length == 6) {
                return (uint32_t)((v << 8) | 0xFFu);
            }
            if (hex.length == 8) {
                return (uint32_t)v;
            }
            if (hex.length == 3) {
                uint32_t r = (uint32_t)((v >> 8) & 0xFu) * 17u;
                uint32_t g = (uint32_t)((v >> 4) & 0xFu) * 17u;
                uint32_t b = (uint32_t)(v & 0xFu) * 17u;
                return (r << 24) | (g << 16) | (b << 8) | 0xFFu;
            }
        }
    }
    return fallback;
}

static int doubleCompare(const void *a, const void *b) {
    double da = *(const double *)a;
    double db = *(const double *)b;
    return (da < db) ? -1 : ((da > db) ? 1 : 0);
}

static void computePercentiles(const double *samples, uint32_t count, double *outP50, double *outP95, double *outMax) {
    if (!samples || count == 0) {
        if (outP50) *outP50 = 0.0;
        if (outP95) *outP95 = 0.0;
        if (outMax) *outMax = 0.0;
        return;
    }
    double buf[PERF_RING_CAP];
    uint32_t n = count < PERF_RING_CAP ? count : PERF_RING_CAP;
    memcpy(buf, samples, sizeof(double) * n);
    qsort(buf, n, sizeof(double), doubleCompare);
    if (outP50) *outP50 = buf[n / 2];
    if (outP95) *outP95 = buf[(uint32_t)((double)(n - 1) * 0.95)];
    if (outMax) *outMax = buf[n - 1];
}

// ============================================================================
// Fast Lock-Protected Quartz Viewport Rect Table (Zero-DFS cursor_in_view)
// ============================================================================

typedef struct {
    char testId[96];
    double qx, qy, w, h;
    double updatedSec;
    bool visible;
    bool occupied;
} ViewportRectEntry;

static os_unfair_lock gViewportRectLock = OS_UNFAIR_LOCK_INIT;
static ViewportRectEntry gViewportRects[16];

void metal_canvas_register_viewport_rect(
    const char *test_id_utf8,
    double quartz_x,
    double quartz_y,
    double width,
    double height,
    bool visible
) {
    if (!test_id_utf8 || !test_id_utf8[0]) return;
    double now = nowSec();
    os_unfair_lock_lock(&gViewportRectLock);
    int slot = -1;
    int emptySlot = -1;
    for (int i = 0; i < 16; ++i) {
        if (gViewportRects[i].occupied) {
            if (strncmp(gViewportRects[i].testId, test_id_utf8, sizeof(gViewportRects[i].testId) - 1) == 0) {
                slot = i;
                break;
            }
        } else if (emptySlot < 0) {
            emptySlot = i;
        }
    }
    if (slot < 0) slot = (emptySlot >= 0) ? emptySlot : 0;
    ViewportRectEntry *e = &gViewportRects[slot];
    strlcpy(e->testId, test_id_utf8, sizeof(e->testId));
    e->qx = quartz_x;
    e->qy = quartz_y;
    e->w = width;
    e->h = height;
    e->updatedSec = now;
    e->visible = visible;
    e->occupied = true;
    os_unfair_lock_unlock(&gViewportRectLock);
}

int metal_canvas_lookup_cursor_in_viewport(
    const char *test_id_utf8,
    double *out_x,
    double *out_y,
    double max_age_sec
) {
    if (!test_id_utf8 || !test_id_utf8[0] || !out_x || !out_y) return -1;
    ViewportRectEntry snap = {0};
    bool found = false;
    os_unfair_lock_lock(&gViewportRectLock);
    for (int i = 0; i < 16; ++i) {
        if (gViewportRects[i].occupied &&
            strncmp(gViewportRects[i].testId, test_id_utf8, sizeof(gViewportRects[i].testId) - 1) == 0) {
            snap = gViewportRects[i];
            found = true;
            break;
        }
    }
    os_unfair_lock_unlock(&gViewportRectLock);
    if (!found) return -1;
    if (max_age_sec > 0.0 && (nowSec() - snap.updatedSec) > max_age_sec) return -1;
    if (!snap.visible || snap.w <= 0.0 || snap.h <= 0.0) return 0;

    CGEventRef ev = CGEventCreate(NULL);
    if (!ev) return 0;
    CGPoint pt = CGEventGetLocation(ev);
    CFRelease(ev);

    double rx = pt.x - snap.qx;
    double ry = pt.y - snap.qy;
    if (rx < -1.0 || ry < -1.0 || rx > snap.w + 1.0 || ry > snap.h + 1.0) {
        return 0;
    }
    *out_x = fmin(fmax(0.0, rx), snap.w);
    *out_y = fmin(fmax(0.0, ry), snap.h);
    return 1;
}

static void registerViewQuartzRect(NSView *view, NSString *testId) {
    if (!view || !testId.length) return;
    NSWindow *win = view.window;
    BOOL visible = (win != nil && win.isVisible && !view.isHiddenOrHasHiddenAncestor && view.alphaValue > 0.01);
    if (!visible || view.bounds.size.width <= 0.0 || view.bounds.size.height <= 0.0) {
        metal_canvas_register_viewport_rect(testId.UTF8String, 0.0, 0.0, 0.0, 0.0, false);
        return;
    }
    NSRect rectInWin = [view convertRect:view.bounds toView:nil];
    NSRect contentRect = win.contentView ? win.contentView.bounds : NSZeroRect;
    if (!NSIntersectsRect(rectInWin, contentRect)) {
        metal_canvas_register_viewport_rect(testId.UTF8String, 0.0, 0.0, 0.0, 0.0, false);
        return;
    }
    NSRect screenRect = [win convertRectToScreen:rectInWin];
    NSScreen *primary = NSScreen.screens.firstObject;
    CGFloat primaryH = primary ? primary.frame.size.height : 0.0;
    double qx = (double)screenRect.origin.x;
    double qy = (double)(primaryH - NSMaxY(screenRect));
    metal_canvas_register_viewport_rect(
        testId.UTF8String,
        qx,
        qy,
        (double)screenRect.size.width,
        (double)screenRect.size.height,
        true
    );
}

// ============================================================================
// GPU Structs & Embedded Runtime-Compiled MSL Shaders
// ============================================================================

typedef struct {
    float viewportW;
    float viewportH;
    float backingScale;
    float zoom;
    float accentR, accentG, accentB, accentA;
    float timeSec;
    uint32_t darkMode;
    float motion;
    float _pad1;
} GpuUniforms;

typedef struct {
    float x, y, w, h;
    float bgR, bgG, bgB, bgA;
    float bdR, bdG, bdB, bdA;
    float radius;
    uint32_t flags;
    float shadowPad;
    uint32_t workingRgba;
} GpuFrameInstance;

typedef struct {
    float qx, qy, qw, qh;
    float ux, uy, uw, uh;
    float cx, cy, cw, ch;
    float clipRadius;
    uint32_t sliceIndex;
    float opacity;
    uint32_t bankIndex;
} GpuTileInstance;

typedef struct {
    float qx, qy, qw, qh;
    float ux, uy, uw, uh;
    float opacity;
    uint32_t flags; // 0 = atlas label, 1 = SDF circle dot
    float _pad0;
    float _pad1;
} GpuLabelInstance;

static NSString *const kMetalShaderSource = @""
"#include <metal_stdlib>\n"
"using namespace metal;\n"
"\n"
"constant uint FLAG_SELECTED = 1u << 0;\n"
"constant uint FLAG_HOVERED  = 1u << 1;\n"
"constant uint FLAG_WORKING  = 1u << 2;\n"
"constant uint FLAG_MARQUEE_BOX = 1u << 7;\n"
"\n"
"struct Uniforms {\n"
"    float2 viewportSize;\n"
"    float backingScale;\n"
"    float zoom;\n"
"    float4 accentLinear;\n"
"    float timeSec;\n"
"    uint darkMode;\n"
"    float motion;\n"
"    float _pad1;\n"
"};\n"
"\n"
"struct FrameInstance {\n"
"    float4 rect;\n"
"    float4 bgLinear;\n"
"    float4 borderLinear;\n"
"    float radius;\n"
"    uint flags;\n"
"    float shadowPad;\n"
"    uint workingRgba;\n"
"};\n"
"\n"
"struct TileInstance {\n"
"    float4 quadRect;\n"
"    float4 uvRect;\n"
"    float4 clipRect;\n"
"    float clipRadius;\n"
"    uint sliceIndex;\n"
"    float opacity;\n"
"    uint bankIndex;\n"
"};\n"
"\n"
"struct LabelInstance {\n"
"    float4 quadRect;\n"
"    float4 uvOrColor;\n"
"    float opacity;\n"
"    uint flags;\n"
"    float2 _pad;\n"
"};\n"
"\n"
"struct FrameVSOut {\n"
"    float4 position [[position]];\n"
"    float2 localPos;\n"
"    float2 halfSize;\n"
"    float4 bgLinear;\n"
"    float4 borderLinear;\n"
"    float radius;\n"
"    float shadowPad;\n"
"    uint flags [[flat]];\n"
"    uint workingRgba [[flat]];\n"
"};\n"
"\n"
"struct TileVSOut {\n"
"    float4 position [[position]];\n"
"    float2 uv;\n"
"    float2 screenPos;\n"
"    float4 clipRect [[flat]];\n"
"    float clipRadius [[flat]];\n"
"    uint sliceIndex [[flat]];\n"
"    float opacity [[flat]];\n"
"    uint bankIndex [[flat]];\n"
"};\n"
"\n"
"struct LabelVSOut {\n"
"    float4 position [[position]];\n"
"    float2 uv;\n"
"    float2 localPt;\n"
"    float4 uvOrColor [[flat]];\n"
"    float opacity [[flat]];\n"
"    uint flags [[flat]];\n"
"};\n"
"\n"
"static inline float sdRoundedBox(float2 p, float2 b, float r) {\n"
"    float cr = clamp(r, 0.0, min(b.x, b.y));\n"
"    float2 q = abs(p) - b + float2(cr);\n"
"    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - cr;\n"
"}\n"
"\n"
"static inline float2 screenToNdc(float2 screenPos, float2 vpSize) {\n"
"    float2 uv = screenPos / max(vpSize, float2(1.0));\n"
"    return float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);\n"
"}\n"
"\n"
"static inline float4 premulOver(float4 src, float4 dst) {\n"
"    return src + dst * (1.0 - src.a);\n"
"}\n"
"\n"
"static inline float3 srgb3ToLinear(float3 c) {\n"
"    float3 cl = clamp(c, float3(0.0), float3(1.0));\n"
"    return select(pow((cl + 0.055) / 1.055, float3(2.4)), cl / 12.92, cl <= 0.04045);\n"
"}\n"
"\n"
"static inline float4 unpackRgbaLinearShader(uint rgba) {\n"
"    float3 srgb = float3(\n"
"        float((rgba >> 24) & 0xFFu) / 255.0,\n"
"        float((rgba >> 16) & 0xFFu) / 255.0,\n"
"        float((rgba >> 8)  & 0xFFu) / 255.0\n"
"    );\n"
"    return float4(srgb3ToLinear(srgb), float(rgba & 0xFFu) / 255.0);\n"
"}\n"
"\n"
"vertex FrameVSOut vs_frame_chrome(\n"
"    uint vid [[vertex_id]],\n"
"    uint iid [[instance_id]],\n"
"    constant Uniforms &u [[buffer(0)]],\n"
"    const device FrameInstance *instances [[buffer(1)]]\n"
") {\n"
"    const device FrameInstance &inst = instances[iid];\n"
"    float2 corner = float2(float(vid & 1u), float((vid >> 1u) & 1u));\n"
"    float pad = inst.shadowPad;\n"
"    float2 minPt = inst.rect.xy - float2(pad);\n"
"    float2 maxPt = inst.rect.xy + inst.rect.zw + float2(pad);\n"
"    float2 screenPos = mix(minPt, maxPt, corner);\n"
"    float2 center = inst.rect.xy + inst.rect.zw * 0.5;\n"
"\n"
"    FrameVSOut out;\n"
"    out.position = float4(screenToNdc(screenPos, u.viewportSize), 0.0, 1.0);\n"
"    out.localPos = screenPos - center;\n"
"    out.halfSize = inst.rect.zw * 0.5;\n"
"    out.bgLinear = inst.bgLinear;\n"
"    out.borderLinear = inst.borderLinear;\n"
"    out.radius = inst.radius;\n"
"    out.shadowPad = pad;\n"
"    out.flags = inst.flags;\n"
"    out.workingRgba = inst.workingRgba;\n"
"    return out;\n"
"}\n"
"\n"
"fragment float4 fs_frame_chrome(\n"
"    FrameVSOut in [[stage_in]],\n"
"    constant Uniforms &u [[buffer(0)]]\n"
") {\n"
"    float scale = max(1.0, u.backingScale);\n"
"    float px = 1.0 / scale;\n"
"    float d = sdRoundedBox(in.localPos, in.halfSize, in.radius);\n"
"\n"
"    float4 outCol = float4(0.0);\n"
"\n"
"    // Live GPU marquee selection rectangle (1pt inset accent border + 12% accent fill, zero drop shadow)\n"
"    if ((in.flags & FLAG_MARQUEE_BOX) != 0u) {\n"
"        float fillCov = clamp(0.5 - d * scale, 0.0, 1.0);\n"
"        if (fillCov > 0.001) {\n"
"            float fa = u.accentLinear.a * 0.12 * fillCov;\n"
"            outCol = float4(u.accentLinear.rgb * fa, fa);\n"
"        }\n"
"        float borderHalf = 0.5;\n"
"        float borderD = abs(d + borderHalf) - borderHalf;\n"
"        float borderCov = clamp(0.5 - borderD * scale, 0.0, 1.0);\n"
"        if (borderCov > 0.001) {\n"
"            float ba = u.accentLinear.a * borderCov;\n"
"            outCol = premulOver(float4(u.accentLinear.rgb * ba, ba), outCol);\n"
"        }\n"
"        if (outCol.a <= 0.001) discard_fragment();\n"
"        return outCol;\n"
"    }\n"
"\n"
"    // Soft analytical drop shadow outside the card\n"
"    if (in.shadowPad > 3.5 && d > -px) {\n"
"        float2 shOff = float2(0.0, clamp(3.0 * u.zoom, 0.5, 5.5));\n"
"        float sd = max(0.0, sdRoundedBox(in.localPos - shOff, in.halfSize, in.radius));\n"
"        float sigma = max(1.6, in.shadowPad * 0.32);\n"
"        float shStrength = (u.darkMode != 0u) ? 0.34 : 0.13;\n"
"        float shAlpha = exp(-(sd * sd) / (2.0 * sigma * sigma)) * shStrength;\n"
"        if (shAlpha > 0.001) {\n"
"            outCol = float4(0.0, 0.0, 0.0, shAlpha);\n"
"        }\n"
"    }\n"
"\n"
"    // Card fill\n"
"    float fillCov = clamp(0.5 - d * scale, 0.0, 1.0);\n"
"    if (fillCov > 0.001) {\n"
"        float fa = in.bgLinear.a * fillCov;\n"
"        outCol = premulOver(float4(in.bgLinear.rgb * fa, fa), outCol);\n"
"    }\n"
"\n"
"    // Crisp 1-device-pixel straddling hairline border\n"
"    float borderHalf = 0.5 * px;\n"
"    float borderD = abs(d) - borderHalf;\n"
"    float borderCov = clamp(0.5 - borderD * scale, 0.0, 1.0);\n"
"    if (borderCov > 0.001) {\n"
"        float ba = in.borderLinear.a * borderCov;\n"
"        outCol = premulOver(float4(in.borderLinear.rgb * ba, ba), outCol);\n"
"    }\n"
"\n"
"    // Working perimeter beam (single instanced pass: zero extra CAMetalLayers or full-viewport overdraw)\n"
"    if ((in.flags & FLAG_WORKING) != 0u) {\n"
"        if (d >= -0.4 && d <= 8.5) {\n"
"            float2 rel = in.localPos;\n"
"            float2 hs = max(in.halfSize, float2(1.0));\n"
"            float2 clamped = clamp(rel, -hs, hs);\n"
"            float perim = max(4.0 * (hs.x + hs.y), 1.0);\n"
"            float ex = abs(rel.x) - hs.x;\n"
"            float ey = abs(rel.y) - hs.y;\n"
"            float distAlong = 0.0;\n"
"            if (ey >= ex) {\n"
"                distAlong = (rel.y < 0.0)\n"
"                    ? (clamped.x + hs.x)\n"
"                    : (2.0 * hs.x + 2.0 * hs.y + (hs.x - clamped.x));\n"
"            } else {\n"
"                distAlong = (rel.x >= 0.0)\n"
"                    ? (2.0 * hs.x + (clamped.y + hs.y))\n"
"                    : (4.0 * hs.x + 2.0 * hs.y + (hs.y - clamped.y));\n"
"            }\n"
"            float basePhase = distAlong / perim - u.timeSec * 0.36;\n"
"            float primaryU = fract(basePhase);\n"
"            float echoU = fract(basePhase + 0.5);\n"
"            float primaryArc = smoothstep(0.32, 0.93, primaryU) * (1.0 - smoothstep(0.955, 1.0, primaryU));\n"
"            float primaryHead = smoothstep(0.82, 0.945, primaryU) * (1.0 - smoothstep(0.96, 1.0, primaryU));\n"
"            float echoArc = smoothstep(0.46, 0.93, echoU) * (1.0 - smoothstep(0.96, 1.0, echoU)) * 0.58;\n"
"            float echoHead = smoothstep(0.84, 0.945, echoU) * (1.0 - smoothstep(0.96, 1.0, echoU)) * 0.45;\n"
"            float motion = u.motion;\n"
"            float dark = (u.darkMode != 0u) ? 1.0 : 0.0;\n"
"            float beam = mix(0.48, clamp(primaryArc + echoArc, 0.0, 1.0), motion);\n"
"            float head = clamp(primaryHead + echoHead, 0.0, 1.0) * motion;\n"
"            float tailMix = clamp((primaryArc - primaryHead) + (echoArc - echoHead) * 0.7, 0.0, 1.0) * motion;\n"
"            float stroke = smoothstep(-0.35, 0.15, d) * (1.0 - smoothstep(1.65, 2.35, d));\n"
"            float outerGlow = exp(-pow(max(d - 0.85, 0.0) / 2.7, 2.0)) * smoothstep(-0.2, 0.25, d) * (1.0 - smoothstep(6.2, 8.2, d));\n"
"            float baseAlpha = mix(0.34, 0.38, dark);\n"
"            float peakBoost = mix(0.64, 0.62, dark);\n"
"            float strokeAlpha = stroke * (baseAlpha + beam * peakBoost);\n"
"            float glowStrength = mix(0.28, 0.42, dark);\n"
"            float glowAlpha = outerGlow * (0.06 + beam * glowStrength + head * 0.18);\n"
"            float4 inkLin = (in.workingRgba != 0u) ? unpackRgbaLinearShader(in.workingRgba) : u.accentLinear;\n"
"            float ba = clamp(max(strokeAlpha, glowAlpha), 0.0, 0.98) * inkLin.a;\n"
"            if (ba > 0.001) {\n"
"                float3 tailCol = mix(inkLin.rgb, srgb3ToLinear(float3(0.35, 0.33, 0.95)), mix(0.34, 0.28, dark));\n"
"                float3 lightHead = mix(inkLin.rgb, srgb3ToLinear(float3(0.08, 0.30, 0.96)), 0.58);\n"
"                float3 darkHead = mix(inkLin.rgb, srgb3ToLinear(float3(0.84, 0.95, 1.0)), 0.64);\n"
"                float3 headCol = mix(lightHead, darkHead, dark);\n"
"                float3 col = mix(mix(inkLin.rgb, tailCol, tailMix * 0.55), headCol, head);\n"
"                outCol = premulOver(float4(col * ba, ba), outCol);\n"
"            }\n"
"        }\n"
"    } else if ((in.flags & (FLAG_SELECTED | FLAG_HOVERED)) != 0u) {\n"
"        // Selection / Hover outer accent ring\n"
"        float ringW = (in.flags & FLAG_SELECTED) ? max(1.5, 2.0 * px) : max(1.0, 1.5 * px);\n"
"        float ringD = abs(d - 0.5 * ringW) - 0.5 * ringW;\n"
"        float ringCov = clamp(0.5 - ringD * scale, 0.0, 1.0);\n"
"        if (ringCov > 0.001) {\n"
"            float ringAlpha = u.accentLinear.a;\n"
"            if ((in.flags & FLAG_SELECTED) == 0u) {\n"
"                ringAlpha *= 0.65;\n"
"            }\n"
"            float ra = ringAlpha * ringCov;\n"
"            outCol = premulOver(float4(u.accentLinear.rgb * ra, ra), outCol);\n"
"        }\n"
"    }\n"
"\n"
"    if (outCol.a <= 0.001) discard_fragment();\n"
"    return outCol;\n"
"}\n"
"\n"
"vertex TileVSOut vs_tile_quad(\n"
"    uint vid [[vertex_id]],\n"
"    uint iid [[instance_id]],\n"
"    constant Uniforms &u [[buffer(0)]],\n"
"    const device TileInstance *instances [[buffer(1)]]\n"
") {\n"
"    const device TileInstance &inst = instances[iid];\n"
"    float2 corner = float2(float(vid & 1u), float((vid >> 1u) & 1u));\n"
"    float2 screenPos = inst.quadRect.xy + corner * inst.quadRect.zw;\n"
"\n"
"    TileVSOut out;\n"
"    out.position = float4(screenToNdc(screenPos, u.viewportSize), 0.0, 1.0);\n"
"    out.uv = inst.uvRect.xy + corner * inst.uvRect.zw;\n"
"    out.screenPos = screenPos;\n"
"    out.clipRect = inst.clipRect;\n"
"    out.clipRadius = inst.clipRadius;\n"
"    out.sliceIndex = inst.sliceIndex;\n"
"    out.opacity = inst.opacity;\n"
"    out.bankIndex = inst.bankIndex;\n"
"    return out;\n"
"}\n"
"\n"
"fragment float4 fs_tile_quad(\n"
"    TileVSOut in [[stage_in]],\n"
"    constant Uniforms &u [[buffer(0)]],\n"
"    array<texture2d_array<float>, 8> texBanks [[texture(0)]],\n"
"    sampler tileSampler [[sampler(0)]]\n"
") {\n"
"    float scale = max(1.0, u.backingScale);\n"
"    float px = 1.0 / scale;\n"
"    float2 clipCenter = in.clipRect.xy + in.clipRect.zw * 0.5;\n"
"    float2 clipHalf = max(float2(0.25), in.clipRect.zw * 0.5 - float2(0.5 * px));\n"
"    float clipR = max(0.0, in.clipRadius - 0.5 * px);\n"
"    float d = sdRoundedBox(in.screenPos - clipCenter, clipHalf, clipR);\n"
"    float clipA = clamp(0.5 - d * scale, 0.0, 1.0);\n"
"    if (clipA <= 0.001) discard_fragment();\n"
"\n"
"    // Negative LOD bias (-0.5) keeps UI typography on sharp mip 0 up to ~1.4x minification\n"
"    // before smoothly trilinear-blending into linear-sRGB mip 1 (zero blurry text haze).\n"
"    uint bank = min(in.bankIndex, 7u);\n"
"    float4 sampleCol = texBanks[bank].sample(tileSampler, in.uv, in.sliceIndex, bias(-0.5));\n"
"    float factor = clipA * in.opacity;\n"
"    float4 outCol = sampleCol * factor;\n"
"    if (outCol.a <= 0.001) discard_fragment();\n"
"    return outCol;\n"
"}\n"
"\n"
"vertex LabelVSOut vs_label_quad(\n"
"    uint vid [[vertex_id]],\n"
"    uint iid [[instance_id]],\n"
"    constant Uniforms &u [[buffer(0)]],\n"
"    const device LabelInstance *instances [[buffer(1)]]\n"
") {\n"
"    const device LabelInstance &inst = instances[iid];\n"
"    float2 corner = float2(float(vid & 1u), float((vid >> 1u) & 1u));\n"
"    float2 screenPos = inst.quadRect.xy + corner * inst.quadRect.zw;\n"
"\n"
"    LabelVSOut out;\n"
"    out.position = float4(screenToNdc(screenPos, u.viewportSize), 0.0, 1.0);\n"
"    out.uv = inst.uvOrColor.xy + corner * inst.uvOrColor.zw;\n"
"    out.localPt = (corner - float2(0.5)) * inst.quadRect.zw;\n"
"    out.uvOrColor = inst.uvOrColor;\n"
"    out.opacity = inst.opacity;\n"
"    out.flags = inst.flags;\n"
"    return out;\n"
"}\n"
"\n"
"fragment float4 fs_label_quad(\n"
"    LabelVSOut in [[stage_in]],\n"
"    constant Uniforms &u [[buffer(0)]],\n"
"    texture2d<float> labelAtlas [[texture(0)]],\n"
"    sampler labelSampler [[sampler(0)]]\n"
") {\n"
"    if (in.flags == 1u) {\n"
"        float radius = 3.0;\n"
"        float d = length(in.localPt) - radius;\n"
"        float cov = clamp(0.5 - d * max(1.0, u.backingScale), 0.0, 1.0);\n"
"        if (cov <= 0.001) discard_fragment();\n"
"        float a = in.uvOrColor.a * cov * in.opacity;\n"
"        return float4(in.uvOrColor.rgb * a, a);\n"
"    }\n"
"    float4 texCol = labelAtlas.sample(labelSampler, in.uv);\n"
"    float4 outCol = texCol * in.opacity;\n"
"    if (outCol.a <= 0.001) discard_fragment();\n"
"    return outCol;\n"
"}\n";

// ============================================================================
// Scene Data Model & Texture Pool Structures
// ============================================================================

@class SceneLabelItem;

@interface SceneFrameItem : NSObject {
@public
    NSString *frameId;
    NSString *ownerFrameId;
    uint64_t frameHash;
    NSString *snapshotKey;
    NSString *overviewPath;
    NSString *ovPoolKey;
    NSString *hiPoolKey;
    SceneLabelItem *attachedLabel;
    NSArray<NSString *> *tilePaths;
    double x, y, w, h;
    double radius;
    int32_t tileHeight;
    int32_t tileCount;
    uint32_t zOrder;
    uint32_t seqOrder;
    uint32_t bgRgba;
    uint32_t borderRgba;
    uint32_t workingRgba;
    uint32_t flags;
    uint64_t lastVisitedSeq;
    BOOL useWorldCoords;
    BOOL hasCustomBg;
    BOOL hasCustomBorder;
    BOOL receivesSelection;
    BOOL hiddenByDrag;
}
@end
@implementation SceneFrameItem
@end

@interface SceneLabelItem : NSObject {
@public
    NSString *labelId;
    NSString *text;
    NSString *badgeText;
    NSString *secondaryText;
    NSAttributedString *attributed;
    NSString *contentKey;
    NSString *cachedAtlasKey;
    double cachedTargetW;
    uint32_t cachedWantRgba;
    double x, y, w;
    double insetX;
    double yOffset;
    double topPad;
    double fadeStart;
    double fadeSpan;
    double trailingFadeStart;
    double trailingReserve;
    CGFloat naturalWidth;
    uint32_t textRgba;
    uint32_t badgeRgba;
    uint32_t secondaryRgba;
    uint32_t dotRgba;
    BOOL accent;
    BOOL baseAccent;
    BOOL primaryBold;
    BOOL secondarySmall;
    BOOL forceOpaque;
    BOOL isPageFrameLabel;
    BOOL hiddenByDrag;
    BOOL hiddenByRename;
}
@end
@implementation SceneLabelItem
@end

typedef struct {
    float uvX, uvY, uvW, uvH;
    float drawW, drawH;
} LabelAtlasEntry;

@interface LabelAtlasEntryBox : NSObject {
@public
    LabelAtlasEntry entry;
}
@end
@implementation LabelAtlasEntryBox
@end

@interface MetalLabelAtlas : NSObject
@property (nonatomic, readonly) id<MTLTexture> texture;
@property (nonatomic, readonly) uint64_t vramBytes;
- (instancetype)initWithDevice:(id<MTLDevice>)device;
- (void)resetForScale:(CGFloat)scale;
- (BOOL)lookupOrRasterizeKey:(NSString *)cacheKey
                        text:(NSString *)text
                  attributed:(NSAttributedString * _Nullable)attributed
                    textRgba:(uint32_t)textRgba
                     targetW:(CGFloat)targetW
                     heightH:(CGFloat)heightH
                backingScale:(CGFloat)backingScale
                 allowRaster:(BOOL)allowRaster
                    canReset:(BOOL)canReset
                    outEntry:(LabelAtlasEntry *)outEntry
                didRasterize:(BOOL *)outDidRaster
                   atlasFull:(BOOL *)outAtlasFull;
@end

@implementation MetalLabelAtlas {
    id<MTLDevice> _device;
    id<MTLTexture> _texture;
    CGFloat _scale;
    uint32_t _curX;
    uint32_t _curY;
    uint32_t _rowH;
    NSMutableDictionary<NSString *, LabelAtlasEntryBox *> *_entries;
    NSMutableData *_scratchBuf;
}

- (instancetype)initWithDevice:(id<MTLDevice>)device {
    if ((self = [super init])) {
        _device = device;
        _scale = 2.0;
        _entries = [NSMutableDictionary dictionaryWithCapacity:256];
    }
    return self;
}

- (id<MTLTexture>)ensureTexture {
    if (_texture || !_device) return _texture;
    MTLTextureDescriptor *desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm_sRGB
                                                                                    width:LABEL_ATLAS_W
                                                                                   height:LABEL_ATLAS_H
                                                                                mipmapped:NO];
    desc.usage = MTLTextureUsageShaderRead;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    desc.storageMode = _device.hasUnifiedMemory ? MTLStorageModeShared : MTLStorageModeManaged;
#pragma clang diagnostic pop
    _texture = [_device newTextureWithDescriptor:desc];
    return _texture;
}

- (uint64_t)vramBytes {
    return _texture ? ((uint64_t)LABEL_ATLAS_W * (uint64_t)LABEL_ATLAS_H * 4ULL) : 0ULL;
}

- (void)resetForScale:(CGFloat)scale {
    _scale = fmax(1.0, scale);
    _curX = 1;
    _curY = 1;
    _rowH = 0;
    [_entries removeAllObjects];
    // Allocate a fresh zeroed texture so in-flight triple-buffered GPU command buffers
    // keep sampling the previous texture via ARC with zero hazard or gutter bleed.
    _texture = nil;
}

- (BOOL)lookupOrRasterizeKey:(NSString *)cacheKey
                        text:(NSString *)text
                  attributed:(NSAttributedString * _Nullable)attributed
                    textRgba:(uint32_t)textRgba
                     targetW:(CGFloat)targetW
                     heightH:(CGFloat)heightH
                backingScale:(CGFloat)backingScale
                 allowRaster:(BOOL)allowRaster
                    canReset:(BOOL)canReset
                    outEntry:(LabelAtlasEntry *)outEntry
                didRasterize:(BOOL *)outDidRaster
                   atlasFull:(BOOL *)outAtlasFull {
    if (outDidRaster) *outDidRaster = NO;
    if (outAtlasFull) *outAtlasFull = NO;
    if (!cacheKey.length || targetW < 4.0 || heightH < 4.0) return NO;
    if (fabs(_scale - backingScale) > 0.05) {
        if (!canReset) return NO;
        [self resetForScale:backingScale];
    }
    LabelAtlasEntryBox *hit = _entries[cacheKey];
    if (hit) {
        if (outEntry) *outEntry = hit->entry;
        return YES;
    }
    if (!allowRaster) return NO;

    id<MTLTexture> tex = [self ensureTexture];
    if (!tex) return NO;

    uint32_t pxW = (uint32_t)fmin((double)(LABEL_ATLAS_W - 2), ceil(targetW * backingScale));
    uint32_t pxH = (uint32_t)fmin((double)(LABEL_ATLAS_H - 2), ceil(heightH * backingScale));
    if (pxW < 2 || pxH < 2) return NO;

    if (_curX + pxW + 2 > LABEL_ATLAS_W) {
        _curX = 1;
        _curY += _rowH + 2;
        _rowH = 0;
    }
    if (_curY + pxH + 2 > LABEL_ATLAS_H) {
        if (!canReset) {
            if (outAtlasFull) *outAtlasFull = YES;
            return NO;
        }
        [self resetForScale:backingScale];
        tex = [self ensureTexture];
        if (!tex) return NO;
    }

    size_t bpr = (size_t)pxW * 4;
    size_t needed = bpr * (size_t)pxH;
    if (!_scratchBuf || _scratchBuf.length < needed) {
        _scratchBuf = [NSMutableData dataWithLength:MAX(needed, (size_t)65536)];
    }
    if (!_scratchBuf) return NO;
    memset(_scratchBuf.mutableBytes, 0, needed);

    static CGColorSpaceRef sLabelSrgb = NULL;
    static dispatch_once_t sCsOnce;
    dispatch_once(&sCsOnce, ^{ sLabelSrgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB); });

    CGContextRef ctx = CGBitmapContextCreate(
        _scratchBuf.mutableBytes,
        pxW,
        pxH,
        8,
        bpr,
        sLabelSrgb,
        kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst
    );
    if (!ctx) return NO;

    CGContextSetAllowsAntialiasing(ctx, true);
    CGContextSetShouldAntialias(ctx, true);
    CGContextSetAllowsFontSmoothing(ctx, false);
    CGContextSetShouldSmoothFonts(ctx, false);
    CGContextSetAllowsFontSubpixelPositioning(ctx, true);
    CGContextSetShouldSubpixelPositionFonts(ctx, true);
    CGContextSetAllowsFontSubpixelQuantization(ctx, true);
    CGContextSetShouldSubpixelQuantizeFonts(ctx, true);
    CGContextScaleCTM(ctx, backingScale, backingScale);

    NSAttributedString *attrStr = attributed;
    if (!attrStr) {
        CGFloat r = (CGFloat)((textRgba >> 24) & 0xFFu) / 255.0;
        CGFloat g = (CGFloat)((textRgba >> 16) & 0xFFu) / 255.0;
        CGFloat b = (CGFloat)((textRgba >> 8) & 0xFFu) / 255.0;
        CGFloat a = (CGFloat)(textRgba & 0xFFu) / 255.0;
        NSDictionary *attrs = @{
            NSFontAttributeName: [NSFont systemFontOfSize:13.0 weight:NSFontWeightRegular],
            NSForegroundColorAttributeName: [NSColor colorWithSRGBRed:r green:g blue:b alpha:a],
        };
        attrStr = [[NSAttributedString alloc] initWithString:(text ?: @"") attributes:attrs];
    }

    CTLineRef rawLine = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)attrStr);
    CTLineRef drawLine = rawLine;
    if (rawLine) {
        double lineW = CTLineGetTypographicBounds(rawLine, NULL, NULL, NULL);
        if (lineW > targetW + 0.5 && attrStr.length > 0) {
            NSDictionary *tokAttrs = [attrStr attributesAtIndex:0 effectiveRange:NULL];
            NSAttributedString *tokStr = [[NSAttributedString alloc] initWithString:@"…" attributes:tokAttrs];
            CTLineRef tokLine = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)tokStr);
            if (tokLine) {
                CTLineRef trunc = CTLineCreateTruncatedLine(rawLine, targetW, kCTLineTruncationEnd, tokLine);
                CFRelease(tokLine);
                if (trunc) drawLine = trunc;
            }
        }
        CGContextSetTextMatrix(ctx, CGAffineTransformIdentity);
        CGContextSetTextPosition(ctx, 0.0, 4.0);
        CTLineDraw(drawLine, ctx);
        if (drawLine != rawLine) CFRelease(drawLine);
        CFRelease(rawLine);
    }
    CGContextRelease(ctx);

    uint32_t ax = _curX;
    uint32_t ay = _curY;
    [tex replaceRegion:MTLRegionMake2D(ax, ay, pxW, pxH)
           mipmapLevel:0
             withBytes:_scratchBuf.bytes
           bytesPerRow:bpr];

    _curX += pxW + 2;
    if (pxH > _rowH) _rowH = pxH;

    LabelAtlasEntry e;
    e.uvX = (float)ax / (float)LABEL_ATLAS_W;
    e.uvY = (float)ay / (float)LABEL_ATLAS_H;
    e.uvW = (float)pxW / (float)LABEL_ATLAS_W;
    e.uvH = (float)pxH / (float)LABEL_ATLAS_H;
    e.drawW = (float)pxW / (float)backingScale;
    e.drawH = (float)pxH / (float)backingScale;

    LabelAtlasEntryBox *box = [LabelAtlasEntryBox new];
    box->entry = e;
    _entries[cacheKey] = box;
    if (outEntry) *outEntry = e;
    if (outDidRaster) *outDidRaster = YES;
    return YES;
}

@end

static NSFont *frameLabelFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightRegular];
    });
    return font;
}

static NSFont *frameLabelMediumFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightMedium];
    });
    return font;
}

static NSFont *frameLabelSmallFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont systemFontOfSize:11.5 weight:NSFontWeightRegular];
    });
    return font;
}

static NSFont *frameLabelSmallMediumFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont systemFontOfSize:11.5 weight:NSFontWeightMedium];
    });
    return font;
}

static NSColor *srgbNSColor(uint32_t rgba) {
    CGFloat r = (CGFloat)((rgba >> 24) & 0xFFu) / 255.0;
    CGFloat g = (CGFloat)((rgba >> 16) & 0xFFu) / 255.0;
    CGFloat b = (CGFloat)((rgba >> 8) & 0xFFu) / 255.0;
    CGFloat a = (CGFloat)(rgba & 0xFFu) / 255.0;
    return [NSColor colorWithSRGBRed:r green:g blue:b alpha:a];
}

static NSParagraphStyle *truncatingParagraphStyle(void) {
    static NSParagraphStyle *ps = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSMutableParagraphStyle *m = [[NSMutableParagraphStyle alloc] init];
        m.lineBreakMode = NSLineBreakByTruncatingTail;
        m.alignment = NSTextAlignmentLeft;
        ps = [m copy];
    });
    return ps;
}

static NSAttributedString *buildRichLabelAttributed(
    NSString *primary,
    BOOL primaryBold,
    uint32_t primaryRgba,
    NSString *badge,
    uint32_t badgeRgba,
    NSString *secondary,
    BOOL secondarySmall,
    uint32_t secondaryRgba
) {
    NSMutableAttributedString *attr = [[NSMutableAttributedString alloc] init];
    NSParagraphStyle *ps = truncatingParagraphStyle();
    NSDictionary *pAttrs = @{
        NSFontAttributeName: primaryBold ? frameLabelMediumFont() : frameLabelFont(),
        NSForegroundColorAttributeName: srgbNSColor(primaryRgba),
        NSParagraphStyleAttributeName: ps,
    };
    [attr appendAttributedString:[[NSAttributedString alloc] initWithString:primary attributes:pAttrs]];
    if (badge.length > 0) {
        NSDictionary *bAttrs = @{
            NSFontAttributeName: frameLabelSmallMediumFont(),
            NSForegroundColorAttributeName: srgbNSColor(badgeRgba),
            NSParagraphStyleAttributeName: ps,
        };
        [attr appendAttributedString:[[NSAttributedString alloc] initWithString:[NSString stringWithFormat:@"  %@", badge] attributes:bAttrs]];
    }
    if (secondary.length > 0) {
        NSDictionary *sAttrs = @{
            NSFontAttributeName: secondarySmall ? frameLabelSmallFont() : frameLabelFont(),
            NSForegroundColorAttributeName: srgbNSColor(secondaryRgba),
            NSParagraphStyleAttributeName: ps,
        };
        [attr appendAttributedString:[[NSAttributedString alloc] initWithString:[NSString stringWithFormat:@"  %@", secondary] attributes:sAttrs]];
    }
    return [attr copy];
}

static CGFloat measureLabelWidth(NSString *text) {
    if (!text.length) return 0.0;
    static NSMutableDictionary<NSString *, NSNumber *> *cache = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ cache = [NSMutableDictionary dictionaryWithCapacity:128]; });
    NSNumber *hit = cache[text];
    if (hit) return (CGFloat)hit.doubleValue;
    CGSize sz = [text sizeWithAttributes:@{NSFontAttributeName: frameLabelFont()}];
    CGFloat w = ceil(sz.width);
    if (cache.count > 1024) [cache removeAllObjects];
    cache[text] = @(w);
    return w;
}

@interface StripMeta : NSObject {
@public
    int32_t pixelW;
    int32_t pixelH;
    int32_t cols;
    int32_t rows;
    BOOL valid;
    BOOL fallbackToOverview;
}
@end
@implementation StripMeta
@end

@interface DecodedTileUpload : NSObject {
@public
    int32_t poolId;
    NSString *cacheKey;
    NSArray<NSData *> *mipLevels;
    float uvX, uvY, uvW, uvH;
    int32_t srcPixelW, srcPixelH;
}
@end
@implementation DecodedTileUpload
@end

@interface DecodeCompletionPacket : NSObject {
@public
    NSString *doneKey;
    NSString *metaKey;
    StripMeta *meta;
    NSArray<DecodedTileUpload *> *uploads;
    BOOL failed;
}
@end
@implementation DecodeCompletionPacket
@end

static void ensureSrgbMipLuts(const float **outSrgbToLin, const uint8_t **outLinToSrgb) {
    static float sSrgbToLin[256];
    static uint8_t sLinToSrgb[4096];
    static dispatch_once_t sLutOnce;
    dispatch_once(&sLutOnce, ^{
        for (int i = 0; i < 256; ++i) {
            float c = (float)i / 255.0f;
            sSrgbToLin[i] = (c <= 0.04045f) ? (c / 12.92f) : powf((c + 0.055f) / 1.055f, 2.4f);
        }
        for (int i = 0; i < 4096; ++i) {
            float l = (float)i / 4095.0f;
            float s = (l <= 0.0031308f) ? (l * 12.92f) : (1.055f * powf(l, 1.0f / 2.4f) - 0.055f);
            int q = (int)lroundf(fminf(1.0f, fmaxf(0.0f, s)) * 255.0f);
            sLinToSrgb[i] = (uint8_t)q;
        }
    });
    *outSrgbToLin = sSrgbToLin;
    *outLinToSrgb = sLinToSrgb;
}

static void downsample2xBGRA8sRGB(
    const uint8_t *src,
    uint32_t prevDim,
    uint8_t *dst,
    const float *srgbToLin,
    const uint8_t *linToSrgb
) {
    uint32_t nextDim = prevDim >> 1;
    NSUInteger srcRowBytes = (NSUInteger)prevDim * 4;
    for (uint32_t y = 0; y < nextDim; ++y) {
        const uint8_t *r0 = src + (NSUInteger)(y * 2) * srcRowBytes;
        const uint8_t *r1 = r0 + srcRowBytes;
        uint8_t *outRow = dst + (NSUInteger)y * (NSUInteger)nextDim * 4;
        for (uint32_t x = 0; x < nextDim; ++x) {
            const uint8_t *p00 = r0 + (NSUInteger)(x * 2) * 4;
            const uint8_t *p10 = p00 + 4;
            const uint8_t *p01 = r1 + (NSUInteger)(x * 2) * 4;
            const uint8_t *p11 = p01 + 4;
            float lb = 0.25f * (srgbToLin[p00[0]] + srgbToLin[p10[0]] + srgbToLin[p01[0]] + srgbToLin[p11[0]]);
            float lg = 0.25f * (srgbToLin[p00[1]] + srgbToLin[p10[1]] + srgbToLin[p01[1]] + srgbToLin[p11[1]]);
            float lr = 0.25f * (srgbToLin[p00[2]] + srgbToLin[p10[2]] + srgbToLin[p01[2]] + srgbToLin[p11[2]]);
            uint32_t a = ((uint32_t)p00[3] + (uint32_t)p10[3] + (uint32_t)p01[3] + (uint32_t)p11[3] + 2u) >> 2;
            uint8_t *o = outRow + (NSUInteger)x * 4;
            o[0] = linToSrgb[(uint32_t)(lb * 4095.0f + 0.5f)];
            o[1] = linToSrgb[(uint32_t)(lg * 4095.0f + 0.5f)];
            o[2] = linToSrgb[(uint32_t)(lr * 4095.0f + 0.5f)];
            o[3] = (uint8_t)a;
        }
    }
}

static size_t mipChainByteSize(uint32_t baseSize) {
    size_t total = 0;
    uint32_t dim = baseSize;
    while (dim >= 1) {
        total += (size_t)dim * (size_t)dim * 4;
        if (dim == 1) break;
        dim >>= 1;
    }
    return total;
}

// Builds a packed mip chain (`dstDim` down to `1`) directly into caller-owned `dstSlab`
// with zero per-tile heap allocations (supports `dstDim == srcDim` and `dstDim == srcDim / 2`).
static BOOL buildMipChainIntoSlab(
    const uint8_t *src,
    uint32_t srcDim,
    uint8_t *dstSlab,
    uint32_t dstDim
) {
    if (!src || !dstSlab || srcDim == 0 || dstDim == 0) return NO;
    const float *srgbToLin = NULL;
    const uint8_t *linToSrgb = NULL;
    ensureSrgbMipLuts(&srgbToLin, &linToSrgb);

    if (dstDim == srcDim) {
        memcpy(dstSlab, src, (size_t)dstDim * (size_t)dstDim * 4);
    } else if (dstDim * 2 == srcDim) {
        downsample2xBGRA8sRGB(src, srcDim, dstSlab, srgbToLin, linToSrgb);
    } else {
        return NO;
    }

    const uint8_t *prev = dstSlab;
    uint32_t prevDim = dstDim;
    size_t off = (size_t)dstDim * (size_t)dstDim * 4;
    while (prevDim > 1) {
        uint32_t nextDim = prevDim >> 1;
        uint8_t *next = dstSlab + off;
        downsample2xBGRA8sRGB(prev, prevDim, next, srgbToLin, linToSrgb);
        prev = next;
        prevDim = nextDim;
        off += (size_t)nextDim * (size_t)nextDim * 4;
    }
    return YES;
}

static NSArray<NSData *> *buildMipChainBGRA8sRGB(NSData *level0, uint32_t baseSize) {
    if (!level0 || baseSize == 0 || level0.length < (NSUInteger)(baseSize * baseSize * 4)) return nil;
    const float *srgbToLin = NULL;
    const uint8_t *linToSrgb = NULL;
    ensureSrgbMipLuts(&srgbToLin, &linToSrgb);

    NSMutableArray<NSData *> *levels = [NSMutableArray arrayWithCapacity:10];
    [levels addObject:level0];
    NSData *prev = level0;
    uint32_t prevDim = baseSize;
    while (prevDim > 1) {
        uint32_t nextDim = prevDim >> 1;
        NSMutableData *next = [NSMutableData dataWithLength:(NSUInteger)(nextDim * nextDim * 4)];
        downsample2xBGRA8sRGB((const uint8_t *)prev.bytes, prevDim, (uint8_t *)next.mutableBytes, srgbToLin, linToSrgb);
        [levels addObject:next];
        prev = next;
        prevDim = nextDim;
    }
    return levels;
}

typedef struct {
    bool occupied;
    uint16_t bankIndex;
    uint16_t bankSlice;
    uint64_t lastUsedFrameSeq;
    float uvX, uvY, uvW, uvH;
    int32_t srcPixelW, srcPixelH;
} MetalPoolSlot;

@interface MetalTexturePool : NSObject
@property (nonatomic, readonly) NSArray<id<MTLTexture>> *textures;
@property (nonatomic, readonly) uint32_t bankCount;
@property (nonatomic, readonly) uint32_t maxBanks;
@property (nonatomic, readonly) uint32_t texSize;
@property (nonatomic, readonly) uint32_t capacity;
@property (nonatomic, readonly) uint64_t vramBytes;
+ (id<MTLTexture>)createBankTextureWithDevice:(id<MTLDevice>)device
                                      texSize:(uint32_t)texSize
                                       slices:(uint32_t)sliceCount;
- (instancetype)initWithDevice:(id<MTLDevice>)device
                       texSize:(uint32_t)texSize
                 initialSlices:(uint32_t)initialSlices
                      maxBanks:(uint32_t)maxBanks;
- (instancetype)initWithPreallocatedBank:(id<MTLTexture>)bankTex
                                 texSize:(uint32_t)texSize
                                maxBanks:(uint32_t)maxBanks;
- (BOOL)appendPreallocatedBankTexture:(id<MTLTexture>)bankTex;
- (BOOL)addBankWithSlices:(uint32_t)sliceCount device:(id<MTLDevice>)device;
- (int32_t)lookupKey:(NSString *)key frameSeq:(uint64_t)frameSeq outSlot:(MetalPoolSlot *)outSlot;
- (BOOL)hasReusableSlotForCompletedFrameSeq:(uint64_t)completedFrameSeq currentFrameSeq:(uint64_t)currentFrameSeq;
- (BOOL)allSlotsPinnedOnFrameSeq:(uint64_t)frameSeq;
- (int32_t)allocateSlotForKey:(NSString *)key
                     frameSeq:(uint64_t)frameSeq
            completedFrameSeq:(uint64_t)completedFrameSeq
                          uvX:(float)uvX uvY:(float)uvY uvW:(float)uvW uvH:(float)uvH
                    srcPixelW:(int32_t)srcPixelW srcPixelH:(int32_t)srcPixelH;
- (BOOL)uploadMipLevels:(NSArray<NSData *> *)mipLevels toSlotIndex:(int32_t)slotIndex;
- (BOOL)uploadRawMipSlab:(const uint8_t *)slab byteLength:(size_t)len toSlotIndex:(int32_t)slotIndex;
- (void)evictMatchingSubstring:(NSString *)needle;
- (void)clearAll;
@end

@implementation MetalTexturePool {
    NSMutableArray<id<MTLTexture>> *_banks;
    MetalPoolSlot *_slots;
    NSMutableArray<NSString *> *_slotKeys;
    NSMutableDictionary<NSString *, NSNumber *> *_keyToSlot;
    uint32_t _nextFreeScan;
    NSUInteger _mipCount;
}

- (NSArray<id<MTLTexture>> *)textures {
    return _banks;
}

- (uint32_t)bankCount {
    return (uint32_t)_banks.count;
}

- (instancetype)initWithDevice:(id<MTLDevice>)device
                       texSize:(uint32_t)texSize
                 initialSlices:(uint32_t)initialSlices
                      maxBanks:(uint32_t)maxBanks {
    if ((self = [super init])) {
        _texSize = texSize;
        _maxBanks = MIN((uint32_t)MAX_TEX_BANKS, MAX(1u, maxBanks));
        _banks = [NSMutableArray arrayWithCapacity:_maxBanks];
        _slotKeys = [NSMutableArray arrayWithCapacity:initialSlices];
        _keyToSlot = [NSMutableDictionary dictionaryWithCapacity:initialSlices];
        _mipCount = 1;
        uint32_t dim = texSize;
        while (dim > 1) { dim >>= 1; _mipCount++; }
        if (![self addBankWithSlices:initialSlices device:device]) {
            return nil;
        }
    }
    return self;
}

- (void)dealloc {
    if (_slots) {
        free(_slots);
        _slots = NULL;
    }
}

+ (id<MTLTexture>)createBankTextureWithDevice:(id<MTLDevice>)device
                                      texSize:(uint32_t)texSize
                                       slices:(uint32_t)sliceCount {
    if (!device || texSize == 0 || sliceCount == 0) return nil;
    uint32_t clampedSlices = MIN(2048u, sliceCount);
    NSUInteger mipCount = 1;
    uint32_t dim = texSize;
    while (dim > 1) { dim >>= 1; mipCount++; }
    MTLTextureDescriptor *desc = [[MTLTextureDescriptor alloc] init];
    desc.textureType = MTLTextureType2DArray;
    desc.pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
    desc.width = texSize;
    desc.height = texSize;
    desc.arrayLength = clampedSlices;
    desc.mipmapLevelCount = mipCount;
    desc.usage = MTLTextureUsageShaderRead;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    desc.storageMode = device.hasUnifiedMemory ? MTLStorageModeShared : MTLStorageModeManaged;
#pragma clang diagnostic pop
    return [device newTextureWithDescriptor:desc];
}

- (instancetype)initWithPreallocatedBank:(id<MTLTexture>)bankTex
                                 texSize:(uint32_t)texSize
                                maxBanks:(uint32_t)maxBanks {
    if (!bankTex) return nil;
    if ((self = [super init])) {
        _texSize = texSize;
        _maxBanks = MIN((uint32_t)MAX_TEX_BANKS, MAX(1u, maxBanks));
        _banks = [NSMutableArray arrayWithCapacity:_maxBanks];
        _slotKeys = [NSMutableArray arrayWithCapacity:bankTex.arrayLength];
        _keyToSlot = [NSMutableDictionary dictionaryWithCapacity:bankTex.arrayLength];
        _mipCount = bankTex.mipmapLevelCount;
        if (![self appendPreallocatedBankTexture:bankTex]) {
            return nil;
        }
    }
    return self;
}

- (BOOL)appendPreallocatedBankTexture:(id<MTLTexture>)bankTex {
    if (!bankTex || _banks.count >= _maxBanks) return NO;
    uint32_t clampedSlices = (uint32_t)bankTex.arrayLength;
    if (clampedSlices == 0) return NO;

    uint32_t oldCap = _capacity;
    uint32_t newCap = oldCap + clampedSlices;
    MetalPoolSlot *nextSlots = (MetalPoolSlot *)realloc(_slots, (size_t)newCap * sizeof(MetalPoolSlot));
    if (!nextSlots) return NO;
    memset(nextSlots + oldCap, 0, (size_t)clampedSlices * sizeof(MetalPoolSlot));

    uint16_t bankIdx = (uint16_t)_banks.count;
    for (uint32_t i = 0; i < clampedSlices; ++i) {
        nextSlots[oldCap + i].bankIndex = bankIdx;
        nextSlots[oldCap + i].bankSlice = (uint16_t)i;
        [_slotKeys addObject:@""];
    }

    [_banks addObject:bankTex];
    _slots = nextSlots;
    _capacity = newCap;
    _nextFreeScan = oldCap;
    _vramBytes += (uint64_t)clampedSlices * (uint64_t)_texSize * (uint64_t)_texSize * 4ULL * 4ULL / 3ULL;
    return YES;
}

// Zero-copy lazy bank allocation: allocates a fresh MTLTextureType2DArray bank without ever
// copying existing texture data on the main thread (eliminates mid-gesture grow freezes).
- (BOOL)addBankWithSlices:(uint32_t)sliceCount device:(id<MTLDevice>)device {
    if (!device || sliceCount == 0 || _banks.count >= _maxBanks) return NO;
    id<MTLTexture> bankTex = [MetalTexturePool createBankTextureWithDevice:device texSize:_texSize slices:sliceCount];
    return [self appendPreallocatedBankTexture:bankTex];
}

- (int32_t)lookupKey:(NSString *)key frameSeq:(uint64_t)frameSeq outSlot:(MetalPoolSlot *)outSlot {
    if (!key.length) return -1;
    NSNumber *num = _keyToSlot[key];
    if (!num) return -1;
    uint32_t idx = num.unsignedIntValue;
    if (idx >= _capacity || !_slots[idx].occupied) return -1;
    _slots[idx].lastUsedFrameSeq = frameSeq;
    if (outSlot) *outSlot = _slots[idx];
    return (int32_t)idx;
}

- (BOOL)hasReusableSlotForCompletedFrameSeq:(uint64_t)completedFrameSeq currentFrameSeq:(uint64_t)currentFrameSeq {
    if (!_slots) return NO;
    for (uint32_t idx = 0; idx < _capacity; ++idx) {
        if (!_slots[idx].occupied && _slots[idx].lastUsedFrameSeq <= completedFrameSeq) {
            return YES;
        }
        if (_slots[idx].lastUsedFrameSeq <= completedFrameSeq && _slots[idx].lastUsedFrameSeq < currentFrameSeq) {
            return YES;
        }
    }
    return NO;
}

- (BOOL)allSlotsPinnedOnFrameSeq:(uint64_t)frameSeq {
    if (!_slots || _capacity == 0) return NO;
    for (uint32_t idx = 0; idx < _capacity; ++idx) {
        if (!_slots[idx].occupied || _slots[idx].lastUsedFrameSeq < frameSeq) return NO;
    }
    return YES;
}

- (int32_t)allocateSlotForKey:(NSString *)key
                     frameSeq:(uint64_t)frameSeq
            completedFrameSeq:(uint64_t)completedFrameSeq
                          uvX:(float)uvX uvY:(float)uvY uvW:(float)uvW uvH:(float)uvH
                    srcPixelW:(int32_t)srcPixelW srcPixelH:(int32_t)srcPixelH {
    if (!key.length || !_slots) return -1;
    NSNumber *existing = _keyToSlot[key];
    int32_t chosen = -1;
    if (existing) {
        uint32_t idx = existing.unsignedIntValue;
        // Only overwrite the existing slot in place if no in-flight GPU command buffer still samples it.
        if (idx < _capacity && _slots[idx].lastUsedFrameSeq <= completedFrameSeq) {
            chosen = (int32_t)idx;
        }
    }
    if (chosen < 0) {
        for (uint32_t n = 0; n < _capacity; ++n) {
            uint32_t idx = (_nextFreeScan + n) % _capacity;
            if (!_slots[idx].occupied && _slots[idx].lastUsedFrameSeq <= completedFrameSeq) {
                chosen = (int32_t)idx;
                _nextFreeScan = (idx + 1) % _capacity;
                break;
            }
        }
    }
    if (chosen < 0) {
        uint64_t bestSeq = UINT64_MAX;
        for (uint32_t idx = 0; idx < _capacity; ++idx) {
            if (_slots[idx].lastUsedFrameSeq <= completedFrameSeq &&
                _slots[idx].lastUsedFrameSeq < frameSeq &&
                _slots[idx].lastUsedFrameSeq < bestSeq) {
                bestSeq = _slots[idx].lastUsedFrameSeq;
                chosen = (int32_t)idx;
            }
        }
    }
    if (chosen < 0) return -1;

    if (existing && existing.intValue != chosen) {
        uint32_t oldIdx = existing.unsignedIntValue;
        if (oldIdx < _capacity) {
            _slotKeys[oldIdx] = @"";
            _slots[oldIdx].occupied = false;
        }
    }

    NSString *oldKey = _slotKeys[(NSUInteger)chosen];
    if (oldKey.length > 0 && ![oldKey isEqualToString:key]) {
        [_keyToSlot removeObjectForKey:oldKey];
    }
    _slotKeys[(NSUInteger)chosen] = [key copy];
    _keyToSlot[key] = @(chosen);
    MetalPoolSlot *s = &_slots[chosen];
    s->occupied = true;
    s->lastUsedFrameSeq = frameSeq;
    s->uvX = uvX;
    s->uvY = uvY;
    s->uvW = uvW;
    s->uvH = uvH;
    s->srcPixelW = srcPixelW;
    s->srcPixelH = srcPixelH;
    return chosen;
}

- (BOOL)uploadMipLevels:(NSArray<NSData *> *)mipLevels toSlotIndex:(int32_t)slotIndex {
    if (!mipLevels.count || slotIndex < 0 || (uint32_t)slotIndex >= _capacity) return NO;
    MetalPoolSlot s = _slots[(uint32_t)slotIndex];
    if (s.bankIndex >= _banks.count) return NO;
    id<MTLTexture> tex = _banks[s.bankIndex];
    NSUInteger wantLvl0Bytes = (NSUInteger)_texSize * (NSUInteger)_texSize * 4;
    NSUInteger startIdx = 0;
    while (startIdx < mipLevels.count && mipLevels[startIdx].length > wantLvl0Bytes) {
        startIdx++;
    }
    if (startIdx >= mipLevels.count) return NO;
    NSUInteger availLevels = mipLevels.count - startIdx;
    NSUInteger maxLevels = MIN(availLevels, tex.mipmapLevelCount);
    uint32_t dim = _texSize;
    for (NSUInteger lvl = 0; lvl < maxLevels && dim > 0; ++lvl) {
        NSData *mipData = mipLevels[startIdx + lvl];
        NSUInteger need = (NSUInteger)dim * (NSUInteger)dim * 4;
        if (mipData.length < need) break;
        [tex replaceRegion:MTLRegionMake2D(0, 0, dim, dim)
               mipmapLevel:lvl
                     slice:(NSUInteger)s.bankSlice
                 withBytes:mipData.bytes
               bytesPerRow:dim * 4
             bytesPerImage:need];
        dim >>= 1;
    }
    return YES;
}

- (BOOL)uploadRawMipSlab:(const uint8_t *)slab byteLength:(size_t)len toSlotIndex:(int32_t)slotIndex {
    if (!slab || slotIndex < 0 || (uint32_t)slotIndex >= _capacity) return NO;
    MetalPoolSlot s = _slots[(uint32_t)slotIndex];
    if (s.bankIndex >= _banks.count) return NO;
    id<MTLTexture> tex = _banks[s.bankIndex];
    NSUInteger maxLevels = tex.mipmapLevelCount;
    uint32_t dim = _texSize;
    size_t off = 0;
    for (NSUInteger lvl = 0; lvl < maxLevels && dim > 0; ++lvl) {
        size_t need = (size_t)dim * (size_t)dim * 4;
        if (off + need > len) break;
        [tex replaceRegion:MTLRegionMake2D(0, 0, dim, dim)
               mipmapLevel:lvl
                     slice:(NSUInteger)s.bankSlice
                 withBytes:(slab + off)
               bytesPerRow:dim * 4
             bytesPerImage:need];
        off += need;
        dim >>= 1;
    }
    return off > 0;
}

- (void)evictMatchingSubstring:(NSString *)needle {
    if (!needle.length || !_slots) return;
    for (uint32_t i = 0; i < _capacity; ++i) {
        if (!_slots[i].occupied) continue;
        NSString *k = _slotKeys[i];
        if ([k containsString:needle]) {
            [_keyToSlot removeObjectForKey:k];
            _slotKeys[i] = @"";
            _slots[i].occupied = false;
        }
    }
}

- (void)clearAll {
    if (!_slots) return;
    for (uint32_t i = 0; i < _capacity; ++i) {
        _slots[i].occupied = false;
        _slotKeys[i] = @"";
    }
    [_keyToSlot removeAllObjects];
    _nextFreeScan = 0;
}

@end

// ============================================================================
// Image Decode Helpers (Background Queue Only — Never Blocks Main Thread)
// ============================================================================

static NSString *resolveDiskFile(NSString *cacheRoot, NSString *slug, NSString *key, BOOL preferPng) {
    if (!cacheRoot.length || !slug.length || !key.length) return nil;
    NSString *dir = [[cacheRoot stringByAppendingPathComponent:@"thumbs"] stringByAppendingPathComponent:slug];
    NSString *firstExt = preferPng ? @"png" : @"jpg";
    NSString *secondExt = preferPng ? @"jpg" : @"png";
    NSString *p1 = [dir stringByAppendingPathComponent:[NSString stringWithFormat:@"%@.%@", key, firstExt]];
    if (access(p1.fileSystemRepresentation, R_OK) == 0) return p1;
    NSString *p2 = [dir stringByAppendingPathComponent:[NSString stringWithFormat:@"%@.%@", key, secondExt]];
    if (access(p2.fileSystemRepresentation, R_OK) == 0) return p2;
    return nil;
}

static NSString *resolveOverviewDiskFile(NSString *cacheRoot, NSString *slug, NSString *key, int32_t poolId) {
    if (!cacheRoot.length || !slug.length || !key.length) return nil;
    // Prefer pre-filtered linear-sRGB disk mipmaps that are >= the target pool resolution
    // so we never upscale -m8 (49x106) into 128px overview or -m2 (196x426) into 512px hi: slots.
    if (poolId == 0) {
        NSString *m4 = resolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m4"], NO);
        if (m4) return m4;
        NSString *m2 = resolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m2"], NO);
        if (m2) return m2;
        NSString *m1 = resolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m1"], NO);
        if (m1) return m1;
        NSString *base = resolveDiskFile(cacheRoot, slug, key, NO);
        if (base) return base;
        return resolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m8"], NO);
    } else {
        NSString *m1 = resolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m1"], NO);
        if (m1) return m1;
        NSString *base = resolveDiskFile(cacheRoot, slug, key, NO);
        if (base) return base;
        return resolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m2"], NO);
    }
}

static NSString *normalizeLocalPath(NSString *raw) {
    if (!raw.length) return nil;
    if ([raw hasPrefix:@"file://"]) {
        NSURL *u = [NSURL URLWithString:raw];
        return u.isFileURL ? u.path : nil;
    }
    if ([raw hasPrefix:@"/"]) return raw;
    return nil;
}

static CGColorSpaceRef sharedSrgbColorSpace(void) {
    static CGColorSpaceRef cs = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    });
    return cs;
}

static NSData *rasterizeCGImageIntoSquareSlot(
    CGImageRef img,
    uint32_t texSize,
    float *outUvX,
    float *outUvY,
    float *outUvW,
    float *outUvH,
    int32_t *outSrcW,
    int32_t *outSrcH
) {
    if (!img || texSize < 4) return nil;
    size_t iw = CGImageGetWidth(img);
    size_t ih = CGImageGetHeight(img);
    if (iw == 0 || ih == 0) return nil;
    if (outSrcW) *outSrcW = (int32_t)iw;
    if (outSrcH) *outSrcH = (int32_t)ih;

    // Fit aspect-preserving inside (texSize - 1) so we have a 1px edge clamp margin.
    // When the decoded image already fits 1:1 (iw <= maxDim && ih <= maxDim), blit with
    // kCGInterpolationNone so we never introduce a destructive 512->511 fractional resample!
    uint32_t maxDimInt = texSize - 1;
    uint32_t dstW = (uint32_t)iw;
    uint32_t dstH = (uint32_t)ih;
    BOOL exactCopy = (iw <= (size_t)maxDimInt && ih <= (size_t)maxDimInt);
    if (!exactCopy) {
        double scale = fmin((double)maxDimInt / (double)iw, (double)maxDimInt / (double)ih);
        dstW = (uint32_t)fmax(1.0, round((double)iw * scale));
        dstH = (uint32_t)fmax(1.0, round((double)ih * scale));
    }
    if (dstW > maxDimInt) dstW = maxDimInt;
    if (dstH > maxDimInt) dstH = maxDimInt;

    size_t bytesPerRow = (size_t)texSize * 4;
    NSMutableData *buf = [NSMutableData dataWithLength:bytesPerRow * texSize];
    if (!buf) return nil;

    CGContextRef ctx = CGBitmapContextCreate(
        buf.mutableBytes,
        texSize,
        texSize,
        8,
        bytesPerRow,
        sharedSrgbColorSpace(),
        kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst
    );
    if (!ctx) return nil;

    CGContextSetInterpolationQuality(ctx, exactCopy ? kCGInterpolationNone : kCGInterpolationHigh);
    // Place top-aligned in memory (row 0..dstH-1) -> CG y = texSize - dstH
    CGContextDrawImage(ctx, CGRectMake(0.0, (CGFloat)(texSize - dstH), (CGFloat)dstW, (CGFloat)dstH), img);
    CGContextRelease(ctx);

    // Replicate edge texels across the full unused padding so ALL mip levels (down to 1x1)
    // never bleed transparent black into the right or bottom edges of the artboard.
    uint32_t *px = (uint32_t *)buf.mutableBytes;
    if (dstW < texSize) {
        for (uint32_t y = 0; y < dstH; ++y) {
            uint32_t *row = px + (size_t)y * texSize;
            uint32_t edge = row[dstW - 1];
            for (uint32_t x = dstW; x < texSize; ++x) {
                row[x] = edge;
            }
        }
    }
    if (dstH < texSize) {
        const uint32_t *lastRow = px + (size_t)(dstH - 1) * texSize;
        for (uint32_t y = dstH; y < texSize; ++y) {
            memcpy(px + (size_t)y * texSize, lastRow, (size_t)texSize * sizeof(uint32_t));
        }
    }

    // Half-texel inset prevents bleeding across the unused padding boundary
    float inv = 1.0f / (float)texSize;
    if (outUvX) *outUvX = 0.0f;
    if (outUvY) *outUvY = 0.0f;
    if (outUvW) *outUvW = (float)dstW * inv;
    if (outUvH) *outUvH = (float)dstH * inv;
    return buf;
}

static NSData *rasterizeSubTileWithApron(
    CGImageRef fullImg,
    int32_t col,
    int32_t row,
    float *outUvX,
    float *outUvY,
    float *outUvW,
    float *outUvH
) {
    if (!fullImg) return nil;
    int32_t imgW = (int32_t)CGImageGetWidth(fullImg);
    int32_t imgH = (int32_t)CGImageGetHeight(fullImg);
    int32_t contentX = col * (int32_t)DETAIL_CONTENT;
    int32_t contentY = row * (int32_t)DETAIL_CONTENT;
    if (contentX >= imgW || contentY >= imgH) return nil;
    int32_t cw = MIN((int32_t)DETAIL_CONTENT, imgW - contentX);
    int32_t ch = MIN((int32_t)DETAIL_CONTENT, imgH - contentY);
    if (cw <= 0 || ch <= 0) return nil;

    // Crop source pixels including 1px neighbor apron where available
    int32_t srcX0 = MAX(0, contentX - 1);
    int32_t srcY0 = MAX(0, contentY - 1);
    int32_t srcX1 = MIN(imgW, contentX + cw + 1);
    int32_t srcY1 = MIN(imgH, contentY + ch + 1);
    int32_t cropW = srcX1 - srcX0;
    int32_t cropH = srcY1 - srcY0;
    int32_t dstX = 1 - (contentX - srcX0); // 0 if left apron came from source, 1 if image left edge
    int32_t dstY = 1 - (contentY - srcY0); // 0 if top apron came from source, 1 if image top edge

    CGImageRef sub = CGImageCreateWithImageInRect(fullImg, CGRectMake(srcX0, srcY0, cropW, cropH));
    if (!sub) return nil;

    const uint32_t T = DETAIL_TEX_SIZE;
    size_t bytesPerRow = (size_t)T * 4;
    NSMutableData *buf = [NSMutableData dataWithLength:bytesPerRow * T];
    if (!buf) {
        CGImageRelease(sub);
        return nil;
    }

    CGContextRef ctx = CGBitmapContextCreate(
        buf.mutableBytes,
        T,
        T,
        8,
        bytesPerRow,
        sharedSrgbColorSpace(),
        kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst
    );
    if (!ctx) {
        CGImageRelease(sub);
        return nil;
    }

    CGContextSetInterpolationQuality(ctx, kCGInterpolationNone);
    // Memory rows [dstY .. dstY + cropH) map to CG y = T - dstY - cropH
    CGContextDrawImage(ctx, CGRectMake((CGFloat)dstX, (CGFloat)(T - dstY - cropH), (CGFloat)cropW, (CGFloat)cropH), sub);
    CGContextRelease(ctx);
    CGImageRelease(sub);

    // Clamp-replicate edges into any unfilled 1px apron and all remaining padding so seams
    // and deep mipmap levels (e.g. short bottom strip r1) are strictly free of dark bleed.
    uint32_t *px = (uint32_t *)buf.mutableBytes;
    if (dstX == 1) {
        for (int32_t y = dstY; y < dstY + cropH; ++y) {
            px[(size_t)y * T + 0] = px[(size_t)y * T + 1];
        }
    }
    int32_t rightEnd = dstX + cropW;
    if (rightEnd < (int32_t)T) {
        for (int32_t y = dstY; y < dstY + cropH; ++y) {
            uint32_t *row = px + (size_t)y * T;
            uint32_t edge = row[rightEnd - 1];
            for (int32_t x = rightEnd; x < (int32_t)T; ++x) {
                row[x] = edge;
            }
        }
    }
    if (dstY == 1) {
        memcpy(px + 0 * T, px + 1 * T, (size_t)T * sizeof(uint32_t));
    }
    int32_t bottomEnd = dstY + cropH;
    if (bottomEnd < (int32_t)T) {
        const uint32_t *lastRow = px + (size_t)(bottomEnd - 1) * T;
        for (int32_t y = bottomEnd; y < (int32_t)T; ++y) {
            memcpy(px + (size_t)y * T, lastRow, (size_t)T * sizeof(uint32_t));
        }
    }

    float inv = 1.0f / (float)T;
    if (outUvX) *outUvX = 1.0f * inv;
    if (outUvY) *outUvY = 1.0f * inv;
    if (outUvW) *outUvW = (float)cw * inv;
    if (outUvH) *outUvH = (float)ch * inv;
    return buf;
}

static CGImageRef createThumbnailFromPath(NSString *path, uint32_t maxPixelSize) {
    if (!path.length) return NULL;
    NSURL *url = [NSURL fileURLWithPath:path];
    CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
    if (!src) return NULL;
    NSDictionary *opts = @{
        (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
        (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
        (__bridge NSString *)kCGImageSourceShouldCacheImmediately: @YES,
        (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(maxPixelSize),
    };
    CGImageRef img = CGImageSourceCreateThumbnailAtIndex(src, 0, (__bridge CFDictionaryRef)opts);
    CFRelease(src);
    return img;
}

static CGImageRef createFullImageFromPath(NSString *path) {
    if (!path.length) return NULL;
    NSURL *url = [NSURL fileURLWithPath:path];
    CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
    if (!src) return NULL;
    NSDictionary *opts = @{
        (__bridge NSString *)kCGImageSourceShouldCacheImmediately: @YES,
    };
    CGImageRef img = CGImageSourceCreateImageAtIndex(src, 0, (__bridge CFDictionaryRef)opts);
    CFRelease(src);
    return img;
}

// ============================================================================
// MetalCanvasView
// ============================================================================

#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
@interface MetalCanvasView : NSView <CAMetalDisplayLinkDelegate>
#else
@interface MetalCanvasView : NSView
#endif
- (void)setCamera:(MetalCamera)camera;
- (void)setSceneJson:(NSString *)json cacheRoot:(NSString *)cacheRoot slug:(NSString *)slug;
- (void)setDarkMode:(BOOL)dark canvasBg:(uint32_t)canvasBg cardBg:(uint32_t)cardBg border:(uint32_t)border accent:(uint32_t)accent;
- (void)setCanvasActive:(BOOL)active;
- (BOOL)isLiveActive;
- (void)invalidateSnapshotKey:(NSString *)snapshotKey;
- (void)notifySnapshotAvailable:(NSString *)snapshotKey;
- (void)setPresentsWithTransactionEnabled:(BOOL)enabled;
- (void)displayMetalLayer:(CALayer *)layer;
- (void)resetPerfWindow;
- (void)fillPerfStats:(MetalPerfStats *)outStats;
- (void)teardown;
@end

static os_unfair_lock gActiveMetalViewLock = OS_UNFAIR_LOCK_INIT;
static __weak MetalCanvasView *gActiveMetalCanvasView = nil;
static NSHashTable<MetalCanvasView *> *gLiveMetalViews = nil;

@interface MetalLayerDelegateProxy : NSObject <CALayerDelegate>
@property (nonatomic, weak) MetalCanvasView *target;
@end
@implementation MetalLayerDelegateProxy
- (void)displayLayer:(CALayer *)layer {
    [self.target displayMetalLayer:layer];
}
- (id<CAAction>)actionForLayer:(__unused CALayer *)layer forKey:(__unused NSString *)event {
    return (id<CAAction>)[NSNull null];
}
@end

#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
// Weak-proxy delegate avoids a retain cycle between CAMetalDisplayLink and MetalCanvasView.
@interface MetalDisplayLinkProxy : NSObject <CAMetalDisplayLinkDelegate>
@property (nonatomic, weak) MetalCanvasView *target;
@end
@implementation MetalDisplayLinkProxy
- (void)metalDisplayLink:(CAMetalDisplayLink *)link needsUpdate:(CAMetalDisplayLinkUpdate *)update API_AVAILABLE(macos(14.0)) {
    [self.target metalDisplayLink:link needsUpdate:update];
}
@end
#endif

static CVReturn cvDisplayLinkCallback(
    CVDisplayLinkRef displayLink,
    const CVTimeStamp *inNow,
    const CVTimeStamp *inOutputTime,
    CVOptionFlags flagsIn,
    CVOptionFlags *flagsOut,
    void *displayLinkContext
);

@implementation MetalCanvasView {
    id<MTLDevice> _device;
    id<MTLCommandQueue> _commandQueue;
    id<MTLRenderPipelineState> _framePipeline;
    id<MTLRenderPipelineState> _tilePipeline;
    id<MTLRenderPipelineState> _labelPipeline;
    id<MTLSamplerState> _overviewSampler;
    id<MTLSamplerState> _detailSampler;
    id<MTLSamplerState> _labelSampler;

    MetalTexturePool *_overviewPool;
    MetalTexturePool *_detailPool;
    MetalLabelAtlas *_labelAtlas;

    id<MTLBuffer> _frameBuffers[3];
    id<MTLBuffer> _tileBuffers[3];
    id<MTLBuffer> _labelBuffers[3];
    NSUInteger _frameBufCaps[3];
    NSUInteger _tileBufCaps[3];
    NSUInteger _labelBufCaps[3];
    uint32_t _ringIdx;

    dispatch_queue_t _decodeQueue;
    NSMutableSet<NSString *> *_pendingDecodes;
    NSMutableDictionary<NSString *, NSNumber *> *_negativeRetryUntil;
    NSMutableDictionary<NSString *, StripMeta *> *_stripMetaCache;
    os_unfair_lock _readyUploadLock;
    NSMutableArray<DecodeCompletionPacket *> *_readyPackets;
    atomic_bool _uploadWakePending;

    NSArray<SceneFrameItem *> *_sceneItems;
    NSUInteger _texturedItemCount;
    NSArray<SceneLabelItem *> *_sceneLabels;
    NSMutableArray<SceneLabelItem *> *_unattachedLabels;
    NSMutableDictionary<NSString *, NSMutableArray<SceneFrameItem *> *> *_itemsByOwnerId;
    NSMutableDictionary<NSString *, SceneLabelItem *> *_labelsById;
    uint32_t _labelDefaultRgba;
    uint32_t _labelAccentRgba;
    double _maxLabelWorldWidth;
    double _minLabelFadeStart;
    BOOL _hasForceOpaqueLabels;
    BOOL _labelAtlasNeedsReset;
    double _lastCameraChangeSec;
    double _lastRenderSec;
    double _lastDetailUsedSec;
    BOOL _motionSettleWakeScheduled;
    BOOL _coalescedDirtyPending;
    BOOL _detailBankAllocInFlight;
    BOOL _detailReclaimScheduled;
    BOOL _marqueeActive;
    double _marqueeX;
    double _marqueeY;
    double _marqueeW;
    double _marqueeH;
    NSMutableDictionary<NSNumber *, NSMutableArray<SceneFrameItem *> *> *_spatialGrid;
    NSMutableArray<SceneFrameItem *> *_visibleScratch;
    BOOL _sceneHasOverlaps;
    NSString *_cacheRoot;
    NSString *_slug;

    // Fast O(1) incremental state overlay (`sceneStateJson`)
    NSString *_lastStateJson;
    BOOL _hasStateOverlay;
    NSSet<NSString *> *_stateSelected;
    NSSet<NSString *> *_stateWorking;
    NSDictionary<NSString *, NSNumber *> *_stateWorkingColors;
    NSSet<NSString *> *_stateDragged;
    NSSet<NSString *> *_stateLabelAccent;
    NSString *_stateRenamingId;
    BOOL _stateBusy;

    // Persistent CPU instance scratch buffers (reused across frames; zero per-frame malloc/free)
    GpuFrameInstance *_frameInstScratch;
    NSUInteger _frameInstCap;
    GpuTileInstance *_ovInstScratch;
    NSUInteger _ovInstCap;
    GpuTileInstance *_dtInstScratch;
    NSUInteger _dtInstCap;
    GpuLabelInstance *_labelInstScratch;
    NSUInteger _labelInstCap;
    DrawBatch *_batchScratch;
    NSUInteger _batchCap;
    ScreenBox *_batchBoxScratch;
    NSUInteger _batchBoxCap;

    MetalCamera _camera;
    BOOL _hasCamera;
    BOOL _darkMode;
    atomic_bool _active;
    BOOL _presentsWithTransaction;
    atomic_bool _tornDown;
    BOOL _dirty;
    BOOL _dirtyWatchdogPending;
    BOOL _reattachPending;
    int _idleFrames;
    uint64_t _frameSeq;
    atomic_uint_fast64_t _completedFrameSeq;
    atomic_bool _deferredUploadRetry;
    double _startTimeSec;

    uint32_t _canvasBgRgba;
    uint32_t _cardBgRgba;
    uint32_t _borderRgba;
    uint32_t _accentRgba;

    id _metalDisplayLink;
    id _metalDisplayLinkProxy;
    MetalLayerDelegateProxy *_layerDelegateProxy;
    CVDisplayLinkRef _cvDisplayLink;
@package
    atomic_bool _cvTickPending;
@private
    __weak NSWindow *_observedWindow;
    __weak NSView *_observedHost;
    NSString *_hostTestId;
    NSString *_lastSceneJson;

    // Perf telemetry (protected by _perfLock because GPU completion & presented handlers run on Metal threads)
    os_unfair_lock _perfLock;
    uint64_t _perfFramesPresented;
    uint64_t _perfDrawCalls;
    uint32_t _perfVisibleFrames;
    uint32_t _perfVisibleTiles;
    uint64_t _perfTileHits;
    uint64_t _perfTileMisses;
    double _perfLastGpuMs;
    double _perfLastPresentedSec;
    double _perfGpuRing[PERF_RING_CAP];
    uint32_t _perfGpuCount;
    uint32_t _perfGpuHead;
    double _perfDtRing[PERF_RING_CAP];
    uint32_t _perfDtCount;
    uint32_t _perfDtHead;
}

- (instancetype)initWithFrame:(NSRect)frameRect {
    if ((self = [super initWithFrame:frameRect])) {
        _perfLock = OS_UNFAIR_LOCK_INIT;
        _readyUploadLock = OS_UNFAIR_LOCK_INIT;
        _readyPackets = [NSMutableArray arrayWithCapacity:32];
        atomic_init(&_uploadWakePending, false);
        atomic_init(&_active, true);
        _presentsWithTransaction = YES;
        _darkMode = NO;
        _canvasBgRgba = 0xF4F4F5FFu;
        _cardBgRgba = 0xFFFFFFFFu;
        _borderRgba = 0xD4D4D8FFu;
        _accentRgba = 0x2563EBFFu;
        _camera = (MetalCamera){0.0, 0.0, 1.0, 0.0, 0.0};
        _startTimeSec = nowSec();
        _sceneItems = @[];
        _sceneLabels = @[];
        _unattachedLabels = [NSMutableArray array];
        _itemsByOwnerId = [NSMutableDictionary dictionaryWithCapacity:64];
        _labelsById = [NSMutableDictionary dictionaryWithCapacity:64];
        _labelDefaultRgba = 0x737378FFu;
        _labelAccentRgba = 0x2463EBFFu;
        _spatialGrid = [NSMutableDictionary dictionary];
        _visibleScratch = [NSMutableArray array];
        _pendingDecodes = [NSMutableSet set];
        _negativeRetryUntil = [NSMutableDictionary dictionary];
        _stripMetaCache = [NSMutableDictionary dictionary];
        atomic_init(&_completedFrameSeq, 0);
        atomic_init(&_deferredUploadRetry, false);
        atomic_init(&_tornDown, false);

        dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(
            DISPATCH_QUEUE_CONCURRENT,
            QOS_CLASS_USER_INITIATED,
            0
        );
        _decodeQueue = dispatch_queue_create("dev.lane.metal.tile-decode", attr);

        _device = MTLCreateSystemDefaultDevice();
        _layerDelegateProxy = [MetalLayerDelegateProxy new];
        _layerDelegateProxy.target = self;
        // Layer-hosting NSView: assign CAMetalLayer BEFORE wantsLayer=YES so self.layer is
        // immediately a configured CAMetalLayer (never deferred/nil during setupMetal or display link init).
        CAMetalLayer *metalLayer = (CAMetalLayer *)[self makeBackingLayer];
        if (_device) metalLayer.device = _device;
        metalLayer.delegate = _layerDelegateProxy;
        self.layer = metalLayer;
        self.wantsLayer = YES;
        // CRITICAL: NshView sets translatesAutoresizingMaskIntoConstraints=NO without Auto Layout constraints.
        // Setting NSViewWidthSizable|NSViewHeightSizable here triggers AppKit NSISEngine to crush the
        // parent NshView to 0x0 on the next layout pass. Keep autoresizingMask = 0 and sync frame explicitly!
        self.autoresizingMask = 0;

        [self setupMetal];

        os_unfair_lock_lock(&gActiveMetalViewLock);
        if (!gLiveMetalViews) gLiveMetalViews = [NSHashTable weakObjectsHashTable];
        [gLiveMetalViews addObject:self];
        gActiveMetalCanvasView = self;
        os_unfair_lock_unlock(&gActiveMetalViewLock);
    }
    return self;
}

- (void)dealloc {
    [self teardown];
}

- (BOOL)isFlipped {
    return YES;
}

- (NSView *)hitTest:(NSPoint)point {
    (void)point;
    // Pure GPU compositor surface — never intercept pointer/wheel/pinch/drag/hover events from NSH.
    return nil;
}

- (CALayer *)makeBackingLayer {
    CAMetalLayer *layer = [CAMetalLayer layer];
    layer.pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
    layer.framebufferOnly = YES;
    layer.maximumDrawableCount = 3;
    layer.displaySyncEnabled = YES;
    layer.presentsWithTransaction = _presentsWithTransaction;
    layer.opaque = YES;
    layer.contentsGravity = kCAGravityTopLeft;
    layer.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
    return layer;
}

- (CAMetalLayer *)metalLayer {
    CALayer *l = self.layer;
    return [l isKindOfClass:CAMetalLayer.class] ? (CAMetalLayer *)l : nil;
}

- (CAMetalLayer *)ensureMetalLayerConfigured {
    CAMetalLayer *layer = [self metalLayer];
    BOOL freshlyCreated = NO;
    if (!layer) {
        layer = (CAMetalLayer *)[self makeBackingLayer];
        if (_device) layer.device = _device;
        self.layer = layer;
        self.wantsLayer = YES;
        freshlyCreated = YES;
    }
    if (_device && layer.device != _device) {
        layer.device = _device;
    }
    if (freshlyCreated) {
        layer.pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
        layer.framebufferOnly = YES;
        layer.maximumDrawableCount = 3;
        layer.displaySyncEnabled = YES;
        layer.opaque = YES;
    }
    if (_layerDelegateProxy && layer.delegate != _layerDelegateProxy) {
        layer.delegate = _layerDelegateProxy;
    }
    if (layer.presentsWithTransaction != _presentsWithTransaction) {
        layer.presentsWithTransaction = _presentsWithTransaction;
    }
    return layer;
}

- (void)setupMetal {
    if (!_device) _device = MTLCreateSystemDefaultDevice();
    if (!_device) return;

    [self ensureMetalLayerConfigured];

    _commandQueue = [_device newCommandQueue];
    if (!_commandQueue) return;

    NSError *err = nil;
    id<MTLLibrary> lib = [_device newLibraryWithSource:kMetalShaderSource options:nil error:&err];
    if (!lib) {
        NSLog(@"MetalCanvasView: MSL shader compilation failed: %@", err);
        return;
    }

    // Frame Chrome Pipeline
    {
        MTLRenderPipelineDescriptor *pd = [[MTLRenderPipelineDescriptor alloc] init];
        pd.vertexFunction = [lib newFunctionWithName:@"vs_frame_chrome"];
        pd.fragmentFunction = [lib newFunctionWithName:@"fs_frame_chrome"];
        pd.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
        pd.colorAttachments[0].blendingEnabled = YES;
        pd.colorAttachments[0].rgbBlendOperation = MTLBlendOperationAdd;
        pd.colorAttachments[0].alphaBlendOperation = MTLBlendOperationAdd;
        pd.colorAttachments[0].sourceRGBBlendFactor = MTLBlendFactorOne;
        pd.colorAttachments[0].destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
        pd.colorAttachments[0].sourceAlphaBlendFactor = MTLBlendFactorOne;
        pd.colorAttachments[0].destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
        _framePipeline = [_device newRenderPipelineStateWithDescriptor:pd error:&err];
        if (!_framePipeline) {
            NSLog(@"MetalCanvasView: frame pipeline failed: %@", err);
        }
    }

    // Tiled Texture Pyramid Pipeline
    {
        MTLRenderPipelineDescriptor *pd = [[MTLRenderPipelineDescriptor alloc] init];
        pd.vertexFunction = [lib newFunctionWithName:@"vs_tile_quad"];
        pd.fragmentFunction = [lib newFunctionWithName:@"fs_tile_quad"];
        pd.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
        pd.colorAttachments[0].blendingEnabled = YES;
        pd.colorAttachments[0].rgbBlendOperation = MTLBlendOperationAdd;
        pd.colorAttachments[0].alphaBlendOperation = MTLBlendOperationAdd;
        pd.colorAttachments[0].sourceRGBBlendFactor = MTLBlendFactorOne;
        pd.colorAttachments[0].destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
        pd.colorAttachments[0].sourceAlphaBlendFactor = MTLBlendFactorOne;
        pd.colorAttachments[0].destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
        _tilePipeline = [_device newRenderPipelineStateWithDescriptor:pd error:&err];
        if (!_tilePipeline) {
            NSLog(@"MetalCanvasView: tile pipeline failed: %@", err);
        }
    }

    // Metal Instanced Label Atlas Pipeline
    {
        MTLRenderPipelineDescriptor *pd = [[MTLRenderPipelineDescriptor alloc] init];
        pd.vertexFunction = [lib newFunctionWithName:@"vs_label_quad"];
        pd.fragmentFunction = [lib newFunctionWithName:@"fs_label_quad"];
        pd.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
        pd.colorAttachments[0].blendingEnabled = YES;
        pd.colorAttachments[0].rgbBlendOperation = MTLBlendOperationAdd;
        pd.colorAttachments[0].alphaBlendOperation = MTLBlendOperationAdd;
        pd.colorAttachments[0].sourceRGBBlendFactor = MTLBlendFactorOne;
        pd.colorAttachments[0].destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
        pd.colorAttachments[0].sourceAlphaBlendFactor = MTLBlendFactorOne;
        pd.colorAttachments[0].destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
        _labelPipeline = [_device newRenderPipelineStateWithDescriptor:pd error:&err];
        if (!_labelPipeline) {
            NSLog(@"MetalCanvasView: label pipeline failed: %@", err);
        }
    }

    // Samplers: trilinear + anisotropic filtering for crisp rendering from 2% to 6400%
    {
        MTLSamplerDescriptor *sd = [[MTLSamplerDescriptor alloc] init];
        sd.minFilter = MTLSamplerMinMagFilterLinear;
        sd.magFilter = MTLSamplerMinMagFilterLinear;
        sd.mipFilter = MTLSamplerMipFilterLinear;
        sd.maxAnisotropy = 8;
        sd.sAddressMode = MTLSamplerAddressModeClampToEdge;
        sd.tAddressMode = MTLSamplerAddressModeClampToEdge;
        _overviewSampler = [_device newSamplerStateWithDescriptor:sd];

        MTLSamplerDescriptor *dsd = [[MTLSamplerDescriptor alloc] init];
        dsd.minFilter = MTLSamplerMinMagFilterLinear;
        dsd.magFilter = MTLSamplerMinMagFilterLinear;
        dsd.mipFilter = MTLSamplerMipFilterLinear;
        dsd.maxAnisotropy = 8;
        dsd.lodMaxClamp = 2.5f; // Allow clean trilinear downsampling while keeping active tier sharp
        dsd.sAddressMode = MTLSamplerAddressModeClampToEdge;
        dsd.tAddressMode = MTLSamplerAddressModeClampToEdge;
        _detailSampler = [_device newSamplerStateWithDescriptor:dsd];

        MTLSamplerDescriptor *lsd = [[MTLSamplerDescriptor alloc] init];
        lsd.minFilter = MTLSamplerMinMagFilterLinear;
        lsd.magFilter = MTLSamplerMinMagFilterLinear;
        lsd.mipFilter = MTLSamplerMipFilterNotMipmapped;
        lsd.sAddressMode = MTLSamplerAddressModeClampToEdge;
        lsd.tAddressMode = MTLSamplerAddressModeClampToEdge;
        _labelSampler = [_device newSamplerStateWithDescriptor:lsd];
    }

    _labelAtlas = [[MetalLabelAtlas alloc] initWithDevice:_device];
}

- (uint32_t)targetOverviewCapacityForCount:(NSUInteger)n {
    if (n <= 32) return 32;
    if (n <= 128) return 128;
    if (n <= 512) return 512;
    if (n <= OVERVIEW_BANK_SLICES) return OVERVIEW_BANK_SLICES;
    uint32_t banksNeeded = (uint32_t)((n + OVERVIEW_BANK_SLICES - 1) / OVERVIEW_BANK_SLICES);
    if (banksNeeded > OVERVIEW_MAX_BANKS) {
        // Scale up to 2048 slices per bank when exceeding 8,192 frames (supports up to 16,384 frames).
        return (uint32_t)MIN((NSUInteger)(OVERVIEW_MAX_BANKS * 2048), ((n + 2047) / 2048) * 2048);
    }
    return banksNeeded * OVERVIEW_BANK_SLICES;
}

- (MetalTexturePool *)ensureOverviewPoolForMinCapacity:(uint32_t)want {
    if (!_device) return nil;
    NSUInteger texturedCount = _texturedItemCount;
    uint32_t minNeed = MAX(want, [self targetOverviewCapacityForCount:texturedCount]);
    uint32_t targetTexSize = (minNeed > OVERVIEW_LARGE_THRESHOLD || texturedCount > OVERVIEW_LARGE_THRESHOLD)
        ? (uint32_t)OVERVIEW_LARGE_TEX_SIZE
        : (uint32_t)OVERVIEW_TEX_SIZE;
    if (_overviewPool && _overviewPool.texSize != targetTexSize) {
        _overviewPool = nil;
    }
    if (!_overviewPool) {
        uint32_t bank0 = (minNeed <= OVERVIEW_BANK_SLICES) ? minNeed : ((minNeed > OVERVIEW_MAX_BANKS * OVERVIEW_BANK_SLICES) ? 2048u : (uint32_t)OVERVIEW_BANK_SLICES);
        _overviewPool = [[MetalTexturePool alloc] initWithDevice:_device
                                                         texSize:targetTexSize
                                                   initialSlices:bank0
                                                        maxBanks:OVERVIEW_MAX_BANKS];
    }
    while (_overviewPool && _overviewPool.capacity < minNeed && _overviewPool.bankCount < _overviewPool.maxBanks) {
        uint32_t remaining = minNeed - _overviewPool.capacity;
        uint32_t nextSlices = (remaining > OVERVIEW_BANK_SLICES) ? 2048u : (uint32_t)OVERVIEW_BANK_SLICES;
        if (![_overviewPool addBankWithSlices:nextSlices device:_device]) break;
    }
    return _overviewPool;
}

- (MetalTexturePool *)ensureOverviewPool {
    return [self ensureOverviewPoolForMinCapacity:[self targetOverviewCapacityForCount:_texturedItemCount]];
}

// Off-main-thread Metal detail bank allocation: `MTLDevice newTextureWithDescriptor:` is
// thread-safe, so allocating 21 MiB 512x512 mipmapped banks on `_decodeQueue` eliminates
// 25-70ms Apple Silicon GPU allocation hitches during zoom/pan completely.
- (void)requestAsyncDetailBankAlloc {
    if (_tornDown || !_active || !_device || _detailBankAllocInFlight) return;
    if (_detailPool && _detailPool.bankCount >= _detailPool.maxBanks) return;
    _detailBankAllocInFlight = YES;
    id<MTLDevice> dev = _device;
    __weak MetalCanvasView *weakSelf = self;
    dispatch_async(_decodeQueue, ^{
        id<MTLTexture> tex = [MetalTexturePool createBankTextureWithDevice:dev
                                                                   texSize:DETAIL_TEX_SIZE
                                                                    slices:DETAIL_BANK_SLICES];
        dispatch_async(dispatch_get_main_queue(), ^{
            MetalCanvasView *s = weakSelf;
            if (!s) return;
            s->_detailBankAllocInFlight = NO;
            if (atomic_load_explicit(&s->_tornDown, memory_order_acquire) || !s->_active || !tex) return;
            if (!s->_detailPool) {
                s->_detailPool = [[MetalTexturePool alloc] initWithPreallocatedBank:tex
                                                                            texSize:DETAIL_TEX_SIZE
                                                                           maxBanks:DETAIL_MAX_BANKS];
            } else if (s->_detailPool.bankCount < s->_detailPool.maxBanks) {
                [s->_detailPool appendPreallocatedBankTexture:tex];
            }
            [s markDirtyCoalesced];
        });
    });
}

- (MetalTexturePool *)ensureDetailPool {
    if (!_device) return nil;
    if (!_detailPool) {
        [self requestAsyncDetailBankAlloc];
    }
    return _detailPool;
}

// Reclaims idle 512x512 detail texture banks (~21-85 MiB) after the user returns to
// overview zoom for >= 4 seconds, freeing unified GPU RAM cleanly with zero visible pop.
- (void)scheduleIdleDetailReclaimIfNeeded {
    if (_detailReclaimScheduled || !_detailPool || _tornDown || !_active) return;
    _detailReclaimScheduled = YES;
    __weak MetalCanvasView *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4500 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        MetalCanvasView *s = weakSelf;
        if (!s) return;
        s->_detailReclaimScheduled = NO;
        if (atomic_load_explicit(&s->_tornDown, memory_order_acquire) || !s->_active || !s->_detailPool) return;
        double idleAge = nowSec() - s->_lastDetailUsedSec;
        if (idleAge < 4.0) {
            [s scheduleIdleDetailReclaimIfNeeded];
            return;
        }
        if (s->_detailBankAllocInFlight || s->_pendingDecodes.count > 0) {
            [s scheduleIdleDetailReclaimIfNeeded];
            return;
        }
        uint64_t completedSeq = atomic_load_explicit(&s->_completedFrameSeq, memory_order_acquire);
        if (completedSeq < s->_frameSeq) {
            [s scheduleIdleDetailReclaimIfNeeded];
            return;
        }
        s->_detailPool = nil;
        [s->_stripMetaCache removeAllObjects];
        malloc_zone_pressure_relief(NULL, 0);
    });
}

// ============================================================================
// Display Link Management (Demand-Driven 120Hz, Auto-Pauses After 3 Idle Frames)
// ============================================================================

- (void)ensureDisplayLink {
    if (_tornDown) return;
    CAMetalLayer *layer = [self ensureMetalLayerConfigured];
    if (!layer || !layer.device || !self.window) return;
    [self syncDrawableSize];

#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
    if (!_presentsWithTransaction) {
        if (@available(macOS 14.0, *)) {
            if (!_metalDisplayLink) {
                MetalDisplayLinkProxy *proxy = [MetalDisplayLinkProxy new];
                proxy.target = self;
                CAMetalDisplayLink *link = [[CAMetalDisplayLink alloc] initWithMetalLayer:layer];
                link.delegate = proxy;
                link.preferredFrameRateRange = CAFrameRateRangeMake(60.0f, 120.0f, 120.0f);
                link.preferredFrameLatency = 1.0f;
                link.paused = !_dirty;
                [link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
                _metalDisplayLinkProxy = proxy;
                _metalDisplayLink = link;
            }
            return;
        }
    }
#endif
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    if (!_cvDisplayLink) {
        if (CVDisplayLinkCreateWithActiveCGDisplays(&_cvDisplayLink) == kCVReturnSuccess && _cvDisplayLink) {
            CVDisplayLinkSetOutputCallback(_cvDisplayLink, cvDisplayLinkCallback, (__bridge void *)self);
        }
    }
#pragma clang diagnostic pop
}

- (void)stopDisplayLink {
#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
    if (@available(macOS 14.0, *)) {
        if (_metalDisplayLink) {
            CAMetalDisplayLink *link = (CAMetalDisplayLink *)_metalDisplayLink;
            link.paused = YES;
            link.delegate = nil;
            [link invalidate];
            _metalDisplayLink = nil;
            _metalDisplayLinkProxy = nil;
        }
    }
#endif
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    if (_cvDisplayLink) {
        CVDisplayLinkStop(_cvDisplayLink);
        CVDisplayLinkRelease(_cvDisplayLink);
        _cvDisplayLink = NULL;
    }
#pragma clang diagnostic pop
    atomic_store_explicit(&_cvTickPending, false, memory_order_release);
}

- (void)setDisplayLinkPaused:(BOOL)paused {
#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
    if (@available(macOS 14.0, *)) {
        if (_metalDisplayLink) {
            ((CAMetalDisplayLink *)_metalDisplayLink).paused = paused;
            return;
        }
    }
#endif
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    if (_cvDisplayLink) {
        if (paused) {
            if (CVDisplayLinkIsRunning(_cvDisplayLink)) CVDisplayLinkStop(_cvDisplayLink);
        } else {
            if (!CVDisplayLinkIsRunning(_cvDisplayLink)) CVDisplayLinkStart(_cvDisplayLink);
        }
    }
#pragma clang diagnostic pop
}

- (BOOL)syncFrameWithObservedHost {
    if (!_observedHost) return NO;
    NSRect b = _observedHost.bounds;
    if (b.size.width >= 1.0 && b.size.height >= 1.0 && !NSEqualRects(self.frame, b)) {
        self.frame = b;
        return YES;
    }
    return NO;
}

- (void)scheduleTransactionDirtyWatchdog {
    if (_dirtyWatchdogPending || _tornDown || !_active) return;
    _dirtyWatchdogPending = YES;
    __weak MetalCanvasView *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(32 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        MetalCanvasView *s = weakSelf;
        if (!s) return;
        s->_dirtyWatchdogPending = NO;
        if (s->_tornDown || !s->_active || !s->_dirty || !s->_presentsWithTransaction) return;
        if (!s.window) {
            if (s->_hostTestId.length > 0) [s attachToHostTestId:s->_hostTestId retry:20];
            return;
        }
        [s syncFrameWithObservedHost];
        [s syncDrawableSize];
        CAMetalLayer *layer = [s ensureMetalLayerConfigured];
        if (layer) [layer setNeedsDisplay];
    });
}

- (void)scheduleMotionSettleWake {
    if (_motionSettleWakeScheduled || _tornDown || !_active) return;
    _motionSettleWakeScheduled = YES;
    __weak MetalCanvasView *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(135 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        MetalCanvasView *s = weakSelf;
        if (!s) return;
        s->_motionSettleWakeScheduled = NO;
        if (!atomic_load_explicit(&s->_tornDown, memory_order_acquire) && s->_active) {
            [s markDirty];
        }
    });
}

// Coalesced wakeup for non-camera events (async tile decodes, label atlas continuation, GPU retire).
// Prevents committing a second CATransaction within the same 8.33ms 120Hz vsync interval, which
// otherwise exhausts CAMetalLayer drawables and stalls the main thread in nextDrawable/WindowServer IPC.
- (void)markDirtyCoalesced {
    if (_tornDown || !_active) return;
    double now = nowSec();
    if ((now - _lastCameraChangeSec) < 0.12) {
        [self scheduleMotionSettleWake];
        return;
    }
    double sinceRender = now - _lastRenderSec;
    if (_presentsWithTransaction && sinceRender >= 0.0 && sinceRender < 0.0072) {
        if (_coalescedDirtyPending) return;
        _coalescedDirtyPending = YES;
        int64_t delayNs = (int64_t)((0.0082 - sinceRender) * (double)NSEC_PER_SEC);
        if (delayNs < (int64_t)(1 * NSEC_PER_MSEC)) delayNs = (int64_t)(1 * NSEC_PER_MSEC);
        __weak MetalCanvasView *weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delayNs), dispatch_get_main_queue(), ^{
            MetalCanvasView *s = weakSelf;
            if (!s) return;
            s->_coalescedDirtyPending = NO;
            if (!atomic_load_explicit(&s->_tornDown, memory_order_acquire) && s->_active) {
                [s markDirty];
            }
        });
        return;
    }
    [self markDirty];
}

- (void)markDirty {
    if (_tornDown || !_active) return;
    _dirty = YES;
    _idleFrames = 0;
    if (!self.window) {
        if (_hostTestId.length > 0 && !self.superview && !_reattachPending) {
            _reattachPending = YES;
            NSString *hostId = [_hostTestId copy];
            __weak MetalCanvasView *weakSelf = self;
            dispatch_async(dispatch_get_main_queue(), ^{
                MetalCanvasView *s = weakSelf;
                if (!s) return;
                s->_reattachPending = NO;
                if (!s->_tornDown && s->_active && !s.window && !s.superview) {
                    [s attachToHostTestId:hostId retry:30];
                }
            });
        }
        return;
    }
    if (_presentsWithTransaction) {
        CAMetalLayer *layer = [self ensureMetalLayerConfigured];
        [layer setNeedsDisplay];
        [self scheduleTransactionDirtyWatchdog];
    } else {
        [self ensureDisplayLink];
        [self setDisplayLinkPaused:NO];
    }
}

- (void)displayMetalLayer:(CALayer *)layer {
    if (_tornDown || !_active || !self.window) return;
    if (![layer isKindOfClass:CAMetalLayer.class]) return;
    CAMetalLayer *metalLayer = (CAMetalLayer *)layer;
    [self syncFrameWithObservedHost];
    [self syncDrawableSize];
    if (metalLayer.drawableSize.width < 1.0 || metalLayer.drawableSize.height < 1.0) {
        _dirty = YES;
        [self scheduleTransactionDirtyWatchdog];
        return;
    }
    @autoreleasepool {
        id<CAMetalDrawable> drawable = [metalLayer nextDrawable];
        if (!drawable) {
            _dirty = YES;
            [self scheduleTransactionDirtyWatchdog];
            return;
        }
        _dirty = NO;
        _idleFrames = 0;
        [self drainReadyUploadsWithBudget:64];
        [self renderWithDrawable:drawable];
    }
}

- (void)syncDrawableSize {
    CAMetalLayer *layer = [self ensureMetalLayerConfigured];
    if (!layer) return;
    CGFloat scale = self.window.backingScaleFactor;
    if (scale < 1.0) {
        scale = NSScreen.mainScreen ? NSScreen.mainScreen.backingScaleFactor : 2.0;
    }
    if (scale < 1.0) scale = 2.0;

    NSSize sz = self.bounds.size;
    CGSize targetPx = CGSizeMake(fmax(1.0, round(sz.width * scale)), fmax(1.0, round(sz.height * scale)));
    if (fabs(layer.contentsScale - scale) > 0.01) {
        layer.contentsScale = scale;
        _dirty = YES;
    }
    if (fabs(layer.drawableSize.width - targetPx.width) > 0.5 ||
        fabs(layer.drawableSize.height - targetPx.height) > 0.5) {
        layer.drawableSize = targetPx;
        _dirty = YES;
    }
}

// GPU-instanced label builder invoked inside `renderWithDrawable:` (Pass 3).
// Draws up to 256 visible labels + status dots in 1 instanced draw call (0 CATextLayers, 0 CATransactions).
// Iterates only spatially-culled visible candidates + unattached (race/ref) labels: O(visible) instead of O(N).
- (NSUInteger)buildVisibleLabelInstancesWithCandidates:(NSArray<SceneFrameItem *> *)candidates
                                                   vpW:(double)vpW
                                                   vpH:(double)vpH
                                          backingScale:(CGFloat)backingScale
                                                  zoom:(double)z
                                                  panX:(double)panX
                                                  panY:(double)panY
                                               originX:(double)originX
                                               originY:(double)originY
                                              inMotion:(BOOL)inMotion
                                        outNeedsRedraw:(BOOL *)outNeedsRedraw {
    if (outNeedsRedraw) *outNeedsRedraw = NO;
    if (!_active || !_hasCamera || !_sceneLabels.count || !_labelAtlas || !_labelPipeline) return 0;
    // O(1) early-exit at overview zoom when no label can reach visibility threshold.
    if (!_hasForceOpaqueLabels && _maxLabelWorldWidth * z <= _minLabelFadeStart) return 0;

    if (_labelAtlasNeedsReset) {
        [_labelAtlas resetForScale:backingScale];
        _labelAtlasNeedsReset = NO;
    }

    static const CGFloat kLabelH = 17.0;
    static const CGFloat kDotSize = 6.0;
    static const NSUInteger kMaxVisibleLabels = 256;
    const NSUInteger maxRasterPerFrame = inMotion ? 4 : 8;

    uint32_t defRgba = _labelDefaultRgba ? _labelDefaultRgba : (_darkMode ? 0x9A9AA0FFu : 0x737378FFu);
    uint32_t accRgba = _labelAccentRgba ? _labelAccentRgba : _accentRgba;

    __block NSUInteger instCount = 0;
    __block NSUInteger drawnLabels = 0;
    __block NSUInteger rasterCount = 0;

    void (^emitLabel)(SceneLabelItem *, BOOL) = ^(SceneLabelItem *lbl, BOOL marqueeSelected) {
        if (!lbl || drawnLabels >= kMaxVisibleLabels) return;
        if (lbl->hiddenByDrag || lbl->hiddenByRename) return;

        double sx = (lbl->x - originX) * z + panX;
        double sy = (lbl->y - originY) * z + panY;
        double sw = lbl->w * z;
        if (sx + sw < -24.0 || sx > vpW + 24.0 || sy < -4.0 || sy - lbl->yOffset > vpH + 24.0) {
            return;
        }
        double fadeStart = lbl->fadeStart > 0.0 ? lbl->fadeStart : 58.0;
        double fadeSpan = lbl->fadeSpan > 0.0 ? lbl->fadeSpan : 16.0;
        float alpha = lbl->forceOpaque
            ? 1.0f
            : (float)fmin(1.0, fmax(0.0, (sw - fadeStart) / fadeSpan));
        if (alpha <= 0.01f) return;

        double reserve = 0.0;
        if (lbl->trailingFadeStart > 0.0 && lbl->trailingReserve > 0.0) {
            double ramp = fmin(1.0, fmax(0.0, (sw - (lbl->trailingFadeStart - 16.0)) / 20.0));
            reserve = lbl->trailingReserve * ramp;
        }
        double availW = floor(sw - lbl->insetX - reserve - 2.0);
        if (availW < 16.0) return;

        double fullW = ceil(lbl->naturalWidth) + 2.0;
        double targetW;
        if (fullW <= availW) {
            targetW = fullW;
        } else {
            // Quantize truncated widths to 16pt buckets so pinch-zoom reuses cached atlas glyphs smoothly.
            targetW = fmax(16.0, floor(availW / 16.0) * 16.0);
        }
        targetW = fmin(targetW, fmin(fmax(16.0, vpW), 1020.0));

        BOOL wantAccent = (_marqueeActive && lbl->isPageFrameLabel) ? marqueeSelected : lbl->accent;
        uint32_t wantRgba = lbl->textRgba ? lbl->textRgba : (wantAccent ? accRgba : defRgba);
        NSString *atlasKey = lbl->cachedAtlasKey;
        if (!atlasKey || lbl->cachedTargetW != targetW || lbl->cachedWantRgba != wantRgba) {
            if (lbl->attributed && lbl->contentKey.length > 0) {
                atlasKey = [NSString stringWithFormat:@"r|%.0f|%@", targetW, lbl->contentKey];
            } else {
                atlasKey = [NSString stringWithFormat:@"p|%u|%.0f|%@", wantRgba, targetW, lbl->text];
            }
            lbl->cachedAtlasKey = atlasKey;
            lbl->cachedTargetW = targetW;
            lbl->cachedWantRgba = wantRgba;
        }

        LabelAtlasEntry entry;
        BOOL didRaster = NO;
        BOOL atlasFull = NO;
        BOOL allowRaster = (rasterCount < maxRasterPerFrame);
        BOOL ok = [_labelAtlas lookupOrRasterizeKey:atlasKey
                                               text:lbl->text
                                         attributed:lbl->attributed
                                           textRgba:wantRgba
                                            targetW:(CGFloat)targetW
                                            heightH:kLabelH
                                       backingScale:backingScale
                                        allowRaster:allowRaster
                                           canReset:(instCount == 0)
                                           outEntry:&entry
                                       didRasterize:&didRaster
                                          atlasFull:&atlasFull];
        if (didRaster) rasterCount++;
        if (!ok) {
            if (atlasFull) {
                _labelAtlasNeedsReset = YES;
                if (outNeedsRedraw) *outNeedsRedraw = YES;
                drawnLabels = kMaxVisibleLabels;
                return;
            }
            if (!allowRaster && outNeedsRedraw) *outNeedsRedraw = YES;
            return;
        }

        double topY = sy - lbl->yOffset + lbl->topPad;
        float lx = (float)(round((sx + lbl->insetX) * backingScale) / backingScale);
        float ly = (float)(round(topY * backingScale) / backingScale);

        if (!ensureArrayCapacity((void **)&_labelInstScratch, &_labelInstCap, instCount + 2, sizeof(GpuLabelInstance))) {
            drawnLabels = kMaxVisibleLabels;
            return;
        }

        GpuLabelInstance li;
        li.qx = lx;
        li.qy = ly;
        li.qw = entry.drawW;
        li.qh = entry.drawH;
        li.ux = entry.uvX;
        li.uy = entry.uvY;
        li.uw = entry.uvW;
        li.uh = entry.uvH;
        li.opacity = alpha;
        li.flags = 0u;
        li._pad0 = 0.0f;
        li._pad1 = 0.0f;
        _labelInstScratch[instCount++] = li;

        if (lbl->dotRgba != 0) {
            float dr, dg, db, da;
            unpackRgbaLinear(lbl->dotRgba, &dr, &dg, &db, &da);
            double dotTopY = topY + 5.5;
            GpuLabelInstance di;
            di.qx = (float)(round((sx + 2.0) * backingScale) / backingScale);
            di.qy = (float)(round(dotTopY * backingScale) / backingScale);
            di.qw = (float)kDotSize;
            di.qh = (float)kDotSize;
            di.ux = dr;
            di.uy = dg;
            di.uw = db;
            di.uh = da;
            di.opacity = alpha;
            di.flags = 1u;
            di._pad0 = 0.0f;
            di._pad1 = 0.0f;
            _labelInstScratch[instCount++] = di;
        }

        drawnLabels++;
    };

    double mx0 = _marqueeX, my0 = _marqueeY;
    double mx1 = _marqueeX + _marqueeW, my1 = _marqueeY + _marqueeH;
    for (SceneFrameItem *item in candidates) {
        if (drawnLabels >= kMaxVisibleLabels) break;
        if (item->attachedLabel) {
            BOOL hit = _marqueeActive && !item->useWorldCoords &&
                ![_stateWorking containsObject:item->ownerFrameId] &&
                item->x < mx1 && item->x + item->w > mx0 &&
                item->y < my1 && item->y + item->h > my0;
            emitLabel(item->attachedLabel, hit);
        }
    }
    for (SceneLabelItem *lbl in _unattachedLabels) {
        if (drawnLabels >= kMaxVisibleLabels) break;
        emitLabel(lbl, NO);
    }

    return instCount;
}

- (void)updateViewportRectCache {
    if (_tornDown) return;
    // Register enclosing canvas-viewport (up to 3 superview hops — O(1), zero DFS!)
    NSView *vp = self;
    NSView *cur = self;
    for (int depth = 0; depth < 4 && cur; ++depth) {
        if ([cur.accessibilityIdentifier isEqualToString:@"canvas-viewport"]) {
            vp = cur;
            break;
        }
        cur = cur.superview;
    }
    registerViewQuartzRect(vp, @"canvas-viewport");
    registerViewQuartzRect(vp, @"canvas-backdrop");
}

- (void)detachHostObserver {
    if (_observedHost) {
        [[NSNotificationCenter defaultCenter] removeObserver:self name:NSViewFrameDidChangeNotification object:_observedHost];
        _observedHost = nil;
    }
}

- (void)hostFrameDidChange:(__unused NSNotification *)note {
    if (_tornDown || !_observedHost) return;
    NSRect b = _observedHost.bounds;
    if (b.size.width >= 1.0 && b.size.height >= 1.0 && !NSEqualRects(self.frame, b)) {
        self.frame = b;
    }
    [self syncDrawableSize];
    [self updateViewportRectCache];
    [self markDirty];
}

- (void)attachToHostTestId:(NSString *)hostTestId retry:(int)retriesLeft {
    if (_tornDown || !hostTestId.length) return;
    _hostTestId = [hostTestId copy];
    NSView *host = (_observedHost && _observedHost.window && [_observedHost.accessibilityIdentifier isEqualToString:hostTestId])
        ? _observedHost
        : findViewInAppWindows(hostTestId, NO);
    if (!host) {
        if (retriesLeft > 0) {
            __weak MetalCanvasView *weakSelf = self;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(16 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                [weakSelf attachToHostTestId:hostTestId retry:(retriesLeft - 1)];
            });
        }
        return;
    }
    if (_observedHost != host || self.superview != host) {
        [self detachHostObserver];
        _observedHost = host;
        host.postsFrameChangedNotifications = YES;
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(hostFrameDidChange:)
                                                     name:NSViewFrameDidChangeNotification
                                                   object:host];
        [self removeFromSuperview];
        NSRect b = host.bounds;
        self.frame = (b.size.width >= 1.0 && b.size.height >= 1.0) ? b : NSMakeRect(0.0, 0.0, 1.0, 1.0);
        self.autoresizingMask = 0;
        [host addSubview:self positioned:NSWindowBelow relativeTo:nil];
    } else {
        NSRect b = host.bounds;
        if (b.size.width >= 1.0 && b.size.height >= 1.0 && !NSEqualRects(self.frame, b)) {
            self.frame = b;
        }
    }
    [self syncDrawableSize];
    [self updateViewportRectCache];
    if (_observedHost.superview) {
        unregisterCanvasWebViewDrags(_observedHost.superview);
    }
    if (!_presentsWithTransaction) [self ensureDisplayLink];
    [self markDirty];
}

- (void)detachWindowObservers {
    if (_observedWindow) {
        NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
        [nc removeObserver:self name:NSWindowDidMoveNotification object:_observedWindow];
        [nc removeObserver:self name:NSWindowDidResizeNotification object:_observedWindow];
        [nc removeObserver:self name:NSWindowDidChangeScreenNotification object:_observedWindow];
        [nc removeObserver:self name:NSWindowDidMiniaturizeNotification object:_observedWindow];
        [nc removeObserver:self name:NSWindowDidDeminiaturizeNotification object:_observedWindow];
        _observedWindow = nil;
    }
}

- (void)windowGeometryChanged:(__unused NSNotification *)note {
    BOOL resized = [self syncFrameWithObservedHost];
    [self syncDrawableSize];
    [self updateViewportRectCache];
    if (resized || _dirty) [self markDirty];
}

- (void)viewDidMoveToWindow {
    [super viewDidMoveToWindow];
    [self detachWindowObservers];
    if (_tornDown) return;

    NSWindow *win = self.window;
    if (win) {
        maybe_move_window_to_secondary_display((__bridge void *)win);
        _observedWindow = win;
        NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
        [nc addObserver:self selector:@selector(windowGeometryChanged:) name:NSWindowDidMoveNotification object:win];
        [nc addObserver:self selector:@selector(windowGeometryChanged:) name:NSWindowDidResizeNotification object:win];
        [nc addObserver:self selector:@selector(windowGeometryChanged:) name:NSWindowDidChangeScreenNotification object:win];
        [nc addObserver:self selector:@selector(windowGeometryChanged:) name:NSWindowDidMiniaturizeNotification object:win];
        [nc addObserver:self selector:@selector(windowGeometryChanged:) name:NSWindowDidDeminiaturizeNotification object:win];
        [self syncDrawableSize];
        [self updateViewportRectCache];
        if (!_presentsWithTransaction) [self ensureDisplayLink];
        [self markDirty];
    } else {
        [self stopDisplayLink];
        metal_canvas_register_viewport_rect("canvas-viewport", 0.0, 0.0, 0.0, 0.0, false);
        metal_canvas_register_viewport_rect("canvas-backdrop", 0.0, 0.0, 0.0, 0.0, false);
    }
}

- (void)viewDidChangeBackingProperties {
    [super viewDidChangeBackingProperties];
    [self syncDrawableSize];
    [self updateViewportRectCache];
    [self markDirty];
}

- (void)setFrame:(NSRect)frameRect {
    [super setFrame:frameRect];
    [self syncDrawableSize];
    [self updateViewportRectCache];
    [self markDirty];
}

- (void)setFrameSize:(NSSize)newSize {
    [super setFrameSize:newSize];
    [self syncDrawableSize];
    [self updateViewportRectCache];
    [self markDirty];
}

- (void)layout {
    [super layout];
    [self syncDrawableSize];
    [self updateViewportRectCache];
}

// ============================================================================
// Public Mutation Methods (Main Thread)
// ============================================================================

- (BOOL)isLiveActive {
    return atomic_load_explicit(&_active, memory_order_acquire) &&
           !atomic_load_explicit(&_tornDown, memory_order_acquire);
}

- (void)setCamera:(MetalCamera)camera {
    if (_tornDown) return;
    if (_hasCamera &&
        fabs(_camera.pan_x - camera.pan_x) < 1e-6 &&
        fabs(_camera.pan_y - camera.pan_y) < 1e-6 &&
        fabs(_camera.zoom - camera.zoom) < 1e-7 &&
        fabs(_camera.world_origin_x - camera.world_origin_x) < 1e-6 &&
        fabs(_camera.world_origin_y - camera.world_origin_y) < 1e-6) {
        return;
    }
    _camera = camera;
    _hasCamera = YES;
    _lastCameraChangeSec = nowSec();
    // Do NOT sync labels eagerly here: panX/panY/zoom arrive as 3 sequential animated prop updates.
    // Syncing once inside `displayMetalLayer:` / display-link render guarantees atomic (panX, panY, zoom)
    // locked 1:1 with the Metal drawable in the exact same CoreAnimation transaction (zero torn frames/flash).
    [self markDirty];
}

- (void)setMarqueeActive:(BOOL)active x:(double)x y:(double)y w:(double)w h:(double)h {
    if (_tornDown) return;
    if (!active) {
        if (!_marqueeActive) return;
        _marqueeActive = NO;
        _marqueeX = 0.0;
        _marqueeY = 0.0;
        _marqueeW = 0.0;
        _marqueeH = 0.0;
        [self markDirty];
        return;
    }
    double nw = fmax(0.0, w);
    double nh = fmax(0.0, h);
    if (_marqueeActive &&
        fabs(_marqueeX - x) < 1e-3 &&
        fabs(_marqueeY - y) < 1e-3 &&
        fabs(_marqueeW - nw) < 1e-3 &&
        fabs(_marqueeH - nh) < 1e-3) {
        return;
    }
    _marqueeActive = YES;
    _marqueeX = x;
    _marqueeY = y;
    _marqueeW = nw;
    _marqueeH = nh;
    [self markDirty];
}

- (void)setDarkMode:(BOOL)dark canvasBg:(uint32_t)canvasBg cardBg:(uint32_t)cardBg border:(uint32_t)border accent:(uint32_t)accent {
    if (_tornDown) return;
    if (_darkMode == dark &&
        _canvasBgRgba == canvasBg &&
        _cardBgRgba == cardBg &&
        _borderRgba == border &&
        _accentRgba == accent) {
        return;
    }
    _darkMode = dark;
    _canvasBgRgba = canvasBg;
    _cardBgRgba = cardBg;
    _borderRgba = border;
    _accentRgba = accent;
    _labelAtlasNeedsReset = YES;
    [self markDirty];
}

- (void)setCanvasActive:(BOOL)active {
    if (_tornDown) return;
    atomic_store_explicit(&_active, active ? true : false, memory_order_release);
    self.hidden = !active;
    os_unfair_lock_lock(&gActiveMetalViewLock);
    if (active) {
        gActiveMetalCanvasView = self;
    } else if (gActiveMetalCanvasView == self && gLiveMetalViews) {
        MetalCanvasView *fallback = nil;
        for (MetalCanvasView *v in gLiveMetalViews) {
            if (v && v != self && [v isLiveActive]) {
                fallback = v;
                break;
            }
        }
        gActiveMetalCanvasView = fallback;
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);
    if (!active) {
        _dirty = NO;
        _marqueeActive = NO;
        [self setDisplayLinkPaused:YES];
        os_unfair_lock_lock(&_readyUploadLock);
        [_readyPackets removeAllObjects];
        os_unfair_lock_unlock(&_readyUploadLock);
        [_pendingDecodes removeAllObjects];
        // Release detail texture pool and shrink inactive CAMetalLayer drawables when canvas
        // is hidden (Play mode / Projects launcher / inactive tab), freeing ~80-165 MB of GPU RAM.
        _detailPool = nil;
        [_stripMetaCache removeAllObjects];
        if ([self.layer isKindOfClass:CAMetalLayer.class]) {
            ((CAMetalLayer *)self.layer).drawableSize = CGSizeMake(1.0, 1.0);
        }
        malloc_zone_pressure_relief(NULL, 0);
    } else {
        if (_hostTestId.length > 0 && (!self.superview || !self.window)) {
            [self attachToHostTestId:_hostTestId retry:30];
        } else {
            [self syncFrameWithObservedHost];
        }
        [self prewarmCachedOverviewsSyncForItems:_sceneItems];
        [self markDirty];
    }
}

- (void)setPresentsWithTransactionEnabled:(BOOL)enabled {
    if (_tornDown) return;
    if (_presentsWithTransaction == enabled) return;
    _presentsWithTransaction = enabled;
    [self stopDisplayLink];
    CAMetalLayer *layer = [self ensureMetalLayerConfigured];
    if (layer) layer.presentsWithTransaction = enabled;
    [self markDirty];
}

- (void)invalidateSnapshotKey:(NSString *)snapshotKey {
    if (_tornDown) return;
    if (!snapshotKey.length) {
        [_overviewPool clearAll];
        [_detailPool clearAll];
        [_stripMetaCache removeAllObjects];
        [_negativeRetryUntil removeAllObjects];
        [self markDirty];
        return;
    }
    [_overviewPool evictMatchingSubstring:snapshotKey];
    [_detailPool evictMatchingSubstring:snapshotKey];

    NSArray<NSString *> *metaKeys = [_stripMetaCache.allKeys copy];
    for (NSString *k in metaKeys) {
        if ([k containsString:snapshotKey]) [_stripMetaCache removeObjectForKey:k];
    }
    NSArray<NSString *> *negKeys = [_negativeRetryUntil.allKeys copy];
    for (NSString *k in negKeys) {
        if ([k containsString:snapshotKey]) [_negativeRetryUntil removeObjectForKey:k];
    }
    [self markDirty];
}

// Non-evicting wakeup: clears negative retry & fallback strip metadata when overview.jpg or
// -rN.png strips land on disk, without evicting already-resident GPU textures (zero flash!).
- (void)notifySnapshotAvailable:(NSString *)snapshotKey {
    if (_tornDown) return;
    if (!snapshotKey.length) {
        [_stripMetaCache removeAllObjects];
        [_negativeRetryUntil removeAllObjects];
        [self markDirtyCoalesced];
        return;
    }
    NSArray<NSString *> *metaKeys = [_stripMetaCache.allKeys copy];
    for (NSString *k in metaKeys) {
        if ([k containsString:snapshotKey]) [_stripMetaCache removeObjectForKey:k];
    }
    NSArray<NSString *> *negKeys = [_negativeRetryUntil.allKeys copy];
    for (NSString *k in negKeys) {
        if ([k containsString:snapshotKey]) [_negativeRetryUntil removeObjectForKey:k];
    }
    [self markDirtyCoalesced];
}

// Two-stage instant warm-open preload:
// Stage 1: Memory-map `thumbs/<slug>/overview.latlas` and LZ4-decompress + mipgen ALL matching
//          128px tiles across all CPU cores via dispatch_apply (< 15ms for 1,000+ frames!).
// Stage 2: Legacy fallback sync prewarm (up to 32 JPEG items not yet in `.latlas`) + async backfill.
- (void)prewarmCachedOverviewsSyncForItems:(NSArray<SceneFrameItem *> *)items {
    if (_tornDown || !_active || !_device || !items.count) return;

    // Stage 1: mmap overview.latlas bulk load
    if (_cacheRoot.length > 0 && _slug.length > 0) {
        BOOL didPrewarmAtlas = NO;
        @autoreleasepool {
            size_t mapSize = 0;
            void *mapped = overview_atlas_mmap_open(_cacheRoot.UTF8String, _slug.UTF8String, &mapSize);
            if (mapped && mapSize > sizeof(OverviewAtlasHeader)) {
            const uint8_t *base = (const uint8_t *)mapped;
            NSMutableDictionary<NSString *, NSNumber *> *offsetByKey = [NSMutableDictionary dictionaryWithCapacity:items.count];
            size_t off = sizeof(OverviewAtlasHeader);
            BOOL sawCorruptTail = NO;
            while (off + sizeof(OverviewAtlasRecordHeader) <= mapSize) {
                OverviewAtlasRecordHeader rh;
                memcpy(&rh, base + off, sizeof(rh));
                if (rh.rec_magic != OVERVIEW_ATLAS_REC_MAGIC ||
                    rh.raw_len != OVERVIEW_ATLAS_RAW_BYTES ||
                    rh.key_len == 0 || rh.key_len > 255) {
                    sawCorruptTail = YES;
                    break;
                }
                size_t recEnd = off + sizeof(rh) + (size_t)rh.key_len + (size_t)rh.payload_len;
                if (recEnd > mapSize) {
                    sawCorruptTail = YES;
                    break;
                }
                NSString *k = [[NSString alloc] initWithBytes:(base + off + sizeof(rh))
                                                       length:rh.key_len
                                                     encoding:NSUTF8StringEncoding];
                if (k.length > 0) {
                    offsetByKey[k] = @((unsigned long long)off);
                }
                off = recEnd;
            }
            if (sawCorruptTail || off < mapSize) {
                overview_atlas_truncate_corrupt_tail(_cacheRoot.UTF8String, _slug.UTF8String, off);
            }

            if (offsetByKey.count > 0) {
                NSMutableArray<NSString *> *matchOvKeys = [NSMutableArray arrayWithCapacity:MIN(items.count, offsetByKey.count)];
                NSMutableArray<NSNumber *> *matchOffsets = [NSMutableArray arrayWithCapacity:MIN(items.count, offsetByKey.count)];
                NSMutableSet<NSString *> *seen = [NSMutableSet setWithCapacity:MIN(items.count, offsetByKey.count)];
                for (SceneFrameItem *item in items) {
                    if (!item->snapshotKey.length) continue;
                    NSNumber *offNum = offsetByKey[item->snapshotKey];
                    if (!offNum) continue;
                    NSString *ovKey = item->ovPoolKey ?: [@"ov:" stringByAppendingString:item->snapshotKey];
                    if ([seen containsObject:ovKey]) continue;
                    if (_overviewPool && [_overviewPool lookupKey:ovKey frameSeq:_frameSeq outSlot:NULL] >= 0) continue;
                    [seen addObject:ovKey];
                    [matchOvKeys addObject:ovKey];
                    [matchOffsets addObject:offNum];
                }

                NSUInteger hitCount = matchOvKeys.count;
                if (hitCount > 0) {
                    MetalTexturePool *ovPool = [self ensureOverviewPoolForMinCapacity:(uint32_t)MAX(_texturedItemCount, hitCount)];
                    uint32_t dstTexSize = ovPool ? ovPool.texSize : (uint32_t)OVERVIEW_TEX_SIZE;
                    size_t tileMipBytes = mipChainByteSize(dstTexSize);
                    static const NSUInteger kWarmChunkSize = 64;
                    NSUInteger chunkCap = MIN(hitCount, kWarmChunkSize);

                    // Pre-validate every record header up front, then stream in 64-tile chunks using
                    // two flat scratch slabs (~5-9 MiB total vs ~350 MiB of fragmented NSMutableData).
                    OverviewAtlasRecordHeader *recHeaders =
                        (OverviewAtlasRecordHeader *)calloc(hitCount, sizeof(OverviewAtlasRecordHeader));
                    size_t *recPayloadOffsets = (size_t *)calloc(hitCount, sizeof(size_t));
                    uint8_t *rawSlab = (uint8_t *)malloc(chunkCap * (size_t)OVERVIEW_ATLAS_RAW_BYTES);
                    uint8_t *mipSlab = (uint8_t *)malloc(chunkCap * tileMipBytes);
                    uint8_t *chunkOk = (uint8_t *)malloc(chunkCap);
                    if (ovPool && recHeaders && recPayloadOffsets && rawSlab && mipSlab && chunkOk) {
                        for (NSUInteger i = 0; i < hitCount; ++i) {
                            size_t recOff = (size_t)matchOffsets[i].unsignedLongLongValue;
                            if (recOff + sizeof(OverviewAtlasRecordHeader) > mapSize) continue;
                            OverviewAtlasRecordHeader rh;
                            memcpy(&rh, base + recOff, sizeof(rh));
                            size_t pOff = recOff + sizeof(rh) + (size_t)rh.key_len;
                            if (rh.rec_magic != OVERVIEW_ATLAS_REC_MAGIC ||
                                rh.raw_len != OVERVIEW_ATLAS_RAW_BYTES ||
                                pOff + (size_t)rh.payload_len > mapSize ||
                                !isfinite(rh.uv_x) || !isfinite(rh.uv_y) ||
                                !isfinite(rh.uv_w) || !isfinite(rh.uv_h)) {
                                continue;
                            }
                            recHeaders[i] = rh;
                            recPayloadOffsets[i] = pOff;
                        }

                        uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
                        dispatch_queue_t q = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
                        for (NSUInteger chunkStart = 0; chunkStart < hitCount; chunkStart += chunkCap) {
                            NSUInteger chunkLen = MIN(chunkCap, hitCount - chunkStart);
                            memset(chunkOk, 0, chunkLen);
                            dispatch_apply(chunkLen, q, ^(size_t localIdx) {
                                NSUInteger i = chunkStart + (NSUInteger)localIdx;
                                size_t pOff = recPayloadOffsets[i];
                                if (pOff == 0) return;
                                OverviewAtlasRecordHeader rh = recHeaders[i];
                                const uint8_t *payload = base + pOff;
                                uint8_t *rawDst = rawSlab + localIdx * (size_t)OVERVIEW_ATLAS_RAW_BYTES;
                                if (!overview_atlas_decompress_record(
                                        rh.codec, payload, rh.payload_len,
                                        rawDst, rh.raw_len)) {
                                    return;
                                }
                                uint8_t *mipDst = mipSlab + localIdx * tileMipBytes;
                                if (!buildMipChainIntoSlab(rawDst, OVERVIEW_TEX_SIZE, mipDst, dstTexSize)) {
                                    return;
                                }
                                chunkOk[localIdx] = 1;
                            });
                            for (NSUInteger localIdx = 0; localIdx < chunkLen; ++localIdx) {
                                if (!chunkOk[localIdx]) continue;
                                NSUInteger i = chunkStart + localIdx;
                                OverviewAtlasRecordHeader rh = recHeaders[i];
                                int32_t slice = [ovPool allocateSlotForKey:matchOvKeys[i]
                                                                  frameSeq:_frameSeq
                                                         completedFrameSeq:completedSeq
                                                                       uvX:rh.uv_x
                                                                       uvY:rh.uv_y
                                                                       uvW:rh.uv_w
                                                                       uvH:rh.uv_h
                                                                 srcPixelW:rh.src_w
                                                                 srcPixelH:rh.src_h];
                                if (slice >= 0) {
                                    const uint8_t *mipSrc = mipSlab + localIdx * tileMipBytes;
                                    [ovPool uploadRawMipSlab:mipSrc byteLength:tileMipBytes toSlotIndex:slice];
                                }
                            }
                        }
                    }
                    free(recHeaders);
                    free(recPayloadOffsets);
                    free(rawSlab);
                    free(mipSlab);
                    free(chunkOk);
                    didPrewarmAtlas = YES;
                }
            }
            overview_atlas_mmap_close(mapped, mapSize);
        }
        }
        if (didPrewarmAtlas) {
            malloc_zone_pressure_relief(NULL, 0);
        }
    }

    // Stage 2: Legacy fallback for frames/references not yet in `overview.latlas` (capped at 32 sync)
    static const NSUInteger kMaxSyncWarm = 32;
    NSMutableArray<NSString *> *keys = [NSMutableArray arrayWithCapacity:kMaxSyncWarm];
    NSMutableArray<NSString *> *snapKeys = [NSMutableArray arrayWithCapacity:kMaxSyncWarm];
    NSMutableArray<NSString *> *paths = [NSMutableArray arrayWithCapacity:kMaxSyncWarm];
    NSMutableSet<NSString *> *seen = [NSMutableSet setWithCapacity:kMaxSyncWarm];

    for (SceneFrameItem *item in items) {
        if (keys.count >= kMaxSyncWarm) break;
        NSString *baseId = item->snapshotKey.length > 0 ? item->snapshotKey : item->overviewPath;
        if (!baseId.length) continue;
        NSString *ovKey = item->ovPoolKey ?: [@"ov:" stringByAppendingString:baseId];
        if ([seen containsObject:ovKey]) continue;
        if (_overviewPool && [_overviewPool lookupKey:ovKey frameSeq:_frameSeq outSlot:NULL] >= 0) continue;
        NSString *path = item->overviewPath.length > 0
            ? ((access(item->overviewPath.fileSystemRepresentation, R_OK) == 0) ? item->overviewPath : nil)
            : resolveOverviewDiskFile(_cacheRoot, _slug, item->snapshotKey, 0);
        if (!path.length) continue;
        [seen addObject:ovKey];
        [keys addObject:ovKey];
        [snapKeys addObject:(item->snapshotKey ?: @"")];
        [paths addObject:path];
    }
    NSUInteger count = keys.count;
    if (count == 0) return;

    NSString *cacheRootCopy = [_cacheRoot copy];
    NSString *slugCopy = [_slug copy];
    __strong DecodedTileUpload **decoded = (__strong DecodedTileUpload **)calloc(count, sizeof(DecodedTileUpload *));
    if (!decoded) return;
    dispatch_apply(count, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t i) {
        @autoreleasepool {
            CGImageRef img = createThumbnailFromPath(paths[i], OVERVIEW_TEX_SIZE - 1);
            if (!img) return;
            float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
            int32_t sw = 0, sh = 0;
            NSData *bgra = rasterizeCGImageIntoSquareSlot(img, OVERVIEW_TEX_SIZE, &uvX, &uvY, &uvW, &uvH, &sw, &sh);
            CGImageRelease(img);
            if (!bgra) return;
            NSString *sk = snapKeys[i];
            if (sk.length > 0 && cacheRootCopy.length > 0 && slugCopy.length > 0) {
                overview_atlas_append_bgra_async(
                    cacheRootCopy.UTF8String, slugCopy.UTF8String, sk.UTF8String,
                    (const uint8_t *)bgra.bytes, bgra.length, uvX, uvY, uvW, uvH, sw, sh
                );
            }
            NSArray<NSData *> *mips = buildMipChainBGRA8sRGB(bgra, OVERVIEW_TEX_SIZE);
            if (!mips) return;
            DecodedTileUpload *u = [DecodedTileUpload new];
            u->poolId = 0;
            u->cacheKey = keys[i];
            u->mipLevels = mips;
            u->uvX = uvX;
            u->uvY = uvY;
            u->uvW = uvW;
            u->uvH = uvH;
            u->srcPixelW = sw;
            u->srcPixelH = sh;
            decoded[i] = u;
        }
    });

    NSMutableArray<DecodedTileUpload *> *ready = [NSMutableArray arrayWithCapacity:count];
    for (NSUInteger i = 0; i < count; ++i) {
        if (decoded[i]) {
            [ready addObject:decoded[i]];
            decoded[i] = nil;
        }
    }
    free(decoded);
    if (ready.count > 0) {
        [self uploadDecodedBatch:ready markDirty:NO];
    }
}

- (void)appendItemsFromArray:(NSArray *)arr
                       into:(NSMutableArray<SceneFrameItem *> *)outItems
            defaultTileHeight:(int32_t)defaultTileH
                   isRefList:(BOOL)isRefList {
    if (![arr isKindOfClass:NSArray.class]) return;
    for (id obj in arr) {
        if (![obj isKindOfClass:NSDictionary.class]) continue;
        NSDictionary *d = (NSDictionary *)obj;
        if ([d[@"hidden"] boolValue]) continue;
        double w = [d[@"w"] ?: d[@"width"] doubleValue];
        double h = [d[@"h"] ?: d[@"height"] doubleValue];
        if (w <= 0.0 || h <= 0.0) continue;

        SceneFrameItem *item = [SceneFrameItem new];
        item->seqOrder = (uint32_t)outItems.count;
        item->zOrder = [d[@"zOrder"] unsignedIntValue];
        NSString *fid = [d[@"id"] isKindOfClass:NSString.class]
            ? d[@"id"]
            : ([d[@"frameId"] isKindOfClass:NSString.class] ? d[@"frameId"] : @"");
        item->frameId = [fid copy];
        item->ownerFrameId = [fid hasSuffix:@":bezel"]
            ? [[fid substringToIndex:(fid.length - 6)] copy]
            : item->frameId;
        item->receivesSelection = (d[@"selectionTarget"] != nil) ? [d[@"selectionTarget"] boolValue] : YES;
        item->hiddenByDrag = NO;
        item->frameHash = fnv1a64(item->frameId.UTF8String);

        if (d[@"worldX"] != nil && d[@"x"] == nil && d[@"docX"] == nil) {
            item->x = [d[@"worldX"] doubleValue];
            item->y = [d[@"worldY"] doubleValue];
            item->useWorldCoords = YES;
        } else {
            item->x = [d[@"x"] ?: d[@"docX"] doubleValue];
            item->y = [d[@"y"] ?: d[@"docY"] doubleValue];
            item->useWorldCoords = NO;
        }
        item->w = w;
        item->h = h;

        id radVal = d[@"r"] ?: d[@"radius"] ?: d[@"borderRadius"];
        item->radius = radVal ? [radVal doubleValue] : 2.0;

        NSString *key = [d[@"snapshotKey"] isKindOfClass:NSString.class]
            ? d[@"snapshotKey"]
            : ([d[@"key"] isKindOfClass:NSString.class] ? d[@"key"] : @"");
        item->snapshotKey = [key copy];

        NSString *rawOv = [d[@"overviewPath"] isKindOfClass:NSString.class]
            ? d[@"overviewPath"]
            : ([d[@"refPath"] isKindOfClass:NSString.class]
                ? d[@"refPath"]
                : ([d[@"imagePath"] isKindOfClass:NSString.class]
                    ? d[@"imagePath"]
                    : ([d[@"src"] isKindOfClass:NSString.class] ? d[@"src"] : nil)));
        item->overviewPath = [normalizeLocalPath(rawOv) copy];
        NSString *baseId = item->snapshotKey.length > 0 ? item->snapshotKey : item->overviewPath;
        item->ovPoolKey = baseId.length > 0 ? [@"ov:" stringByAppendingString:baseId] : nil;
        item->hiPoolKey = baseId.length > 0 ? [@"hi:" stringByAppendingString:baseId] : nil;

        if ([d[@"tilePaths"] isKindOfClass:NSArray.class]) {
            NSMutableArray<NSString *> *tp = [NSMutableArray array];
            for (id s in (NSArray *)d[@"tilePaths"]) {
                if ([s isKindOfClass:NSString.class]) [tp addObject:s];
            }
            item->tilePaths = tp;
        }

        int32_t th = [d[@"tileHeight"] intValue];
        item->tileHeight = (th > 0) ? th : defaultTileH;
        int32_t tc = [d[@"tileCount"] intValue];
        if (tc > 0) {
            item->tileCount = tc;
        } else if (item->tilePaths.count > 0) {
            item->tileCount = (int32_t)item->tilePaths.count;
        } else if (item->snapshotKey.length > 0 && !isRefList) {
            item->tileCount = MAX(1, (int32_t)ceil(h / (double)item->tileHeight));
        } else {
            item->tileCount = 0;
        }

        id bgVal = d[@"backgroundRgba"] ?: d[@"bgRgba"] ?: d[@"bg"] ?: d[@"background"];
        if (bgVal && ![bgVal isKindOfClass:NSNull.class]) {
            if ([bgVal isKindOfClass:NSNumber.class]) {
                uint32_t parsedBg = [(NSNumber *)bgVal unsignedIntValue];
                if ((parsedBg & 0xFFu) != 0) {
                    item->bgRgba = parsedBg;
                    item->hasCustomBg = YES;
                }
            } else {
                item->bgRgba = parseColorValue(bgVal, _cardBgRgba);
                item->hasCustomBg = YES;
            }
        }
        id bdVal = d[@"borderRgba"] ?: d[@"border"];
        if (bdVal && ![bdVal isKindOfClass:NSNull.class]) {
            if ([bdVal isKindOfClass:NSNumber.class]) {
                uint32_t parsedBd = [(NSNumber *)bdVal unsignedIntValue];
                if ((parsedBd & 0xFFu) != 0) {
                    item->borderRgba = parsedBd;
                    item->hasCustomBorder = YES;
                }
            } else {
                item->borderRgba = parseColorValue(bdVal, _borderRgba);
                item->hasCustomBorder = YES;
            }
        }

        uint32_t flags = [d[@"flags"] unsignedIntValue];
        if ([d[@"selected"] boolValue]) flags |= METAL_FRAME_SELECTED;
        if ([d[@"hovered"] boolValue]) flags |= METAL_FRAME_HOVERED;
        if ([d[@"working"] boolValue]) flags |= METAL_FRAME_WORKING;
        if ([d[@"liveCovered"] boolValue] || [d[@"live"] boolValue]) flags |= METAL_FRAME_LIVE_COVERED;
        if (isRefList || [d[@"isReference"] boolValue] ||
            ([d[@"kind"] isKindOfClass:NSString.class] && [d[@"kind"] isEqualToString:@"reference"])) {
            flags |= METAL_FRAME_IS_REFERENCE;
        }
        if ([d[@"isRace"] boolValue] ||
            ([d[@"kind"] isKindOfClass:NSString.class] && [d[@"kind"] isEqualToString:@"race"])) {
            flags |= METAL_FRAME_IS_RACE;
        }
        item->flags = flags;
        [outItems addObject:item];
    }
}

- (void)setSceneJson:(NSString *)json cacheRoot:(NSString *)cacheRoot slug:(NSString *)slug {
    if (_tornDown) return;
    BOOL metaSame = ((cacheRoot.length == 0) || [_cacheRoot isEqualToString:cacheRoot])
        && ((slug.length == 0) || [_slug isEqualToString:slug]);
    if (metaSame && _lastSceneJson && json && [_lastSceneJson isEqualToString:json]) {
        return;
    }
    _lastSceneJson = [json copy];
    if (cacheRoot.length > 0) _cacheRoot = [cacheRoot copy];
    if (slug.length > 0) _slug = [slug copy];
    if (!json.length) {
        _sceneItems = @[];
        _sceneLabels = @[];
        [_unattachedLabels removeAllObjects];
        _maxLabelWorldWidth = 0.0;
        _minLabelFadeStart = 58.0;
        _hasForceOpaqueLabels = NO;
        [_itemsByOwnerId removeAllObjects];
        [_labelsById removeAllObjects];
        [_spatialGrid removeAllObjects];
        [self markDirty];
        return;
    }

    NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
    id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (!parsed) return;

    NSMutableArray<SceneFrameItem *> *items = [NSMutableArray array];
    int32_t defaultTileH = DEFAULT_TILE_H;

    if ([parsed isKindOfClass:NSArray.class]) {
        [self appendItemsFromArray:(NSArray *)parsed into:items defaultTileHeight:defaultTileH isRefList:NO];
    } else if ([parsed isKindOfClass:NSDictionary.class]) {
        NSDictionary *root = (NSDictionary *)parsed;
        if ([root[@"cacheRoot"] isKindOfClass:NSString.class] && ((NSString *)root[@"cacheRoot"]).length > 0) {
            _cacheRoot = [root[@"cacheRoot"] copy];
        }
        if ([root[@"slug"] isKindOfClass:NSString.class] && ((NSString *)root[@"slug"]).length > 0) {
            _slug = [root[@"slug"] copy];
        }
        int32_t th = [root[@"tileHeight"] intValue];
        if (th > 0) defaultTileH = th;

        if (!_hasCamera && (root[@"worldOriginX"] != nil || root[@"worldOriginY"] != nil)) {
            _camera.world_origin_x = [root[@"worldOriginX"] doubleValue];
            _camera.world_origin_y = [root[@"worldOriginY"] doubleValue];
        }

        [self appendItemsFromArray:root[@"frames"] into:items defaultTileHeight:defaultTileH isRefList:NO];
        [self appendItemsFromArray:root[@"items"] into:items defaultTileHeight:defaultTileH isRefList:NO];
        [self appendItemsFromArray:root[@"races"] into:items defaultTileHeight:defaultTileH isRefList:NO];
        [self appendItemsFromArray:root[@"refs"] into:items defaultTileHeight:defaultTileH isRefList:YES];
        [self appendItemsFromArray:root[@"references"] into:items defaultTileHeight:defaultTileH isRefList:YES];

        if (root[@"labelColor"]) {
            _labelDefaultRgba = parseColorValue(root[@"labelColor"], _darkMode ? 0x9A9AA0FFu : 0x737378FFu);
        }
        if (root[@"labelAccentColor"]) {
            _labelAccentRgba = parseColorValue(root[@"labelAccentColor"], _accentRgba);
        }
        NSMutableArray<SceneLabelItem *> *parsedLabels = [NSMutableArray array];
        uint32_t defLabelRgba = _labelDefaultRgba ? _labelDefaultRgba : (_darkMode ? 0x9A9AA0FFu : 0x737378FFu);
        uint32_t accLabelRgba = _labelAccentRgba ? _labelAccentRgba : _accentRgba;
        if ([root[@"labels"] isKindOfClass:NSArray.class]) {
            for (id obj in (NSArray *)root[@"labels"]) {
                if (![obj isKindOfClass:NSDictionary.class]) continue;
                NSDictionary *ld = (NSDictionary *)obj;
                NSString *lid = [ld[@"id"] isKindOfClass:NSString.class] ? ld[@"id"] : nil;
                NSString *txt = [ld[@"text"] isKindOfClass:NSString.class] ? ld[@"text"] : nil;
                double lw = [ld[@"w"] doubleValue];
                if (!lid.length || !txt.length || lw <= 0.0) continue;
                SceneLabelItem *li = [SceneLabelItem new];
                li->labelId = [lid copy];
                li->text = [txt copy];
                li->badgeText = [ld[@"badgeText"] isKindOfClass:NSString.class] ? [ld[@"badgeText"] copy] : nil;
                li->secondaryText = [ld[@"secondaryText"] isKindOfClass:NSString.class] ? [ld[@"secondaryText"] copy] : nil;
                li->x = [ld[@"x"] doubleValue];
                li->y = [ld[@"y"] doubleValue];
                li->w = lw;
                li->insetX = ld[@"insetX"] ? [ld[@"insetX"] doubleValue] : 2.0;
                li->yOffset = ld[@"yOffset"] ? [ld[@"yOffset"] doubleValue] : 22.0;
                li->topPad = ld[@"topPad"] ? [ld[@"topPad"] doubleValue] : 2.5;
                li->fadeStart = ld[@"fadeStart"] ? [ld[@"fadeStart"] doubleValue] : 58.0;
                li->fadeSpan = ld[@"fadeSpan"] ? [ld[@"fadeSpan"] doubleValue] : 16.0;
                li->trailingFadeStart = ld[@"trailingFadeStart"] ? [ld[@"trailingFadeStart"] doubleValue] : 0.0;
                li->trailingReserve = ld[@"trailingReserve"] ? [ld[@"trailingReserve"] doubleValue] : 0.0;
                li->accent = [ld[@"accent"] boolValue];
                li->baseAccent = li->accent;
                li->isPageFrameLabel = [ld[@"pageFrame"] boolValue];
                li->hiddenByDrag = NO;
                li->hiddenByRename = NO;
                li->primaryBold = [ld[@"primaryBold"] boolValue];
                li->secondarySmall = [ld[@"secondarySmall"] boolValue];
                li->forceOpaque = [ld[@"forceOpaque"] boolValue];
                li->textRgba = ld[@"textColor"] ? parseColorValue(ld[@"textColor"], 0) : 0;
                li->badgeRgba = ld[@"badgeColor"] ? parseColorValue(ld[@"badgeColor"], accLabelRgba) : accLabelRgba;
                li->secondaryRgba = ld[@"secondaryColor"] ? parseColorValue(ld[@"secondaryColor"], defLabelRgba) : defLabelRgba;
                li->dotRgba = ld[@"dotColor"] ? parseColorValue(ld[@"dotColor"], 0) : 0;

                BOOL needsRich = li->primaryBold || li->badgeText.length > 0 || li->secondaryText.length > 0;
                if (needsRich) {
                    uint32_t pRgba = li->textRgba ? li->textRgba : (li->accent ? accLabelRgba : defLabelRgba);
                    li->attributed = buildRichLabelAttributed(
                        li->text,
                        li->primaryBold,
                        pRgba,
                        li->badgeText,
                        li->badgeRgba,
                        li->secondaryText,
                        li->secondarySmall,
                        li->secondaryRgba
                    );
                    li->contentKey = [NSString stringWithFormat:@"%u|%d|%@|%u|%@|%d|%u|%@",
                        pRgba, (int)li->primaryBold, li->text,
                        li->badgeRgba, li->badgeText ?: @"",
                        (int)li->secondarySmall, li->secondaryRgba, li->secondaryText ?: @""];
                    li->naturalWidth = ceil([li->attributed size].width);
                } else {
                    li->attributed = nil;
                    li->contentKey = nil;
                    li->naturalWidth = measureLabelWidth(li->text);
                }
                [parsedLabels addObject:li];
            }
        }
        _sceneLabels = parsedLabels;
        [_labelsById removeAllObjects];
        double maxLblW = 0.0;
        double minFade = 1e9;
        BOOL anyOpaque = NO;
        for (SceneLabelItem *li in parsedLabels) {
            if (li->labelId.length > 0) _labelsById[li->labelId] = li;
            if (li->w > maxLblW) maxLblW = li->w;
            double fs = li->fadeStart > 0.0 ? li->fadeStart : 58.0;
            if (fs < minFade) minFade = fs;
            if (li->forceOpaque) anyOpaque = YES;
        }
        _maxLabelWorldWidth = maxLblW;
        _minLabelFadeStart = (parsedLabels.count > 0 && minFade < 1e8) ? minFade : 58.0;
        _hasForceOpaqueLabels = anyOpaque;
    }

    [items sortUsingComparator:^NSComparisonResult(SceneFrameItem *a, SceneFrameItem *b) {
        if (a->zOrder != b->zOrder) return a->zOrder < b->zOrder ? NSOrderedAscending : NSOrderedDescending;
        if (a->seqOrder != b->seqOrder) return a->seqOrder < b->seqOrder ? NSOrderedAscending : NSOrderedDescending;
        return NSOrderedSame;
    }];

    // Assign monotonic paint-order index and build uniform spatial grid + overlap flag once per scene change.
    [_spatialGrid removeAllObjects];
    BOOL hasOverlaps = NO;
    BOOL buildGrid = (items.count > 64);
    for (NSUInteger i = 0; i < items.count; ++i) {
        SceneFrameItem *it = items[i];
        it->seqOrder = (uint32_t)i;
        it->lastVisitedSeq = 0;
        if (buildGrid && !it->useWorldCoords) {
            int32_t gx0 = (int32_t)floor(it->x / (double)SPATIAL_GRID_CELL);
            int32_t gx1 = (int32_t)floor((it->x + it->w) / (double)SPATIAL_GRID_CELL);
            int32_t gy0 = (int32_t)floor(it->y / (double)SPATIAL_GRID_CELL);
            int32_t gy1 = (int32_t)floor((it->y + it->h) / (double)SPATIAL_GRID_CELL);
            // Clamp huge items to at most 64 cells; if larger, fall back to direct scan.
            if ((int64_t)(gx1 - gx0 + 1) * (int64_t)(gy1 - gy0 + 1) > 64) {
                buildGrid = NO;
                [_spatialGrid removeAllObjects];
            } else {
                for (int32_t gy = gy0; gy <= gy1; ++gy) {
                    for (int32_t gx = gx0; gx <= gx1; ++gx) {
                        NSNumber *ck = @(gridCellKey(gx, gy));
                        NSMutableArray<SceneFrameItem *> *bucket = _spatialGrid[ck];
                        if (!bucket) {
                            bucket = [NSMutableArray arrayWithCapacity:4];
                            _spatialGrid[ck] = bucket;
                        }
                        if (!hasOverlaps) {
                            for (SceneFrameItem *other in bucket) {
                                // Ignore bezel + inner frame pair (bezel has empty snapshotKey and draws before inner)
                                if (!other->snapshotKey.length && !other->overviewPath.length) continue;
                                if (!it->snapshotKey.length && !it->overviewPath.length) continue;
                                if (it->x < other->x + other->w && it->x + it->w > other->x &&
                                    it->y < other->y + other->h && it->y + it->h > other->y) {
                                    hasOverlaps = YES;
                                    break;
                                }
                            }
                        }
                        [bucket addObject:it];
                    }
                }
            }
        }
    }
    if (!buildGrid && items.count > 1 && items.count <= 256) {
        for (NSUInteger i = 0; i < items.count && !hasOverlaps; ++i) {
            SceneFrameItem *a = items[i];
            if (!a->snapshotKey.length && !a->overviewPath.length) continue;
            for (NSUInteger j = i + 1; j < items.count; ++j) {
                SceneFrameItem *b = items[j];
                if (!b->snapshotKey.length && !b->overviewPath.length) continue;
                if (a->x < b->x + b->w && a->x + a->w > b->x &&
                    a->y < b->y + b->h && a->y + a->h > b->y) {
                    hasOverlaps = YES;
                    break;
                }
            }
        }
    } else if (!buildGrid && items.count > 256) {
        hasOverlaps = YES;
    }

    [_itemsByOwnerId removeAllObjects];
    NSUInteger texturedCount = 0;
    for (SceneFrameItem *it in items) {
        it->attachedLabel = nil;
        if (it->snapshotKey.length > 0 || it->overviewPath.length > 0) {
            texturedCount++;
        }
        if (it->ownerFrameId.length > 0) {
            NSMutableArray<SceneFrameItem *> *arr = _itemsByOwnerId[it->ownerFrameId];
            if (!arr) {
                arr = [NSMutableArray arrayWithCapacity:2];
                _itemsByOwnerId[it->ownerFrameId] = arr;
            }
            [arr addObject:it];
        }
    }

    // Attach each frame label onto its selection-receiving item (outer bezel when chrome is on,
    // inner frame when chrome is off) so O(visible) marquee highlight matches bezel bounds 1:1.
    [_unattachedLabels removeAllObjects];
    for (SceneLabelItem *lbl in _sceneLabels) {
        NSArray<SceneFrameItem *> *ownerItems = lbl->labelId.length > 0 ? _itemsByOwnerId[lbl->labelId] : nil;
        SceneFrameItem *host = nil;
        for (SceneFrameItem *cand in ownerItems) {
            if (cand->receivesSelection) {
                host = cand;
                break;
            }
        }
        if (!host) {
            for (SceneFrameItem *cand in ownerItems) {
                if ([cand->frameId isEqualToString:lbl->labelId]) {
                    host = cand;
                    break;
                }
            }
        }
        if (!host && ownerItems.count > 0) host = ownerItems[0];
        if (host && !host->attachedLabel) {
            host->attachedLabel = lbl;
        } else {
            [_unattachedLabels addObject:lbl];
        }
    }

    _sceneItems = items;
    _texturedItemCount = texturedCount;
    _sceneHasOverlaps = hasOverlaps;
    if (_hasStateOverlay) {
        [self applyStateOverlayFull];
    }
    // Clear negative retry timers so freshly captured snapshot keys load immediately
    [_negativeRetryUntil removeAllObjects];
    [self prewarmCachedOverviewsSyncForItems:items];
    [self markDirty];
}

static NSSet<NSString *> *parseStringIdSet(id raw) {
    if (![raw isKindOfClass:NSArray.class]) return [NSSet set];
    NSArray *arr = (NSArray *)raw;
    if (arr.count == 0) return [NSSet set];
    NSMutableSet<NSString *> *out = [NSMutableSet setWithCapacity:arr.count];
    for (id obj in arr) {
        if ([obj isKindOfClass:NSString.class] && ((NSString *)obj).length > 0) {
            [out addObject:(NSString *)obj];
        }
    }
    return out;
}

- (void)applyStateForOwnerId:(NSString *)ownerId {
    if (!ownerId.length) return;
    BOOL isSel = [_stateSelected containsObject:ownerId];
    BOOL isWork = [_stateWorking containsObject:ownerId];
    BOOL isDrag = [_stateDragged containsObject:ownerId];
    BOOL isRename = (_stateRenamingId.length > 0 && [_stateRenamingId isEqualToString:ownerId]);
    BOOL isAcc = [_stateLabelAccent containsObject:ownerId];

    NSArray<SceneFrameItem *> *ownerItems = _itemsByOwnerId[ownerId];
    uint32_t workColor = _stateWorkingColors[ownerId].unsignedIntValue;
    for (SceneFrameItem *it in ownerItems) {
        if (it->flags & (METAL_FRAME_IS_RACE | METAL_FRAME_IS_REFERENCE)) continue;
        it->hiddenByDrag = isDrag;
        if (it->receivesSelection && isSel && !isWork) {
            it->flags |= METAL_FRAME_SELECTED;
        } else {
            it->flags &= ~METAL_FRAME_SELECTED;
        }
        if (it->receivesSelection && isWork) {
            it->flags |= METAL_FRAME_WORKING;
            it->workingRgba = workColor;
        } else {
            it->flags &= ~METAL_FRAME_WORKING;
            it->workingRgba = 0u;
        }
    }

    SceneLabelItem *lbl = _labelsById[ownerId];
    if (lbl && lbl->isPageFrameLabel) {
        lbl->hiddenByDrag = isDrag;
        lbl->hiddenByRename = isRename;
        lbl->accent = isAcc;
        lbl->insetX = _stateBusy ? 18.0 : 2.0;
    }
}

- (void)applyStateOverlayFull {
    for (SceneFrameItem *it in _sceneItems) {
        if (it->flags & (METAL_FRAME_IS_RACE | METAL_FRAME_IS_REFERENCE)) continue;
        NSString *oid = it->ownerFrameId;
        BOOL isSel = [_stateSelected containsObject:oid];
        BOOL isWork = [_stateWorking containsObject:oid];
        it->hiddenByDrag = [_stateDragged containsObject:oid];
        if (it->receivesSelection && isSel && !isWork) {
            it->flags |= METAL_FRAME_SELECTED;
        } else {
            it->flags &= ~METAL_FRAME_SELECTED;
        }
        if (it->receivesSelection && isWork) {
            it->flags |= METAL_FRAME_WORKING;
            it->workingRgba = _stateWorkingColors[oid].unsignedIntValue;
        } else {
            it->flags &= ~METAL_FRAME_WORKING;
            it->workingRgba = 0u;
        }
    }
    for (SceneLabelItem *lbl in _sceneLabels) {
        if (!lbl->isPageFrameLabel) continue;
        lbl->hiddenByDrag = [_stateDragged containsObject:lbl->labelId];
        lbl->hiddenByRename = (_stateRenamingId.length > 0 && [_stateRenamingId isEqualToString:lbl->labelId]);
        lbl->accent = [_stateLabelAccent containsObject:lbl->labelId];
        lbl->insetX = _stateBusy ? 18.0 : 2.0;
    }
}

- (void)setSceneStateJson:(NSString *)stateJson {
    if (_tornDown) return;
    if (_lastStateJson && stateJson && [_lastStateJson isEqualToString:stateJson]) return;
    _lastStateJson = [stateJson copy];
    if (!stateJson.length) return;

    NSData *data = [stateJson dataUsingEncoding:NSUTF8StringEncoding];
    id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (![parsed isKindOfClass:NSDictionary.class]) return;
    NSDictionary *d = (NSDictionary *)parsed;

    NSSet<NSString *> *prevSel = _stateSelected;
    NSSet<NSString *> *prevWork = _stateWorking;
    NSDictionary<NSString *, NSNumber *> *prevWorkColors = _stateWorkingColors;
    NSSet<NSString *> *prevDrag = _stateDragged;
    NSSet<NSString *> *prevAcc = _stateLabelAccent;
    NSString *prevRename = _stateRenamingId;
    BOOL prevBusy = _stateBusy;
    BOOL hadOverlay = _hasStateOverlay;

    _stateSelected = parseStringIdSet(d[@"selected"]);
    _stateWorking = parseStringIdSet(d[@"working"]);
    NSDictionary *rawWorkColors = [d[@"workingColors"] isKindOfClass:NSDictionary.class] ? d[@"workingColors"] : nil;
    if (rawWorkColors.count > 0) {
        NSMutableDictionary<NSString *, NSNumber *> *parsedCols = [NSMutableDictionary dictionaryWithCapacity:rawWorkColors.count];
        for (id key in rawWorkColors) {
            if (![key isKindOfClass:NSString.class]) continue;
            uint32_t rgba = parseColorValue(rawWorkColors[key], 0u);
            if (rgba != 0u) parsedCols[(NSString *)key] = @(rgba);
        }
        _stateWorkingColors = parsedCols;
    } else {
        _stateWorkingColors = nil;
    }
    _stateDragged = parseStringIdSet(d[@"dragged"]);
    _stateLabelAccent = [d[@"labelAccentSameAsSelected"] boolValue]
        ? _stateSelected
        : parseStringIdSet(d[@"labelAccent"]);
    _stateRenamingId = [d[@"renaming"] isKindOfClass:NSString.class] ? [d[@"renaming"] copy] : nil;
    _stateBusy = [d[@"busy"] boolValue];
    _hasStateOverlay = YES;

    if (!hadOverlay) {
        [self applyStateOverlayFull];
    } else {
        // Compute symmetric difference per state set so marquee drags touching +30 frames
        // on a 2,000-frame selection update only the 30 changed frames instead of all 2,000.
        NSMutableSet<NSString *> *touched = [NSMutableSet setWithCapacity:32];
        void (^addSymDiff)(NSSet<NSString *> *, NSSet<NSString *> *) = ^(NSSet<NSString *> *a, NSSet<NSString *> *b) {
            if (a == b) return;
            for (NSString *k in a) {
                if (![b containsObject:k]) [touched addObject:k];
            }
            for (NSString *k in b) {
                if (![a containsObject:k]) [touched addObject:k];
            }
        };
        addSymDiff(prevSel, _stateSelected);
        addSymDiff(prevWork, _stateWorking);
        if (prevWorkColors != _stateWorkingColors && !(prevWorkColors && _stateWorkingColors && [prevWorkColors isEqualToDictionary:_stateWorkingColors])) {
            for (NSString *k in prevWorkColors) [touched addObject:k];
            for (NSString *k in _stateWorkingColors) [touched addObject:k];
        }
        addSymDiff(prevDrag, _stateDragged);
        addSymDiff(prevAcc, _stateLabelAccent);
        BOOL renameChanged = (prevRename != _stateRenamingId) && !(prevRename && _stateRenamingId && [prevRename isEqualToString:_stateRenamingId]);
        if (renameChanged) {
            if (prevRename.length) [touched addObject:prevRename];
            if (_stateRenamingId.length) [touched addObject:_stateRenamingId];
        }
        for (NSString *oid in touched) {
            [self applyStateForOwnerId:oid];
        }
        if (prevBusy != _stateBusy) {
            double nextInset = _stateBusy ? 18.0 : 2.0;
            for (SceneLabelItem *lbl in _sceneLabels) {
                if (lbl->isPageFrameLabel) lbl->insetX = nextInset;
            }
        }
    }
    [self markDirty];
}

// ============================================================================
// Asynchronous Tile Decode & GPU Upload Pipeline
// ============================================================================

- (void)enqueueDecodeCompletion:(DecodeCompletionPacket *)pkt {
    if (!pkt || ![self isLiveActive]) return;
    os_unfair_lock_lock(&_readyUploadLock);
    if (![self isLiveActive]) {
        os_unfair_lock_unlock(&_readyUploadLock);
        return;
    }
    [_readyPackets addObject:pkt];
    os_unfair_lock_unlock(&_readyUploadLock);
    if (!atomic_exchange_explicit(&_uploadWakePending, true, memory_order_acq_rel)) {
        __weak MetalCanvasView *weakSelf = self;
        dispatch_async(dispatch_get_main_queue(), ^{
            MetalCanvasView *strong = weakSelf;
            if (strong && [strong isLiveActive]) {
                [strong markDirtyCoalesced];
            }
        });
    }
}

- (void)drainReadyUploadsWithBudget:(NSUInteger)maxTiles {
    atomic_store_explicit(&_uploadWakePending, false, memory_order_release);
    NSMutableArray<DecodeCompletionPacket *> *taken = nil;
    BOOL moreRemaining = NO;
    BOOL waitingDetailPool = NO;

    // Cap heavy 512x512 detail tile uploads at 1 per vsync during active pan/zoom motion
    // (<= ~0.35ms CPU texture swizzle) and 4 when settled, while allowing up to 64 128x128 overviews.
    const BOOL inMotion = (nowSec() - _lastCameraChangeSec) < 0.12;
    const NSUInteger maxDetailTilesPerVsync = inMotion ? 1 : 4;
    const BOOL detailPoolReady = (_detailPool != nil && !_detailBankAllocInFlight);
    os_unfair_lock_lock(&_readyUploadLock);
    if (_readyPackets.count > 0) {
        taken = [NSMutableArray arrayWithCapacity:MIN(_readyPackets.count, (NSUInteger)32)];
        NSMutableIndexSet *takenIdx = [NSMutableIndexSet indexSet];
        NSUInteger totalTaken = 0;
        NSUInteger detailTaken = 0;
        for (NSUInteger idx = 0; idx < _readyPackets.count; ++idx) {
            DecodeCompletionPacket *pkt = _readyPackets[idx];
            NSUInteger n = pkt->uploads.count;
            NSUInteger detN = 0;
            for (DecodedTileUpload *u in pkt->uploads) {
                if (u->poolId != 0) detN++;
            }
            if (detN > 0 && !detailPoolReady) {
                waitingDetailPool = YES;
                continue;
            }
            if (taken.count > 0 && (totalTaken + n > maxTiles || detailTaken + detN > maxDetailTilesPerVsync)) {
                break;
            }
            [taken addObject:pkt];
            [takenIdx addIndex:idx];
            totalTaken += n;
            detailTaken += detN;
        }
        if (takenIdx.count > 0) {
            [_readyPackets removeObjectsAtIndexes:takenIdx];
        }
        moreRemaining = (_readyPackets.count > 0);
    }
    os_unfair_lock_unlock(&_readyUploadLock);
    if (waitingDetailPool && !_detailPool) {
        [self requestAsyncDetailBankAlloc];
    }

    if (taken.count > 0) {
        NSMutableArray<DecodedTileUpload *> *batch = [NSMutableArray arrayWithCapacity:maxTiles];
        double retryDeadline = nowSec() + 0.75;
        for (DecodeCompletionPacket *pkt in taken) {
            if (pkt->doneKey.length > 0) {
                [_pendingDecodes removeObject:pkt->doneKey];
            }
            if (pkt->meta && pkt->meta->valid && pkt->metaKey.length > 0) {
                if (_stripMetaCache.count >= 8192) {
                    [_stripMetaCache removeAllObjects];
                }
                _stripMetaCache[pkt->metaKey] = pkt->meta;
            }
            if (pkt->failed) {
                if (pkt->doneKey.length > 0) {
                    _negativeRetryUntil[pkt->doneKey] = @(retryDeadline);
                }
            } else {
                if (pkt->doneKey.length > 0) {
                    [_negativeRetryUntil removeObjectForKey:pkt->doneKey];
                }
                if (pkt->uploads.count > 0) {
                    [batch addObjectsFromArray:pkt->uploads];
                }
            }
        }
        if (batch.count > 0) {
            [self uploadDecodedBatch:batch markDirty:NO];
        }
    }

    if (moreRemaining && !waitingDetailPool) {
        if (inMotion) {
            [self scheduleMotionSettleWake];
        } else {
            __weak MetalCanvasView *weakSelf = self;
            dispatch_async(dispatch_get_main_queue(), ^{
                MetalCanvasView *s = weakSelf;
                if (s && [s isLiveActive]) {
                    [s markDirtyCoalesced];
                }
            });
        }
    }
}

- (void)uploadDecodedBatch:(NSArray<DecodedTileUpload *> *)uploads markDirty:(BOOL)shouldMarkDirty {
    if (_tornDown || !_active || !uploads.count) return;

    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    BOOL uploadedAny = NO;
    BOOL deferredAny = NO;
    BOOL deferredByMotion = NO;

    for (DecodedTileUpload *u in uploads) {
        MetalTexturePool *pool = (u->poolId == 0) ? [self ensureOverviewPool] : [self ensureDetailPool];
        if (!pool || !pool.textures.count || !u->mipLevels.count) {
            if (u->poolId != 0 && !pool) deferredByMotion = YES;
            continue;
        }

        int32_t slice = [pool allocateSlotForKey:u->cacheKey
                                        frameSeq:_frameSeq
                               completedFrameSeq:completedSeq
                                             uvX:u->uvX
                                             uvY:u->uvY
                                             uvW:u->uvW
                                             uvH:u->uvH
                                       srcPixelW:u->srcPixelW
                                       srcPixelH:u->srcPixelH];
        if (slice < 0 && pool.bankCount < pool.maxBanks) {
            if (u->poolId != 0) {
                // Grow detail banks asynchronously off the main thread (0ms hitch).
                [self requestAsyncDetailBankAlloc];
                deferredByMotion = YES;
                continue;
            }
            if ([pool addBankWithSlices:(uint32_t)OVERVIEW_BANK_SLICES device:_device]) {
                slice = [pool allocateSlotForKey:u->cacheKey
                                        frameSeq:_frameSeq
                               completedFrameSeq:completedSeq
                                             uvX:u->uvX
                                             uvY:u->uvY
                                             uvW:u->uvW
                                             uvH:u->uvH
                                       srcPixelW:u->srcPixelW
                                       srcPixelH:u->srcPixelH];
            }
        }
        if (slice < 0) {
            deferredAny = YES;
            continue;
        }

        if ([pool uploadMipLevels:u->mipLevels toSlotIndex:slice]) {
            uploadedAny = YES;
        }
    }

    if (deferredAny && completedSeq < _frameSeq &&
        (!_detailPool || ![_detailPool allSlotsPinnedOnFrameSeq:_frameSeq])) {
        atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
    }
    if (deferredByMotion) {
        [self scheduleMotionSettleWake];
    }
    if (uploadedAny && shouldMarkDirty) {
        [self markDirty];
    }
}

- (void)requestOverviewDecodeForKey:(NSString *)cacheKey
                            poolId:(int32_t)poolId
                       snapshotKey:(NSString *)snapshotKey
                      explicitPath:(NSString *)explicitPath
                               now:(double)now {
    if (_pendingDecodes.count >= MAX_DECODE_INFLIGHT) return;
    if ([_pendingDecodes containsObject:cacheKey]) return;
    NSNumber *retryAt = _negativeRetryUntil[cacheKey];
    if (retryAt && now < retryAt.doubleValue) return;
    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    uint64_t pinnedSeq = (_frameSeq > 0) ? (_frameSeq - 1) : 0;
    if (poolId != 0 && _detailPool && _detailPool.bankCount >= _detailPool.maxBanks &&
        ![_detailPool hasReusableSlotForCompletedFrameSeq:completedSeq currentFrameSeq:pinnedSeq]) {
        if (completedSeq < pinnedSeq && ![_detailPool allSlotsPinnedOnFrameSeq:pinnedSeq]) {
            atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
        }
        return;
    }

    if (poolId != 0 && !_detailPool) {
        [self requestAsyncDetailBankAlloc];
    }
    [_pendingDecodes addObject:cacheKey];
    NSString *cacheRoot = [_cacheRoot copy];
    NSString *slug = [_slug copy];
    uint32_t targetSize = (poolId == 0) ? OVERVIEW_TEX_SIZE : DETAIL_TEX_SIZE;
    __weak MetalCanvasView *weakSelf = self;

    dispatch_async(_decodeQueue, ^{
        @autoreleasepool {
            NSString *path = explicitPath.length > 0
                ? ((access(explicitPath.fileSystemRepresentation, R_OK) == 0) ? explicitPath : nil)
                : resolveOverviewDiskFile(cacheRoot, slug, snapshotKey, poolId);

            DecodedTileUpload *upload = nil;
            if (path.length > 0) {
                CGImageRef img = createThumbnailFromPath(path, targetSize - 1);
                if (img) {
                    float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
                    int32_t sw = 0, sh = 0;
                    NSData *bgra = rasterizeCGImageIntoSquareSlot(img, targetSize, &uvX, &uvY, &uvW, &uvH, &sw, &sh);
                    CGImageRelease(img);
                    if (bgra) {
                        if (poolId == 0 && snapshotKey.length > 0 && cacheRoot.length > 0 && slug.length > 0) {
                            overview_atlas_append_bgra_async(
                                cacheRoot.UTF8String, slug.UTF8String, snapshotKey.UTF8String,
                                (const uint8_t *)bgra.bytes, bgra.length, uvX, uvY, uvW, uvH, sw, sh
                            );
                        }
                        NSArray<NSData *> *mips = buildMipChainBGRA8sRGB(bgra, targetSize);
                        if (mips) {
                            upload = [DecodedTileUpload new];
                            upload->poolId = poolId;
                            upload->cacheKey = cacheKey;
                            upload->mipLevels = mips;
                            upload->uvX = uvX;
                            upload->uvY = uvY;
                            upload->uvW = uvW;
                            upload->uvH = uvH;
                            upload->srcPixelW = sw;
                            upload->srcPixelH = sh;
                        }
                    }
                }
            }

            MetalCanvasView *strong = weakSelf;
            if (!strong || atomic_load_explicit(&strong->_tornDown, memory_order_acquire)) return;
            DecodeCompletionPacket *pkt = [DecodeCompletionPacket new];
            pkt->doneKey = cacheKey;
            if (upload) {
                pkt->uploads = @[upload];
                pkt->failed = NO;
            } else {
                pkt->failed = YES;
            }
            [strong enqueueDecodeCompletion:pkt];
        }
    });
}

- (void)requestStripFitDecodeForKey:(NSString *)cacheKey
                        snapshotKey:(NSString *)snapshotKey
                       explicitPath:(NSString *)explicitStripPath
                           stripIdx:(int32_t)stripIdx
                                now:(double)now {
    if (_pendingDecodes.count >= MAX_DECODE_INFLIGHT) return;
    if ([_pendingDecodes containsObject:cacheKey]) return;
    NSNumber *retryAt = _negativeRetryUntil[cacheKey];
    if (retryAt && now < retryAt.doubleValue) return;
    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    uint64_t pinnedSeq = (_frameSeq > 0) ? (_frameSeq - 1) : 0;
    if (_detailPool && _detailPool.bankCount >= _detailPool.maxBanks &&
        ![_detailPool hasReusableSlotForCompletedFrameSeq:completedSeq currentFrameSeq:pinnedSeq]) {
        if (completedSeq < pinnedSeq && ![_detailPool allSlotsPinnedOnFrameSeq:pinnedSeq]) {
            atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
        }
        return;
    }

    if (!_detailPool) {
        [self requestAsyncDetailBankAlloc];
    }
    [_pendingDecodes addObject:cacheKey];
    NSString *cacheRoot = [_cacheRoot copy];
    NSString *slug = [_slug copy];
    __weak MetalCanvasView *weakSelf = self;

    dispatch_async(_decodeQueue, ^{
        @autoreleasepool {
            NSString *path = nil;
            if (explicitStripPath.length > 0 && access(explicitStripPath.fileSystemRepresentation, R_OK) == 0) {
                path = explicitStripPath;
            } else if (snapshotKey.length > 0) {
                NSString *stripKey = [NSString stringWithFormat:@"%@-r%d", snapshotKey, stripIdx];
                path = resolveDiskFile(cacheRoot, slug, stripKey, NO);
                if (!path && stripIdx == 0) {
                    path = resolveDiskFile(cacheRoot, slug, [snapshotKey stringByAppendingString:@"-m1"], NO)
                        ?: resolveDiskFile(cacheRoot, slug, snapshotKey, NO);
                }
            }

            DecodedTileUpload *upload = nil;
            if (path.length > 0) {
                CGImageRef img = createThumbnailFromPath(path, DETAIL_TEX_SIZE - 1);
                if (img) {
                    float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
                    int32_t sw = 0, sh = 0;
                    NSData *bgra = rasterizeCGImageIntoSquareSlot(img, DETAIL_TEX_SIZE, &uvX, &uvY, &uvW, &uvH, &sw, &sh);
                    CGImageRelease(img);
                    if (bgra) {
                        NSArray<NSData *> *mips = buildMipChainBGRA8sRGB(bgra, DETAIL_TEX_SIZE);
                        if (mips) {
                            upload = [DecodedTileUpload new];
                            upload->poolId = 1;
                            upload->cacheKey = cacheKey;
                            upload->mipLevels = mips;
                            upload->uvX = uvX;
                            upload->uvY = uvY;
                            upload->uvW = uvW;
                            upload->uvH = uvH;
                            upload->srcPixelW = sw;
                            upload->srcPixelH = sh;
                        }
                    }
                }
            }

            MetalCanvasView *strong = weakSelf;
            if (!strong || atomic_load_explicit(&strong->_tornDown, memory_order_acquire)) return;
            DecodeCompletionPacket *pkt = [DecodeCompletionPacket new];
            pkt->doneKey = cacheKey;
            if (upload) {
                pkt->uploads = @[upload];
                pkt->failed = NO;
            } else {
                pkt->failed = YES;
            }
            [strong enqueueDecodeCompletion:pkt];
        }
    });
}

- (void)requestStripDecodeForBaseId:(NSString *)baseId
                        snapshotKey:(NSString *)snapshotKey
                       explicitPath:(NSString *)explicitStripPath
                       overviewPath:(NSString *)explicitOverviewPath
                           stripIdx:(int32_t)stripIdx
                               tier:(int32_t)tier
                      visFracBounds:(CGRect)visFrac // normalized [0..1] visible sub-rect of this strip
                      missingCoords:(NSArray<NSNumber *> * _Nullable)missingCoords
                                now:(double)now {
    NSString *tierTag = stripTierTag(tier);
    uint32_t maxPx = stripTierMaxPx(tier);
    NSString *jobKey = [NSString stringWithFormat:@"strip:%@:%@:%d", tierTag, baseId, stripIdx];
    if (_pendingDecodes.count >= MAX_DECODE_INFLIGHT) return;
    if ([_pendingDecodes containsObject:jobKey]) return;
    NSNumber *retryAt = _negativeRetryUntil[jobKey];
    if (retryAt && now < retryAt.doubleValue) return;
    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    uint64_t pinnedSeq = (_frameSeq > 0) ? (_frameSeq - 1) : 0;
    if (_detailPool && _detailPool.bankCount >= _detailPool.maxBanks &&
        ![_detailPool hasReusableSlotForCompletedFrameSeq:completedSeq currentFrameSeq:pinnedSeq]) {
        if (completedSeq < pinnedSeq && ![_detailPool allSlotsPinnedOnFrameSeq:pinnedSeq]) {
            atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
        }
        return;
    }

    if (!_detailPool) {
        [self requestAsyncDetailBankAlloc];
    }
    [_pendingDecodes addObject:jobKey];
    NSString *cacheRoot = [_cacheRoot copy];
    NSString *slug = [_slug copy];
    NSString *metaKey = [NSString stringWithFormat:@"meta:%@:%@:%d", tierTag, baseId, stripIdx];
    NSArray<NSNumber *> *wantedCoords = [missingCoords copy];
    __weak MetalCanvasView *weakSelf = self;

    dispatch_async(_decodeQueue, ^{
        @autoreleasepool {
            BOOL usedOverviewFallback = NO;
            NSString *path = nil;
            if (explicitStripPath.length > 0 && access(explicitStripPath.fileSystemRepresentation, R_OK) == 0) {
                path = explicitStripPath;
            } else if (snapshotKey.length > 0) {
                NSString *stripKey = [NSString stringWithFormat:@"%@-r%d", snapshotKey, stripIdx];
                path = resolveDiskFile(cacheRoot, slug, stripKey, NO);
                if (!path && stripIdx == 0) {
                    path = resolveDiskFile(cacheRoot, slug, [snapshotKey stringByAppendingString:@"-m1"], NO)
                        ?: resolveDiskFile(cacheRoot, slug, snapshotKey, NO);
                }
            }
            if (!path && stripIdx == 0) {
                if (explicitOverviewPath.length > 0 && access(explicitOverviewPath.fileSystemRepresentation, R_OK) == 0) {
                    path = explicitOverviewPath;
                    usedOverviewFallback = YES;
                } else if (snapshotKey.length > 0) {
                    path = resolveDiskFile(cacheRoot, slug, [snapshotKey stringByAppendingString:@"-m1"], NO)
                        ?: resolveDiskFile(cacheRoot, slug, snapshotKey, NO);
                    usedOverviewFallback = (path != nil);
                }
            }

            StripMeta *meta = nil;
            NSMutableArray<DecodedTileUpload *> *uploads = [NSMutableArray array];

            if (path.length > 0) {
                CGImageRef fullImg = (maxPx > 0) ? createThumbnailFromPath(path, maxPx) : createFullImageFromPath(path);
                if (fullImg) {
                    int32_t iw = (int32_t)CGImageGetWidth(fullImg);
                    int32_t ih = (int32_t)CGImageGetHeight(fullImg);
                    if (iw > 0 && ih > 0) {
                        int32_t cols = MAX(1, (iw + (int32_t)DETAIL_CONTENT - 1) / (int32_t)DETAIL_CONTENT);
                        int32_t rows = MAX(1, (ih + (int32_t)DETAIL_CONTENT - 1) / (int32_t)DETAIL_CONTENT);
                        meta = [StripMeta new];
                        meta->pixelW = iw;
                        meta->pixelH = ih;
                        meta->cols = cols;
                        meta->rows = rows;
                        meta->valid = YES;
                        meta->fallbackToOverview = usedOverviewFallback;

                        int32_t decodedCount = 0;
                        if (wantedCoords.count > 0) {
                            for (NSNumber *packed in wantedCoords) {
                                if (decodedCount >= MAX_SUBTILES_PER_JOB) break;
                                uint32_t v = packed.unsignedIntValue;
                                int32_t c = (int32_t)(v & 0xFFFFu);
                                int32_t r = (int32_t)((v >> 16) & 0xFFFFu);
                                if (c < 0 || c >= cols || r < 0 || r >= rows) continue;
                                float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
                                NSData *bgra = rasterizeSubTileWithApron(fullImg, c, r, &uvX, &uvY, &uvW, &uvH);
                                if (bgra) {
                                    NSArray<NSData *> *mips = buildMipChainBGRA8sRGB(bgra, DETAIL_TEX_SIZE);
                                    if (mips) {
                                        DecodedTileUpload *u = [DecodedTileUpload new];
                                        u->poolId = 1;
                                        u->cacheKey = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", tierTag, baseId, stripIdx, c, r];
                                        u->mipLevels = mips;
                                        u->uvX = uvX;
                                        u->uvY = uvY;
                                        u->uvW = uvW;
                                        u->uvH = uvH;
                                        u->srcPixelW = iw;
                                        u->srcPixelH = ih;
                                        [uploads addObject:u];
                                        decodedCount++;
                                    }
                                }
                            }
                        } else {
                            int32_t c0 = MAX(0, (int32_t)floor(visFrac.origin.x * iw / (double)DETAIL_CONTENT));
                            int32_t c1 = MIN(cols - 1, (int32_t)floor((visFrac.origin.x + visFrac.size.width) * iw / (double)DETAIL_CONTENT));
                            int32_t r0 = MAX(0, (int32_t)floor(visFrac.origin.y * ih / (double)DETAIL_CONTENT));
                            int32_t r1 = MIN(rows - 1, (int32_t)floor((visFrac.origin.y + visFrac.size.height) * ih / (double)DETAIL_CONTENT));

                            for (int32_t r = r0; r <= r1 && decodedCount < MAX_SUBTILES_PER_JOB; ++r) {
                                for (int32_t c = c0; c <= c1 && decodedCount < MAX_SUBTILES_PER_JOB; ++c) {
                                    float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
                                    NSData *bgra = rasterizeSubTileWithApron(fullImg, c, r, &uvX, &uvY, &uvW, &uvH);
                                    if (bgra) {
                                        NSArray<NSData *> *mips = buildMipChainBGRA8sRGB(bgra, DETAIL_TEX_SIZE);
                                        if (mips) {
                                            DecodedTileUpload *u = [DecodedTileUpload new];
                                            u->poolId = 1;
                                            u->cacheKey = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", tierTag, baseId, stripIdx, c, r];
                                            u->mipLevels = mips;
                                            u->uvX = uvX;
                                            u->uvY = uvY;
                                            u->uvW = uvW;
                                            u->uvH = uvH;
                                            u->srcPixelW = iw;
                                            u->srcPixelH = ih;
                                            [uploads addObject:u];
                                            decodedCount++;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    CGImageRelease(fullImg);
                }
            }

            MetalCanvasView *strong = weakSelf;
            if (!strong || atomic_load_explicit(&strong->_tornDown, memory_order_acquire)) return;
            DecodeCompletionPacket *pkt = [DecodeCompletionPacket new];
            pkt->doneKey = jobKey;
            pkt->metaKey = metaKey;
            pkt->meta = meta;
            if (meta && meta->valid) {
                pkt->uploads = uploads;
                pkt->failed = NO;
            } else {
                pkt->failed = YES;
            }
            [strong enqueueDecodeCompletion:pkt];
        }
    });
}

// ============================================================================
// Dynamic Ring Buffer Helpers
// ============================================================================

- (id<MTLBuffer>)ensureBufferSlot:(id<MTLBuffer> __strong *)slots
                             caps:(NSUInteger *)caps
                          ringIdx:(uint32_t)idx
                      neededBytes:(NSUInteger)needed {
    if (needed == 0) return nil;
    if (!slots[idx] || caps[idx] < needed) {
        NSUInteger allocBytes = MAX((NSUInteger)65536, needed * 2);
        slots[idx] = [_device newBufferWithLength:allocBytes options:MTLResourceStorageModeShared];
        caps[idx] = slots[idx] ? allocBytes : 0;
    }
    return slots[idx];
}

// ============================================================================
// Core Render Path (<= 3 Instanced Draw Calls for 1,000+ Frames at 120Hz)
// ============================================================================

- (void)renderWithDrawable:(id<CAMetalDrawable>)drawable {
    if (_tornDown || !_active || !drawable || !_device || !_commandQueue || !_framePipeline || !_tilePipeline) {
        return;
    }
    CAMetalLayer *layer = [self metalLayer];
    if (!layer) return;

    NSSize vpPt = self.bounds.size;
    if (vpPt.width < 1.0 || vpPt.height < 1.0) return;
    CGFloat backingScale = fmax(1.0, layer.contentsScale);
    double vpW = (double)vpPt.width;
    double vpH = (double)vpPt.height;
    double now = nowSec();

    _frameSeq++;
    uint64_t seq = _frameSeq;
    _ringIdx = (_ringIdx + 1) % 3;

    double z = fmax(0.01, _camera.zoom);
    double panX = _camera.pan_x;
    double panY = _camera.pan_y;
    double originX = _camera.world_origin_x;
    double originY = _camera.world_origin_y;

    // Query candidate items via uniform spatial grid when zoomed in (O(visible) vs O(N)),
    // falling back to direct _sceneItems scan when the viewport covers > 256 grid cells (full overview).
    NSArray<SceneFrameItem *> *candidates = _sceneItems;
    if (_spatialGrid.count > 0) {
        double marginDoc = 24.0 / z;
        double docX0 = (0.0 - panX) / z + originX - marginDoc;
        double docY0 = (0.0 - panY) / z + originY - marginDoc;
        double docX1 = (vpW - panX) / z + originX + marginDoc;
        double docY1 = (vpH - panY) / z + originY + marginDoc;
        int32_t gx0 = (int32_t)floor(docX0 / (double)SPATIAL_GRID_CELL);
        int32_t gx1 = (int32_t)floor(docX1 / (double)SPATIAL_GRID_CELL);
        int32_t gy0 = (int32_t)floor(docY0 / (double)SPATIAL_GRID_CELL);
        int32_t gy1 = (int32_t)floor(docY1 / (double)SPATIAL_GRID_CELL);
        int64_t cellSpan = (int64_t)(gx1 - gx0 + 1) * (int64_t)(gy1 - gy0 + 1);
        if (cellSpan > 0 && cellSpan <= 256) {
            [_visibleScratch removeAllObjects];
            for (int32_t gy = gy0; gy <= gy1; ++gy) {
                for (int32_t gx = gx0; gx <= gx1; ++gx) {
                    NSArray<SceneFrameItem *> *bucket = _spatialGrid[@(gridCellKey(gx, gy))];
                    for (SceneFrameItem *it in bucket) {
                        if (it->lastVisitedSeq != seq) {
                            it->lastVisitedSeq = seq;
                            [_visibleScratch addObject:it];
                        }
                    }
                }
            }
            if (_visibleScratch.count > 1) {
                [_visibleScratch sortUsingComparator:^NSComparisonResult(SceneFrameItem *a, SceneFrameItem *b) {
                    if (a->seqOrder != b->seqOrder) return a->seqOrder < b->seqOrder ? NSOrderedAscending : NSOrderedDescending;
                    return NSOrderedSame;
                }];
            }
            candidates = _visibleScratch;
        }
    }

    // Reuse persistent scratch arrays (zero per-frame malloc/free, safe growth on OOM)
    NSUInteger frameCount = 0;
    NSUInteger ovCount = 0;
    NSUInteger dtCount = 0;
    NSUInteger batchCount = 0;
    NSUInteger curBoxCount = 0;
    DrawBatch curBatch = {0, 0, 0, 0, 0, 0};
    BOOL oom = NO;

    const BOOL inMotion = (now - _lastCameraChangeSec) < 0.12;
    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    // Check slot reusability against the *previous* frame's seq (`prevSeq`) so slots currently
    // visible on screen are NEVER evicted and re-decoded in an infinite thrash loop at mid-zoom.
    uint64_t prevSeq = (seq > 0) ? (seq - 1) : 0;
    BOOL detailCanDecode = (!_detailPool || _detailPool.bankCount < _detailPool.maxBanks ||
                            [_detailPool hasReusableSlotForCompletedFrameSeq:completedSeq currentFrameSeq:prevSeq]);
    BOOL detailCanRetryOnRetire = (!detailCanDecode && completedSeq < prevSeq &&
                                   _detailPool && ![_detailPool allSlotsPinnedOnFrameSeq:prevSeq]);
    // Avoid promoting 512px `hi:` detail tiles when > DETAIL_CAPACITY frames are simultaneously
    // packed into the viewport (e.g. 8%-18% zoom on 4K frames): keeps all cards uniformly crisp
    // on overview tiles, saves detail VRAM, and guarantees 0% idle CPU.
    BOOL allowHiDetail = YES;
    if (candidates.count > DETAIL_CAPACITY) {
        NSUInteger visCount = 0;
        for (SceneFrameItem *it in candidates) {
            if (it->hiddenByDrag) continue;
            // Count only textured frames (ignore textureless device bezels so 33 chrome frames don't disable detail).
            if (!it->snapshotKey.length && !it->overviewPath.length) continue;
            double wx = it->useWorldCoords ? it->x : (it->x - originX);
            double wy = it->useWorldCoords ? it->y : (it->y - originY);
            double sx = wx * z + panX, sy = wy * z + panY;
            double sw = it->w * z, sh = it->h * z;
            if (sx + sw < -24.0 || sy + sh < -24.0 || sx > vpW + 24.0 || sy > vpH + 24.0) continue;
            if (sw < 0.25 || sh < 0.25) continue;
            if (++visCount > DETAIL_CAPACITY) {
                allowHiDetail = NO;
                break;
            }
        }
    }
    NSUInteger newDetailDecodes = 0;
    const NSUInteger kMaxDetailDecodesPerFrame = inMotion ? 1 : 4;
    BOOL deferredDetailForSettle = NO;
    const double mx0 = _marqueeX, my0 = _marqueeY;
    const double mx1 = _marqueeX + _marqueeW, my1 = _marqueeY + _marqueeH;

    uint64_t frameHits = 0;
    uint64_t frameMisses = 0;
    BOOL hasWorkingAnim = NO;

    float defCardR, defCardG, defCardB, defCardA;
    unpackRgbaLinear(_cardBgRgba, &defCardR, &defCardG, &defCardB, &defCardA);
    float defBdR, defBdG, defBdB, defBdA;
    unpackRgbaLinear(_borderRgba, &defBdR, &defBdG, &defBdB, &defBdA);

    for (SceneFrameItem *item in candidates) {
        if (oom) break;
        if (item->hiddenByDrag) continue;
        double wx = item->useWorldCoords ? item->x : (item->x - originX);
        double wy = item->useWorldCoords ? item->y : (item->y - originY);
        double sx = wx * z + panX;
        double sy = wy * z + panY;
        double sw = item->w * z;
        double sh = item->h * z;

        // Fast viewport frustum culling (with shadow margin)
        double margin = 24.0;
        if (sx + sw < -margin || sy + sh < -margin || sx > vpW + margin || sy > vpH + margin) {
            continue;
        }
        if (sw < 0.25 || sh < 0.25) continue;

        // When scene has overlapping frames, flush the current painter batch before starting a frame that overlaps it.
        if (_sceneHasOverlaps && curBoxCount > 0) {
            BOOL overlapsBatch = NO;
            float bx0 = (float)sx, by0 = (float)sy, bx1 = (float)(sx + sw), by1 = (float)(sy + sh);
            for (NSUInteger bi = 0; bi < curBoxCount; ++bi) {
                ScreenBox b = _batchBoxScratch[bi];
                if (bx0 < b.x1 && bx1 > b.x0 && by0 < b.y1 && by1 > b.y0) {
                    overlapsBatch = YES;
                    break;
                }
            }
            if (overlapsBatch) {
                curBatch.fCount = frameCount - curBatch.fStart;
                curBatch.ovCount = ovCount - curBatch.ovStart;
                curBatch.dtCount = dtCount - curBatch.dtStart;
                if (!ensureArrayCapacity((void **)&_batchScratch, &_batchCap, batchCount + 1, sizeof(DrawBatch))) {
                    oom = YES; break;
                }
                _batchScratch[batchCount++] = curBatch;
                curBatch = (DrawBatch){frameCount, 0, ovCount, 0, dtCount, 0};
                curBoxCount = 0;
            }
        }
        if (_sceneHasOverlaps && (item->snapshotKey.length > 0 || item->overviewPath.length > 0)) {
            if (!ensureArrayCapacity((void **)&_batchBoxScratch, &_batchBoxCap, curBoxCount + 1, sizeof(ScreenBox))) {
                oom = YES; break;
            }
            _batchBoxScratch[curBoxCount++] = (ScreenBox){(float)sx, (float)sy, (float)(sx + sw), (float)(sy + sh)};
        }

        uint32_t itemFlags = item->flags;
        if (_marqueeActive && item->receivesSelection &&
            !(itemFlags & (METAL_FRAME_IS_REFERENCE | METAL_FRAME_IS_RACE))) {
            BOOL inMarquee = !item->useWorldCoords &&
                item->x < mx1 && item->x + item->w > mx0 &&
                item->y < my1 && item->y + item->h > my0;
            BOOL isWork = [_stateWorking containsObject:item->ownerFrameId];
            if (inMarquee && !isWork && !(itemFlags & METAL_FRAME_WORKING)) {
                itemFlags |= METAL_FRAME_SELECTED;
            } else {
                itemFlags &= ~METAL_FRAME_SELECTED;
            }
        }
        float screenRadius = (float)fmin(fmax(0.0, item->radius * z), fmin(sw, sh) * 0.5);
        float shadowPad = (z < 0.15) ? 4.0f : (float)fmin(20.0, fmax(6.0, 14.0 * fmin(1.0, z)));
        if (itemFlags & (METAL_FRAME_SELECTED | METAL_FRAME_HOVERED)) {
            shadowPad = fmaxf(shadowPad, 6.0f);
        }
        if (itemFlags & METAL_FRAME_WORKING) {
            shadowPad = fmaxf(shadowPad, 10.0f);
            hasWorkingAnim = YES;
        }

        // Append Frame Chrome instance
        if (!ensureArrayCapacity((void **)&_frameInstScratch, &_frameInstCap, frameCount + 1, sizeof(GpuFrameInstance))) {
            oom = YES; break;
        }
        NSUInteger frameInstIdx = frameCount;
        GpuFrameInstance fi;
        fi.x = (float)sx;
        fi.y = (float)sy;
        fi.w = (float)sw;
        fi.h = (float)sh;
        if (item->hasCustomBg) {
            unpackRgbaLinear(item->bgRgba, &fi.bgR, &fi.bgG, &fi.bgB, &fi.bgA);
        } else {
            fi.bgR = defCardR; fi.bgG = defCardG; fi.bgB = defCardB; fi.bgA = defCardA;
        }
        if (item->hasCustomBorder) {
            unpackRgbaLinear(item->borderRgba, &fi.bdR, &fi.bdG, &fi.bdB, &fi.bdA);
        } else {
            fi.bdR = defBdR; fi.bdG = defBdG; fi.bdB = defBdB; fi.bdA = defBdA;
        }
        fi.radius = screenRadius;
        fi.flags = itemFlags;
        fi.shadowPad = shadowPad;
        fi.workingRgba = (itemFlags & METAL_FRAME_WORKING) ? item->workingRgba : 0u;
        _frameInstScratch[frameCount++] = fi;

        // Texture pyramid resolution
        NSString *baseId = item->snapshotKey.length > 0 ? item->snapshotKey : item->overviewPath;
        if (!baseId.length) continue;

        double screenMaxPx = fmax(sw, sh) * (double)backingScale;
        double stripDocHForTier = (item->tileCount > 0) ? fmin((double)item->tileHeight, item->h) : item->h;
        double stripMaxScreenPx = fmax(sw, stripDocHForTier * z) * (double)backingScale;

        // Tier 0: 128px mipmapped overview (always kept warm for instant zero-blank fallback)
        NSString *ovKey = item->ovPoolKey ?: [@"ov:" stringByAppendingString:baseId];
        MetalPoolSlot ovSlot = {0};
        int32_t ovSlice = _overviewPool ? [_overviewPool lookupKey:ovKey frameSeq:seq outSlot:&ovSlot] : -1;
        if (ovSlice >= 0) {
            frameHits++;
            if (!ensureArrayCapacity((void **)&_ovInstScratch, &_ovInstCap, ovCount + 1, sizeof(GpuTileInstance))) {
                oom = YES; break;
            }
            GpuTileInstance ti = {
                (float)sx, (float)sy, (float)sw, (float)sh,
                ovSlot.uvX, ovSlot.uvY, ovSlot.uvW, ovSlot.uvH,
                (float)sx, (float)sy, (float)sw, (float)sh,
                screenRadius, (uint32_t)ovSlot.bankSlice, 1.0f, (uint32_t)ovSlot.bankIndex
            };
            _ovInstScratch[ovCount++] = ti;
        } else {
            frameMisses++;
            [self requestOverviewDecodeForKey:ovKey poolId:0 snapshotKey:item->snapshotKey explicitPath:item->overviewPath now:now];
        }

        // True 2x strip pyramid selection keyed on the strip's LONGEST physical screen edge
        // (`stripMaxScreenPx`), matching `stripTierMaxPx` (which caps max(w, h)).
        // Thresholds stay strictly BELOW each tier's resolution (460 < 511, 960 < 1020, 1920 < 2040)
        // so neither portrait iOS strips nor landscape Web strips ever suffer bilinear upscaling blur:
        //   Tier -1 (hi:, 511px whole-frame from -m1):   stripMaxScreenPx <= 220px
        //   Tier 0  (sf1, 511px, 1 slice/strip):         220px < stripMaxScreenPx <= 460px
        //   Tier 1  (sf2, 1020px, 2 slices/strip):       460px < stripMaxScreenPx <= 960px
        //   Tier 2  (sf4, 2040px, 4-8 slices/strip):     960px < stripMaxScreenPx <= 1920px
        //   Tier 3  (st,  native 2x Retina 2880px):      stripMaxScreenPx > 1920px
        int32_t targetTier = -1;
        if (allowHiDetail) {
            if (item->tileCount > 1) {
                if (stripMaxScreenPx > 1920.0) targetTier = 3;
                else if (stripMaxScreenPx > 960.0) targetTier = 2;
                else if (stripMaxScreenPx > 460.0) targetTier = 1;
                else if (stripMaxScreenPx > 220.0) targetTier = 0;
            } else {
                if (screenMaxPx > 1920.0) targetTier = 3;
                else if (screenMaxPx > 960.0) targetTier = 2;
                else if (screenMaxPx > 460.0) targetTier = 1;
                else if (item->tileCount == 1 && screenMaxPx > 220.0) targetTier = 0;
            }
        }

        // Tier 1 (whole-frame 511px overview decoded from -m1): active when targetTier < 0 (or un-tiled refs),
        // AND also painted as a zero-flash warm fallback if already resident while targetTier decodes.
        // Skip `_detailPool` lookup completely at overview zoom when `ovSlice >= 0` (eliminates 4,000 lookups/frame).
        BOOL wantHiPrimary = (allowHiDetail && screenMaxPx > 104.0 && (item->tileCount <= 0 || targetTier < 0));
        NSString *hiKey = nil;
        MetalPoolSlot hiSlot = {0};
        int32_t hiSlice = -1;
        if (wantHiPrimary || targetTier >= 0 || ovSlice < 0) {
            hiKey = item->hiPoolKey ?: [@"hi:" stringByAppendingString:baseId];
            hiSlice = _detailPool ? [_detailPool lookupKey:hiKey frameSeq:seq outSlot:&hiSlot] : -1;
        }
        // While a cold uncached frame is still capturing (no overview or detail texture yet), use a calm
        // matte canvas-tinted surface instead of a stark pure-white card flash.
        if (ovSlice < 0 && hiSlice < 0 && !item->hasCustomBg) {
            uint32_t placeholderRgba = _darkMode ? 0x19191CFFu : 0xECECEFFFu;
            unpackRgbaLinear(
                placeholderRgba,
                &_frameInstScratch[frameInstIdx].bgR,
                &_frameInstScratch[frameInstIdx].bgG,
                &_frameInstScratch[frameInstIdx].bgB,
                &_frameInstScratch[frameInstIdx].bgA
            );
        }
        if (wantHiPrimary) {
            if (hiSlice >= 0) {
                frameHits++;
                if (!ensureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(GpuTileInstance))) {
                    oom = YES; break;
                }
                GpuTileInstance ti = {
                    (float)sx, (float)sy, (float)sw, (float)sh,
                    hiSlot.uvX, hiSlot.uvY, hiSlot.uvW, hiSlot.uvH,
                    (float)sx, (float)sy, (float)sw, (float)sh,
                    screenRadius, (uint32_t)hiSlot.bankSlice, 1.0f, (uint32_t)hiSlot.bankIndex
                };
                _dtInstScratch[dtCount++] = ti;
            } else {
                frameMisses++;
                if (detailCanDecode && newDetailDecodes < kMaxDetailDecodesPerFrame) {
                    newDetailDecodes++;
                    [self requestOverviewDecodeForKey:hiKey poolId:1 snapshotKey:item->snapshotKey explicitPath:item->overviewPath now:now];
                } else if (detailCanRetryOnRetire) {
                    atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
                } else if (detailCanDecode) {
                    deferredDetailForSettle = YES;
                }
            }
        }

        if (targetTier >= 0) {
            int32_t stripCount = (item->tileCount > 0) ? item->tileCount : 1;
            double stripDocH = (item->tileCount > 0) ? (double)item->tileHeight : item->h;
            NSString *targetTag = stripTierTag(targetTier);
            BOOL emittedHiFallback = NO;

            for (int32_t sIdx = 0; sIdx < stripCount && !oom; ++sIdx) {
                double docY0 = (double)sIdx * stripDocH;
                double docH = fmin(stripDocH, item->h - docY0);
                if (docH <= 0.0) break;

                double stripSy = sy + docY0 * z;
                double stripSh = docH * z;
                // Frustum cull this vertical strip
                if (stripSy + stripSh < -2.0 || stripSy > vpH + 2.0) continue;

                NSString *explicitStrip = (sIdx < (int32_t)item->tilePaths.count) ? item->tilePaths[(NSUInteger)sIdx] : nil;

                // Visible normalized sub-rect inside this strip [0..1]
                double vx0 = fmax(0.0, (0.0 - sx) / fmax(1.0, sw));
                double vx1 = fmin(1.0, (vpW - sx) / fmax(1.0, sw));
                double vy0 = fmax(0.0, (0.0 - stripSy) / fmax(1.0, stripSh));
                double vy1 = fmin(1.0, (vpH - stripSy) / fmax(1.0, stripSh));
                if (vx1 <= vx0 || vy1 <= vy0) continue;

                if (targetTier == 0) {
                    NSString *sfKey = [NSString stringWithFormat:@"sf1:%@:%d", baseId, sIdx];
                    MetalPoolSlot sfSlot = {0};
                    int32_t sfSlice = _detailPool ? [_detailPool lookupKey:sfKey frameSeq:seq outSlot:&sfSlot] : -1;
                    if (sfSlice >= 0) {
                        frameHits++;
                        if (!ensureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(GpuTileInstance))) {
                            oom = YES; break;
                        }
                        GpuTileInstance ti = {
                            (float)sx, (float)stripSy, (float)sw, (float)stripSh,
                            sfSlot.uvX, sfSlot.uvY, sfSlot.uvW, sfSlot.uvH,
                            (float)sx, (float)sy, (float)sw, (float)sh,
                            screenRadius, (uint32_t)sfSlot.bankSlice, 1.0f, (uint32_t)sfSlot.bankIndex
                        };
                        _dtInstScratch[dtCount++] = ti;
                    } else {
                        // Fall back to any cached finer tier (sf2/sf4/st) or warm hi: while sf1 decodes on zoom-out!
                        BOOL drewFiner = NO;
                        for (int32_t fbTier = 1; fbTier <= 3 && !oom; ++fbTier) {
                            NSString *fbTag = stripTierTag(fbTier);
                            StripMeta *fbMeta = _stripMetaCache[[NSString stringWithFormat:@"meta:%@:%@:%d", fbTag, baseId, sIdx]];
                            if (!fbMeta || !fbMeta->valid || (fbMeta->fallbackToOverview && sIdx > 0)) continue;
                            double fbSy = fbMeta->fallbackToOverview ? sy : stripSy;
                            double fbSh = fbMeta->fallbackToOverview ? sh : stripSh;
                            double fbVy0 = fbMeta->fallbackToOverview ? fmax(0.0, (0.0 - sy) / fmax(1.0, sh)) : vy0;
                            double fbVy1 = fbMeta->fallbackToOverview ? fmin(1.0, (vpH - sy) / fmax(1.0, sh)) : vy1;
                            if (fbVy1 <= fbVy0) continue;
                            int32_t fiw = fbMeta->pixelW, fih = fbMeta->pixelH;
                            int32_t fc0 = MAX(0, (int32_t)floor(vx0 * fiw / (double)DETAIL_CONTENT));
                            int32_t fc1 = MIN(fbMeta->cols - 1, (int32_t)floor(vx1 * fiw / (double)DETAIL_CONTENT));
                            int32_t fr0 = MAX(0, (int32_t)floor(fbVy0 * fih / (double)DETAIL_CONTENT));
                            int32_t fr1 = MIN(fbMeta->rows - 1, (int32_t)floor(fbVy1 * fih / (double)DETAIL_CONTENT));
                            BOOL drewAny = NO;
                            for (int32_t r = fr0; r <= fr1 && !oom; ++r) {
                                int32_t py0 = r * (int32_t)DETAIL_CONTENT;
                                int32_t ph = MIN((int32_t)DETAIL_CONTENT, fih - py0);
                                double qy = fbSy + ((double)py0 / (double)fih) * fbSh;
                                double qh = ((double)ph / (double)fih) * fbSh;
                                for (int32_t c = fc0; c <= fc1; ++c) {
                                    int32_t px0 = c * (int32_t)DETAIL_CONTENT;
                                    int32_t pw = MIN((int32_t)DETAIL_CONTENT, fiw - px0);
                                    double qx = sx + ((double)px0 / (double)fiw) * sw;
                                    double qw = ((double)pw / (double)fiw) * sw;
                                    NSString *fbKey = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", fbTag, baseId, sIdx, c, r];
                                    MetalPoolSlot fbSlot = {0};
                                    int32_t fbSlice = _detailPool ? [_detailPool lookupKey:fbKey frameSeq:seq outSlot:&fbSlot] : -1;
                                    if (fbSlice >= 0) {
                                        if (!ensureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(GpuTileInstance))) {
                                            oom = YES; break;
                                        }
                                        GpuTileInstance ti = {
                                            (float)qx, (float)qy, (float)qw, (float)qh,
                                            fbSlot.uvX, fbSlot.uvY, fbSlot.uvW, fbSlot.uvH,
                                            (float)sx, (float)sy, (float)sw, (float)sh,
                                            screenRadius, (uint32_t)fbSlot.bankSlice, 1.0f, (uint32_t)fbSlot.bankIndex
                                        };
                                        _dtInstScratch[dtCount++] = ti;
                                        drewAny = YES;
                                    }
                                }
                            }
                            if (drewAny) { drewFiner = YES; break; }
                        }
                        if (!drewFiner && !wantHiPrimary && !emittedHiFallback && hiSlice >= 0 && !oom) {
                            if (ensureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(GpuTileInstance))) {
                                GpuTileInstance ti = {
                                    (float)sx, (float)sy, (float)sw, (float)sh,
                                    hiSlot.uvX, hiSlot.uvY, hiSlot.uvW, hiSlot.uvH,
                                    (float)sx, (float)sy, (float)sw, (float)sh,
                                    screenRadius, (uint32_t)hiSlot.bankSlice, 1.0f, (uint32_t)hiSlot.bankIndex
                                };
                                _dtInstScratch[dtCount++] = ti;
                                emittedHiFallback = YES;
                            } else {
                                oom = YES;
                            }
                        }
                        frameMisses++;
                        if (detailCanDecode && newDetailDecodes < kMaxDetailDecodesPerFrame) {
                            newDetailDecodes++;
                            [self requestStripFitDecodeForKey:sfKey snapshotKey:item->snapshotKey explicitPath:explicitStrip stripIdx:sIdx now:now];
                        } else if (detailCanRetryOnRetire) {
                            atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
                        } else if (detailCanDecode) {
                            deferredDetailForSettle = YES;
                        }
                    }
                    continue;
                }

                // Target tier >= 1 (sf2 / sf4 / st): inspect target residency first so we only emit fallback tiers when incomplete.
                NSString *metaKey = [NSString stringWithFormat:@"meta:%@:%@:%d", targetTag, baseId, sIdx];
                StripMeta *meta = _stripMetaCache[metaKey];
                BOOL targetComplete = NO;
                double mapSy = stripSy, mapSh = stripSh, mapVy0 = vy0, mapVy1 = vy1;
                int32_t c0 = 0, c1 = -1, r0 = 0, r1 = -1;
                NSMutableArray<NSNumber *> *missingCoords = nil;

                if (meta && meta->valid) {
                    if (meta->fallbackToOverview && sIdx > 0) continue;
                    mapSy = meta->fallbackToOverview ? sy : stripSy;
                    mapSh = meta->fallbackToOverview ? sh : stripSh;
                    mapVy0 = meta->fallbackToOverview ? fmax(0.0, (0.0 - sy) / fmax(1.0, sh)) : vy0;
                    mapVy1 = meta->fallbackToOverview ? fmin(1.0, (vpH - sy) / fmax(1.0, sh)) : vy1;
                    if (mapVy1 <= mapVy0) continue;
                    int32_t iw = meta->pixelW, ih = meta->pixelH;
                    c0 = MAX(0, (int32_t)floor(vx0 * iw / (double)DETAIL_CONTENT));
                    c1 = MIN(meta->cols - 1, (int32_t)floor(vx1 * iw / (double)DETAIL_CONTENT));
                    r0 = MAX(0, (int32_t)floor(mapVy0 * ih / (double)DETAIL_CONTENT));
                    r1 = MIN(meta->rows - 1, (int32_t)floor(mapVy1 * ih / (double)DETAIL_CONTENT));
                    targetComplete = YES;
                    for (int32_t r = r0; r <= r1; ++r) {
                        for (int32_t c = c0; c <= c1; ++c) {
                            NSString *k = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", targetTag, baseId, sIdx, c, r];
                            if (!_detailPool || [_detailPool lookupKey:k frameSeq:seq outSlot:NULL] < 0) {
                                targetComplete = NO;
                                if (!missingCoords) missingCoords = [NSMutableArray arrayWithCapacity:MAX_SUBTILES_PER_JOB];
                                if (missingCoords.count < MAX_SUBTILES_PER_JOB) {
                                    uint32_t packed = (((uint32_t)r & 0xFFFFu) << 16) | ((uint32_t)c & 0xFFFFu);
                                    [missingCoords addObject:@(packed)];
                                }
                            }
                        }
                    }
                }

                // If target tier isn't 100% resident yet, paint any cached neighbor tiers underneath (coarser first, then finer)
                // so neither zooming in nor zooming out ever dips back to blurry 128px overview!
                if (!targetComplete && _detailPool) {
                    if (!wantHiPrimary && !emittedHiFallback && hiSlice >= 0 && !oom) {
                        if (ensureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(GpuTileInstance))) {
                            GpuTileInstance ti = {
                                (float)sx, (float)sy, (float)sw, (float)sh,
                                hiSlot.uvX, hiSlot.uvY, hiSlot.uvW, hiSlot.uvH,
                                (float)sx, (float)sy, (float)sw, (float)sh,
                                screenRadius, (uint32_t)hiSlot.bankSlice, 1.0f, (uint32_t)hiSlot.bankIndex
                            };
                            _dtInstScratch[dtCount++] = ti;
                            emittedHiFallback = YES;
                        } else {
                            oom = YES;
                        }
                    }
                    if (!oom && item->tileCount >= 1) {
                        NSString *sfKey = [NSString stringWithFormat:@"sf1:%@:%d", baseId, sIdx];
                        MetalPoolSlot sfSlot = {0};
                        int32_t sfSlice = [_detailPool lookupKey:sfKey frameSeq:seq outSlot:&sfSlot];
                        if (sfSlice >= 0) {
                            if (!ensureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(GpuTileInstance))) {
                                oom = YES; break;
                            }
                            GpuTileInstance ti = {
                                (float)sx, (float)stripSy, (float)sw, (float)stripSh,
                                sfSlot.uvX, sfSlot.uvY, sfSlot.uvW, sfSlot.uvH,
                                (float)sx, (float)sy, (float)sw, (float)sh,
                                screenRadius, (uint32_t)sfSlot.bankSlice, 1.0f, (uint32_t)sfSlot.bankIndex
                            };
                            _dtInstScratch[dtCount++] = ti;
                        }
                    }
                    for (int32_t fbTier = 1; fbTier <= 3 && !oom; ++fbTier) {
                        if (fbTier == targetTier) continue;
                        NSString *fbTag = stripTierTag(fbTier);
                        StripMeta *fbMeta = _stripMetaCache[[NSString stringWithFormat:@"meta:%@:%@:%d", fbTag, baseId, sIdx]];
                        if (!fbMeta || !fbMeta->valid || (fbMeta->fallbackToOverview && sIdx > 0)) continue;
                        double fbSy = fbMeta->fallbackToOverview ? sy : stripSy;
                        double fbSh = fbMeta->fallbackToOverview ? sh : stripSh;
                        double fbVy0 = fbMeta->fallbackToOverview ? fmax(0.0, (0.0 - sy) / fmax(1.0, sh)) : vy0;
                        double fbVy1 = fbMeta->fallbackToOverview ? fmin(1.0, (vpH - sy) / fmax(1.0, sh)) : vy1;
                        if (fbVy1 <= fbVy0) continue;
                        int32_t fiw = fbMeta->pixelW, fih = fbMeta->pixelH;
                        int32_t fc0 = MAX(0, (int32_t)floor(vx0 * fiw / (double)DETAIL_CONTENT));
                        int32_t fc1 = MIN(fbMeta->cols - 1, (int32_t)floor(vx1 * fiw / (double)DETAIL_CONTENT));
                        int32_t fr0 = MAX(0, (int32_t)floor(fbVy0 * fih / (double)DETAIL_CONTENT));
                        int32_t fr1 = MIN(fbMeta->rows - 1, (int32_t)floor(fbVy1 * fih / (double)DETAIL_CONTENT));
                        for (int32_t r = fr0; r <= fr1 && !oom; ++r) {
                            int32_t py0 = r * (int32_t)DETAIL_CONTENT;
                            int32_t ph = MIN((int32_t)DETAIL_CONTENT, fih - py0);
                            double qy = fbSy + ((double)py0 / (double)fih) * fbSh;
                            double qh = ((double)ph / (double)fih) * fbSh;
                            for (int32_t c = fc0; c <= fc1; ++c) {
                                int32_t px0 = c * (int32_t)DETAIL_CONTENT;
                                int32_t pw = MIN((int32_t)DETAIL_CONTENT, fiw - px0);
                                double qx = sx + ((double)px0 / (double)fiw) * sw;
                                double qw = ((double)pw / (double)fiw) * sw;
                                NSString *fbKey = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", fbTag, baseId, sIdx, c, r];
                                MetalPoolSlot fbSlot = {0};
                                int32_t fbSlice = [_detailPool lookupKey:fbKey frameSeq:seq outSlot:&fbSlot];
                                if (fbSlice >= 0) {
                                    if (!ensureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(GpuTileInstance))) {
                                        oom = YES; break;
                                    }
                                    GpuTileInstance ti = {
                                        (float)qx, (float)qy, (float)qw, (float)qh,
                                        fbSlot.uvX, fbSlot.uvY, fbSlot.uvW, fbSlot.uvH,
                                        (float)sx, (float)sy, (float)sw, (float)sh,
                                        screenRadius, (uint32_t)fbSlot.bankSlice, 1.0f, (uint32_t)fbSlot.bankIndex
                                    };
                                    _dtInstScratch[dtCount++] = ti;
                                }
                            }
                        }
                    }
                }

                if (!meta || !meta->valid) {
                    frameMisses++;
                    if (detailCanDecode && newDetailDecodes < kMaxDetailDecodesPerFrame) {
                        newDetailDecodes++;
                        [self requestStripDecodeForBaseId:baseId
                                              snapshotKey:item->snapshotKey
                                             explicitPath:explicitStrip
                                             overviewPath:item->overviewPath
                                                 stripIdx:sIdx
                                                     tier:targetTier
                                            visFracBounds:CGRectMake(vx0, vy0, vx1 - vx0, vy1 - vy0)
                                            missingCoords:nil
                                                      now:now];
                    } else if (detailCanRetryOnRetire) {
                        atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
                    } else if (detailCanDecode) {
                        deferredDetailForSettle = YES;
                    }
                    continue;
                }

                int32_t iw = meta->pixelW, ih = meta->pixelH;
                for (int32_t r = r0; r <= r1 && !oom; ++r) {
                    int32_t py0 = r * (int32_t)DETAIL_CONTENT;
                    int32_t ph = MIN((int32_t)DETAIL_CONTENT, ih - py0);
                    double qy = mapSy + ((double)py0 / (double)ih) * mapSh;
                    double qh = ((double)ph / (double)ih) * mapSh;
                    for (int32_t c = c0; c <= c1; ++c) {
                        int32_t px0 = c * (int32_t)DETAIL_CONTENT;
                        int32_t pw = MIN((int32_t)DETAIL_CONTENT, iw - px0);
                        double qx = sx + ((double)px0 / (double)iw) * sw;
                        double qw = ((double)pw / (double)iw) * sw;

                        NSString *stKey = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", targetTag, baseId, sIdx, c, r];
                        MetalPoolSlot stSlot = {0};
                        int32_t stSlice = _detailPool ? [_detailPool lookupKey:stKey frameSeq:seq outSlot:&stSlot] : -1;
                        if (stSlice >= 0) {
                            frameHits++;
                            if (!ensureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(GpuTileInstance))) {
                                oom = YES; break;
                            }
                            GpuTileInstance ti = {
                                (float)qx, (float)qy, (float)qw, (float)qh,
                                stSlot.uvX, stSlot.uvY, stSlot.uvW, stSlot.uvH,
                                (float)sx, (float)sy, (float)sw, (float)sh,
                                screenRadius, (uint32_t)stSlot.bankSlice, 1.0f, (uint32_t)stSlot.bankIndex
                            };
                            _dtInstScratch[dtCount++] = ti;
                        } else {
                            frameMisses++;
                        }
                    }
                }
                if (missingCoords.count > 0 && !oom) {
                    if (detailCanDecode && newDetailDecodes < kMaxDetailDecodesPerFrame) {
                        newDetailDecodes++;
                        [self requestStripDecodeForBaseId:baseId
                                              snapshotKey:item->snapshotKey
                                             explicitPath:explicitStrip
                                             overviewPath:item->overviewPath
                                                 stripIdx:sIdx
                                                     tier:targetTier
                                            visFracBounds:CGRectMake(vx0, vy0, vx1 - vx0, vy1 - vy0)
                                            missingCoords:missingCoords
                                                      now:now];
                    } else if (detailCanRetryOnRetire) {
                        atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
                    } else if (detailCanDecode) {
                        deferredDetailForSettle = YES;
                    }
                }
            }
        }
    }

    // Finalize trailing batch
    curBatch.fCount = frameCount - curBatch.fStart;
    curBatch.ovCount = ovCount - curBatch.ovStart;
    curBatch.dtCount = dtCount - curBatch.dtStart;
    if (!oom && (curBatch.fCount > 0 || curBatch.ovCount > 0 || curBatch.dtCount > 0)) {
        if (ensureArrayCapacity((void **)&_batchScratch, &_batchCap, batchCount + 1, sizeof(DrawBatch))) {
            _batchScratch[batchCount++] = curBatch;
        }
    }

    // Upload CPU instance arrays to triple-buffered shared MTLBuffers
    id<MTLBuffer> frameBuf = [self ensureBufferSlot:_frameBuffers caps:_frameBufCaps ringIdx:_ringIdx neededBytes:frameCount * sizeof(GpuFrameInstance)];
    if (frameBuf && frameCount > 0) {
        memcpy(frameBuf.contents, _frameInstScratch, frameCount * sizeof(GpuFrameInstance));
    }

    NSUInteger totalTileInst = ovCount + dtCount;
    id<MTLBuffer> tileBuf = [self ensureBufferSlot:_tileBuffers caps:_tileBufCaps ringIdx:_ringIdx neededBytes:totalTileInst * sizeof(GpuTileInstance)];
    if (tileBuf && totalTileInst > 0) {
        uint8_t *dst = (uint8_t *)tileBuf.contents;
        if (ovCount > 0) {
            memcpy(dst, _ovInstScratch, ovCount * sizeof(GpuTileInstance));
        }
        if (dtCount > 0) {
            memcpy(dst + ovCount * sizeof(GpuTileInstance), _dtInstScratch, dtCount * sizeof(GpuTileInstance));
        }
    }

    // Build Pass 3 GPU instanced labels (CoreText Metal Label Atlas + SDF dots)
    BOOL labelNeedsMoreFrames = NO;
    NSUInteger labelCount = [self buildVisibleLabelInstancesWithCandidates:candidates
                                                                       vpW:vpW
                                                                       vpH:vpH
                                                              backingScale:backingScale
                                                                      zoom:z
                                                                      panX:panX
                                                                      panY:panY
                                                                   originX:originX
                                                                   originY:originY
                                                                  inMotion:inMotion
                                                            outNeedsRedraw:&labelNeedsMoreFrames];
    id<MTLBuffer> labelBuf = (labelCount > 0)
        ? [self ensureBufferSlot:_labelBuffers caps:_labelBufCaps ringIdx:_ringIdx neededBytes:labelCount * sizeof(GpuLabelInstance)]
        : nil;
    if (labelBuf && labelCount > 0) {
        memcpy(labelBuf.contents, _labelInstScratch, labelCount * sizeof(GpuLabelInstance));
    }

    // Encode Render Pass (<= 4 instanced draws when non-overlapping; exact painter-ordered batches on overlap)
    MTLRenderPassDescriptor *rpd = [MTLRenderPassDescriptor renderPassDescriptor];
    rpd.colorAttachments[0].texture = drawable.texture;
    rpd.colorAttachments[0].loadAction = MTLLoadActionClear;
    rpd.colorAttachments[0].storeAction = MTLStoreActionStore;
    float bgR, bgG, bgB, bgA;
    unpackRgbaLinear(_canvasBgRgba, &bgR, &bgG, &bgB, &bgA);
    rpd.colorAttachments[0].clearColor = MTLClearColorMake(bgR, bgG, bgB, 1.0);

    BOOL reduceMotion = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    GpuUniforms uniforms;
    uniforms.viewportW = (float)vpW;
    uniforms.viewportH = (float)vpH;
    uniforms.backingScale = (float)backingScale;
    uniforms.zoom = (float)z;
    unpackRgbaLinear(_accentRgba, &uniforms.accentR, &uniforms.accentG, &uniforms.accentB, &uniforms.accentA);
    uniforms.timeSec = (float)(now - _startTimeSec);
    uniforms.darkMode = _darkMode ? 1u : 0u;
    uniforms.motion = reduceMotion ? 0.0f : 1.0f;
    uniforms._pad1 = 0.0f;
    if (reduceMotion) hasWorkingAnim = NO;

    id<MTLCommandBuffer> cb = [_commandQueue commandBuffer];
    id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rpd];

    uint64_t drawCalls = 0;
    NSArray<id<MTLTexture>> *ovBanks = _overviewPool.textures;
    NSArray<id<MTLTexture>> *dtBanks = _detailPool.textures;
    for (NSUInteger bi = 0; bi < batchCount; ++bi) {
        DrawBatch b = _batchScratch[bi];
        if (b.fCount > 0 && frameBuf) {
            [enc setRenderPipelineState:_framePipeline];
            [enc setVertexBytes:&uniforms length:sizeof(uniforms) atIndex:0];
            [enc setVertexBuffer:frameBuf offset:b.fStart * sizeof(GpuFrameInstance) atIndex:1];
            [enc setFragmentBytes:&uniforms length:sizeof(uniforms) atIndex:0];
            [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:b.fCount];
            drawCalls++;
        }
        if ((b.ovCount > 0 || b.dtCount > 0) && tileBuf) {
            [enc setRenderPipelineState:_tilePipeline];
            [enc setVertexBytes:&uniforms length:sizeof(uniforms) atIndex:0];
            [enc setFragmentBytes:&uniforms length:sizeof(uniforms) atIndex:0];
            if (b.ovCount > 0 && ovBanks.count > 0) {
                [enc setVertexBuffer:tileBuf offset:b.ovStart * sizeof(GpuTileInstance) atIndex:1];
                for (NSUInteger k = 0; k < MAX_TEX_BANKS; ++k) {
                    [enc setFragmentTexture:(k < ovBanks.count ? ovBanks[k] : ovBanks[0]) atIndex:k];
                }
                [enc setFragmentSamplerState:_overviewSampler atIndex:0];
                [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:b.ovCount];
                drawCalls++;
            }
            if (b.dtCount > 0 && dtBanks.count > 0) {
                [enc setVertexBuffer:tileBuf offset:(ovCount + b.dtStart) * sizeof(GpuTileInstance) atIndex:1];
                for (NSUInteger k = 0; k < MAX_TEX_BANKS; ++k) {
                    [enc setFragmentTexture:(k < dtBanks.count ? dtBanks[k] : dtBanks[0]) atIndex:k];
                }
                [enc setFragmentSamplerState:_detailSampler atIndex:0];
                [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:b.dtCount];
                drawCalls++;
            }
        }
    }

    if (labelCount > 0 && labelBuf && _labelPipeline && _labelAtlas.texture) {
        [enc setRenderPipelineState:_labelPipeline];
        [enc setVertexBytes:&uniforms length:sizeof(uniforms) atIndex:0];
        [enc setVertexBuffer:labelBuf offset:0 atIndex:1];
        [enc setFragmentBytes:&uniforms length:sizeof(uniforms) atIndex:0];
        [enc setFragmentTexture:_labelAtlas.texture atIndex:0];
        [enc setFragmentSamplerState:_labelSampler atIndex:0];
        [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:labelCount];
        drawCalls++;
    }

    // Pass 4 (optional): GPU-native live marquee selection box on top of frames, tiles, and labels
    if (_marqueeActive && _framePipeline && (_marqueeW > 0.0 || _marqueeH > 0.0)) {
        GpuFrameInstance mq = {0};
        mq.x = (float)((_marqueeX - originX) * z + panX);
        mq.y = (float)((_marqueeY - originY) * z + panY);
        mq.w = (float)fmax(1.0, _marqueeW * z);
        mq.h = (float)fmax(1.0, _marqueeH * z);
        mq.radius = 2.0f;
        mq.flags = METAL_FRAME_MARQUEE_BOX;
        mq.shadowPad = 2.0f;
        [enc setRenderPipelineState:_framePipeline];
        [enc setVertexBytes:&uniforms length:sizeof(uniforms) atIndex:0];
        [enc setVertexBytes:&mq length:sizeof(mq) atIndex:1];
        [enc setFragmentBytes:&uniforms length:sizeof(uniforms) atIndex:0];
        [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:1];
        drawCalls++;
    }

    [enc endEncoding];

    // Record CPU-side visible/hit counters + wire GPU & real MTLDrawable presentation telemetry
    os_unfair_lock_lock(&_perfLock);
    _perfDrawCalls += drawCalls;
    _perfVisibleFrames = (uint32_t)frameCount;
    _perfVisibleTiles = (uint32_t)totalTileInst;
    _perfTileHits += frameHits;
    _perfTileMisses += frameMisses;
    os_unfair_lock_unlock(&_perfLock);

    uint64_t submittedSeq = seq;
    __weak MetalCanvasView *weakSelf = self;
    [cb addCompletedHandler:^(id<MTLCommandBuffer> completed) {
        MetalCanvasView *s = weakSelf;
        if (!s) return;
        // Advance retired GPU frame sequence atomically so texture pool slots sampled by this frame may now be reused.
        uint64_t prev = atomic_load_explicit(&s->_completedFrameSeq, memory_order_relaxed);
        while (submittedSeq > prev &&
               !atomic_compare_exchange_weak_explicit(&s->_completedFrameSeq, &prev, submittedSeq,
                                                      memory_order_release, memory_order_relaxed)) {
        }
        if (atomic_exchange_explicit(&s->_deferredUploadRetry, false, memory_order_acq_rel)) {
            dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf markDirtyCoalesced]; });
        }
        CFTimeInterval start = completed.GPUStartTime;
        CFTimeInterval end = completed.GPUEndTime;
        if (end > start && start > 0.0) {
            double gpuMs = (end - start) * 1000.0;
            os_unfair_lock_lock(&s->_perfLock);
            s->_perfLastGpuMs = gpuMs;
            s->_perfGpuRing[s->_perfGpuHead] = gpuMs;
            s->_perfGpuHead = (s->_perfGpuHead + 1) % PERF_RING_CAP;
            if (s->_perfGpuCount < PERF_RING_CAP) s->_perfGpuCount++;
            os_unfair_lock_unlock(&s->_perfLock);
        }
    }];

    [drawable addPresentedHandler:^(id<MTLDrawable> presented) {
        MetalCanvasView *s = weakSelf;
        if (!s) return;
        double t = (double)presented.presentedTime;
        if (t <= 0.0) t = nowSec();
        os_unfair_lock_lock(&s->_perfLock);
        s->_perfFramesPresented++;
        if (s->_perfLastPresentedSec > 0.0 && t > s->_perfLastPresentedSec) {
            double dtMs = (t - s->_perfLastPresentedSec) * 1000.0;
            // Ignore idle pauses (> 250ms) when display link was asleep
            if (dtMs <= 250.0) {
                s->_perfDtRing[s->_perfDtHead] = dtMs;
                s->_perfDtHead = (s->_perfDtHead + 1) % PERF_RING_CAP;
                if (s->_perfDtCount < PERF_RING_CAP) s->_perfDtCount++;
            }
        }
        s->_perfLastPresentedSec = t;
        os_unfair_lock_unlock(&s->_perfLock);
    }];

    if (_presentsWithTransaction) {
        [cb commit];
        [cb waitUntilScheduled];
        [drawable present];
    } else {
        [cb presentDrawable:drawable];
        [cb commit];
    }
    _lastRenderSec = nowSec();
    if (dtCount > 0) {
        _lastDetailUsedSec = _lastRenderSec;
    } else if (_detailPool) {
        [self scheduleIdleDetailReclaimIfNeeded];
    }

    if (deferredDetailForSettle) {
        if (inMotion) {
            [self scheduleMotionSettleWake];
        } else {
            [self markDirtyCoalesced];
        }
    }

    if (hasWorkingAnim || labelNeedsMoreFrames) {
        if (_presentsWithTransaction) {
            if (inMotion && !hasWorkingAnim) {
                [self scheduleMotionSettleWake];
            } else {
                __weak MetalCanvasView *weakSelf2 = self;
                dispatch_async(dispatch_get_main_queue(), ^{
                    MetalCanvasView *s = weakSelf2;
                    if (s && !atomic_load_explicit(&s->_tornDown, memory_order_acquire)) {
                        [s markDirtyCoalesced];
                    }
                });
            }
        } else {
            _dirty = YES;
            _idleFrames = 0;
            [self ensureDisplayLink];
            [self setDisplayLinkPaused:NO];
        }
    }
}

#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
- (void)metalDisplayLink:(CAMetalDisplayLink *)link needsUpdate:(CAMetalDisplayLinkUpdate *)update API_AVAILABLE(macos(14.0)) {
    if (_tornDown || !_active || !self.window) {
        link.paused = YES;
        return;
    }
    if (!_dirty) {
        _idleFrames++;
        if (_idleFrames >= 3) {
            link.paused = YES;
        }
        return;
    }
    _dirty = NO;
    _idleFrames = 0;
    [self syncDrawableSize];
    [self drainReadyUploadsWithBudget:64];
    [self renderWithDrawable:update.drawable];
}
#endif

- (void)onCvDisplayLinkTick {
    atomic_store_explicit(&_cvTickPending, false, memory_order_release);
    if (_tornDown || !_active || !self.window) {
        [self setDisplayLinkPaused:YES];
        return;
    }
    if (!_dirty) {
        _idleFrames++;
        if (_idleFrames >= 3) {
            [self setDisplayLinkPaused:YES];
        }
        return;
    }
    if (_presentsWithTransaction) {
        CAMetalLayer *layer = [self metalLayer];
        if (layer) [layer setNeedsDisplay];
        return;
    }
    _dirty = NO;
    _idleFrames = 0;
    [self syncDrawableSize];
    [self drainReadyUploadsWithBudget:64];
    CAMetalLayer *layer = [self metalLayer];
    if (!layer) return;
    @autoreleasepool {
        id<CAMetalDrawable> drawable = [layer nextDrawable];
        if (drawable) [self renderWithDrawable:drawable];
    }
}

// ============================================================================
// Telemetry & Teardown
// ============================================================================

- (void)resetPerfWindow {
    os_unfair_lock_lock(&_perfLock);
    _perfFramesPresented = 0;
    _perfDrawCalls = 0;
    _perfTileHits = 0;
    _perfTileMisses = 0;
    _perfLastGpuMs = 0.0;
    _perfLastPresentedSec = 0.0;
    _perfGpuCount = 0;
    _perfGpuHead = 0;
    _perfDtCount = 0;
    _perfDtHead = 0;
    os_unfair_lock_unlock(&_perfLock);
}

- (void)fillPerfStats:(MetalPerfStats *)outStats {
    if (!outStats) return;
    memset(outStats, 0, sizeof(*outStats));
    os_unfair_lock_lock(&_perfLock);
    outStats->frames_presented = _perfFramesPresented;
    outStats->draw_calls = _perfDrawCalls;
    outStats->visible_frames = _perfVisibleFrames;
    outStats->visible_tiles = _perfVisibleTiles;
    outStats->tile_hits = _perfTileHits;
    outStats->tile_misses = _perfTileMisses;
    outStats->vram_bytes = (_overviewPool ? _overviewPool.vramBytes : 0)
                         + (_detailPool ? _detailPool.vramBytes : 0)
                         + (_labelAtlas ? _labelAtlas.vramBytes : 0);
    outStats->gpu_ms_last = _perfLastGpuMs;
    outStats->last_presented_sec = _perfLastPresentedSec;
    outStats->active = [self isLiveActive];
    computePercentiles(_perfGpuRing, _perfGpuCount, &outStats->gpu_ms_p50, &outStats->gpu_ms_p95, NULL);
    computePercentiles(_perfDtRing, _perfDtCount, &outStats->presented_dt_p50_ms, &outStats->presented_dt_p95_ms, &outStats->presented_dt_max_ms);
    os_unfair_lock_unlock(&_perfLock);
}

- (void)teardown {
    if (atomic_exchange_explicit(&_tornDown, true, memory_order_acq_rel)) return;
    atomic_store_explicit(&_active, false, memory_order_release);
    _dirty = NO;
    [self stopDisplayLink];
    CAMetalLayer *layer = [self metalLayer];
    if (layer && layer.delegate == _layerDelegateProxy) {
        layer.delegate = nil;
    }
    _layerDelegateProxy.target = nil;
    _layerDelegateProxy = nil;
    [self detachHostObserver];
    [self detachWindowObservers];
    [self removeFromSuperview];

    os_unfair_lock_lock(&gActiveMetalViewLock);
    [gLiveMetalViews removeObject:self];
    if (gActiveMetalCanvasView == self) {
        MetalCanvasView *fallback = nil;
        for (MetalCanvasView *v in gLiveMetalViews) {
            if (v && v != self && !atomic_load_explicit(&v->_tornDown, memory_order_acquire)) {
                BOOL vActive = atomic_load_explicit(&v->_active, memory_order_acquire);
                if (vActive || !fallback) fallback = v;
                if (vActive) break;
            }
        }
        gActiveMetalCanvasView = fallback;
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);

    os_unfair_lock_lock(&_readyUploadLock);
    [_readyPackets removeAllObjects];
    os_unfair_lock_unlock(&_readyUploadLock);
    [_overviewPool clearAll];
    [_detailPool clearAll];
    [_pendingDecodes removeAllObjects];
    [_negativeRetryUntil removeAllObjects];
    [_stripMetaCache removeAllObjects];
    [_spatialGrid removeAllObjects];
    [_visibleScratch removeAllObjects];
    [_itemsByOwnerId removeAllObjects];
    [_labelsById removeAllObjects];
    [_unattachedLabels removeAllObjects];
    _sceneItems = @[];
    _sceneLabels = @[];
    _lastSceneJson = nil;
    _lastStateJson = nil;
    free(_frameInstScratch); _frameInstScratch = NULL; _frameInstCap = 0;
    free(_ovInstScratch); _ovInstScratch = NULL; _ovInstCap = 0;
    free(_dtInstScratch); _dtInstScratch = NULL; _dtInstCap = 0;
    free(_labelInstScratch); _labelInstScratch = NULL; _labelInstCap = 0;
    free(_batchScratch); _batchScratch = NULL; _batchCap = 0;
    free(_batchBoxScratch); _batchBoxScratch = NULL; _batchBoxCap = 0;
    for (int i = 0; i < 3; ++i) {
        _frameBuffers[i] = nil;
        _tileBuffers[i] = nil;
        _labelBuffers[i] = nil;
        _frameBufCaps[i] = 0;
        _tileBufCaps[i] = 0;
        _labelBufCaps[i] = 0;
    }
    _overviewPool = nil;
    _detailPool = nil;
    _labelAtlas = nil;
    _framePipeline = nil;
    _tilePipeline = nil;
    _labelPipeline = nil;
    _overviewSampler = nil;
    _detailSampler = nil;
    _labelSampler = nil;
    _commandQueue = nil;
    _device = nil;
}

@end

static CVReturn cvDisplayLinkCallback(
    CVDisplayLinkRef displayLink,
    const CVTimeStamp *inNow,
    const CVTimeStamp *inOutputTime,
    CVOptionFlags flagsIn,
    CVOptionFlags *flagsOut,
    void *displayLinkContext
) {
    (void)displayLink; (void)inNow; (void)inOutputTime; (void)flagsIn; (void)flagsOut;
    MetalCanvasView *view = (__bridge MetalCanvasView *)displayLinkContext;
    if (!view) return kCVReturnSuccess;
    if (!atomic_exchange_explicit(&view->_cvTickPending, true, memory_order_acq_rel)) {
        __weak MetalCanvasView *weakView = view;
        dispatch_async(dispatch_get_main_queue(), ^{
            [weakView onCvDisplayLinkTick];
        });
    }
    return kCVReturnSuccess;
}

// ============================================================================
// C ABI Entrypoints
// ============================================================================

static inline void metalOnMain(void (^block)(void)) {
    if (NSThread.isMainThread) block();
    else dispatch_async(dispatch_get_main_queue(), block);
}

void *metal_canvas_create(void) {
    __block MetalCanvasView *view = nil;
    if (NSThread.isMainThread) {
        view = [[MetalCanvasView alloc] initWithFrame:NSMakeRect(0.0, 0.0, 1.0, 1.0)];
    } else {
        dispatch_sync(dispatch_get_main_queue(), ^{
            view = [[MetalCanvasView alloc] initWithFrame:NSMakeRect(0.0, 0.0, 1.0, 1.0)];
        });
    }
    return (__bridge_retained void *)view;
}

void *metal_canvas_create_anchor(void) {
    __block NSView *anchor = nil;
    void (^make)(void) = ^{
        anchor = [[NSView alloc] initWithFrame:NSZeroRect];
        anchor.hidden = YES;
    };
    if (NSThread.isMainThread) make();
    else dispatch_sync(dispatch_get_main_queue(), make);
    return (__bridge_retained void *)anchor;
}

void metal_canvas_attach_host(void *view, const char *host_test_id_utf8) {
    if (!view || !host_test_id_utf8 || !host_test_id_utf8[0]) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    NSString *hostId = @(host_test_id_utf8);
    metalOnMain(^{
        [v attachToHostTestId:hostId retry:45];
    });
}

void metal_canvas_set_camera(
    void *view,
    double pan_x,
    double pan_y,
    double zoom,
    double world_origin_x,
    double world_origin_y
) {
    if (!view) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    MetalCamera cam = {pan_x, pan_y, zoom, world_origin_x, world_origin_y};
    if (NSThread.isMainThread) {
        [v setCamera:cam];
    } else {
        __weak MetalCanvasView *weakV = v;
        dispatch_async(dispatch_get_main_queue(), ^{ [weakV setCamera:cam]; });
    }
}

void metal_canvas_set_scene_json(
    void *view,
    const char *json_utf8,
    const char *cache_root_utf8,
    const char *slug_utf8
) {
    if (!view) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    NSString *json = json_utf8 ? @(json_utf8) : @"";
    NSString *cacheRoot = cache_root_utf8 ? @(cache_root_utf8) : @"";
    NSString *slug = slug_utf8 ? @(slug_utf8) : @"";
    metalOnMain(^{
        [v setSceneJson:json cacheRoot:cacheRoot slug:slug];
    });
}

void metal_canvas_set_scene_state_json(
    void *view,
    const char *state_json_utf8
) {
    if (!view) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    NSString *stateJson = state_json_utf8 ? @(state_json_utf8) : @"";
    metalOnMain(^{
        [v setSceneStateJson:stateJson];
    });
}

void metal_canvas_set_theme(
    void *view,
    bool dark_mode,
    uint32_t canvas_bg_rgba,
    uint32_t card_bg_rgba,
    uint32_t border_rgba,
    uint32_t accent_rgba
) {
    if (!view) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    metalOnMain(^{
        [v setDarkMode:(dark_mode ? YES : NO)
              canvasBg:canvas_bg_rgba
                cardBg:card_bg_rgba
                border:border_rgba
                accent:accent_rgba];
    });
}

void metal_canvas_set_active(void *view, bool active) {
    if (!view) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    metalOnMain(^{
        [v setCanvasActive:(active ? YES : NO)];
    });
}

void metal_canvas_invalidate_key(void *view, const char *snapshot_key_utf8) {
    if (!view) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    NSString *key = snapshot_key_utf8 ? @(snapshot_key_utf8) : @"";
    metalOnMain(^{
        [v invalidateSnapshotKey:key];
    });
}

void metal_canvas_get_perf_stats(void *view, MetalPerfStats *out_stats) {
    if (!out_stats) return;
    if (!view) {
        memset(out_stats, 0, sizeof(*out_stats));
        return;
    }
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    [v fillPerfStats:out_stats];
}

void metal_canvas_destroy(void *view) {
    if (!view) return;
    // Transfer ownership of the +1 retain from metal_canvas_create
    MetalCanvasView *v = (__bridge_transfer MetalCanvasView *)view;
    if (NSThread.isMainThread) {
        [v teardown];
    } else {
        dispatch_async(dispatch_get_main_queue(), ^{
            [v teardown];
        });
    }
}

static MetalCanvasView *activeMetalCanvasViewStrong(void) {
    os_unfair_lock_lock(&gActiveMetalViewLock);
    MetalCanvasView *v = gActiveMetalCanvasView;
    if ((!v || ![v isLiveActive]) && gLiveMetalViews) {
        v = nil;
        for (MetalCanvasView *cand in gLiveMetalViews) {
            if (cand && [cand isLiveActive]) {
                v = cand;
                gActiveMetalCanvasView = cand;
                break;
            }
        }
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);
    return v;
}

void *metal_canvas_active_view(void) {
    // Only safe on main thread (where teardown runs); off-main callers must use metal_canvas_has_active_view().
    return (__bridge void *)activeMetalCanvasViewStrong();
}

bool metal_canvas_has_active_view(void) {
    return activeMetalCanvasViewStrong() != nil;
}

void metal_canvas_invalidate_active_key(const char *snapshot_key_utf8) {
    NSArray<MetalCanvasView *> *views = nil;
    os_unfair_lock_lock(&gActiveMetalViewLock);
    if (gLiveMetalViews) {
        views = gLiveMetalViews.allObjects;
    } else if (gActiveMetalCanvasView) {
        views = @[gActiveMetalCanvasView];
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);
    if (!views.count) return;
    NSString *key = snapshot_key_utf8 ? @(snapshot_key_utf8) : @"";
    metalOnMain(^{
        for (MetalCanvasView *v in views) {
            [v invalidateSnapshotKey:key];
        }
    });
}

void metal_canvas_notify_active_key(const char *snapshot_key_utf8) {
    NSArray<MetalCanvasView *> *views = nil;
    os_unfair_lock_lock(&gActiveMetalViewLock);
    if (gLiveMetalViews) {
        views = gLiveMetalViews.allObjects;
    } else if (gActiveMetalCanvasView) {
        views = @[gActiveMetalCanvasView];
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);
    if (!views.count) return;
    NSString *key = snapshot_key_utf8 ? @(snapshot_key_utf8) : @"";
    metalOnMain(^{
        for (MetalCanvasView *v in views) {
            [v notifySnapshotAvailable:key];
        }
    });
}

void metal_canvas_set_active_marquee(bool active, double x, double y, double w, double h) {
    if (!active) {
        NSArray<MetalCanvasView *> *views = nil;
        os_unfair_lock_lock(&gActiveMetalViewLock);
        if (gLiveMetalViews) {
            views = gLiveMetalViews.allObjects;
        } else if (gActiveMetalCanvasView) {
            views = @[gActiveMetalCanvasView];
        }
        os_unfair_lock_unlock(&gActiveMetalViewLock);
        if (!views.count) return;
        metalOnMain(^{
            for (MetalCanvasView *v in views) {
                [v setMarqueeActive:NO x:0.0 y:0.0 w:0.0 h:0.0];
            }
        });
        return;
    }
    metalOnMain(^{
        MetalCanvasView *v = activeMetalCanvasViewStrong();
        if (v) {
            [v setMarqueeActive:YES x:x y:y w:w h:h];
        }
    });
}

void metal_canvas_reset_perf_window(void *view) {
    if (!view) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    [v resetPerfWindow];
}

void metal_canvas_set_presents_with_transaction(void *view, bool enabled) {
    if (!view) return;
    MetalCanvasView *v = (__bridge MetalCanvasView *)view;
    metalOnMain(^{
        [v setPresentsWithTransactionEnabled:(enabled ? YES : NO)];
    });
}
