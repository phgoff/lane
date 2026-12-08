#import "canvas_metal.h"
#import "dl_native_common.h"
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreVideo/CoreVideo.h>
#import <ImageIO/ImageIO.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <math.h>
#import <os/lock.h>
#import <stdatomic.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>

// Single-CAMetalLayer GPU Tiled Pyramid Compositor (`DLMetalCanvasView`) for Lane:
// - Strictly <= 256 MiB VRAM across two fixed MTLTextureType2DArray LRU pools:
//     Pool 0 (`overviewPool`): 128x128 BGRA8Unorm_sRGB mipmapped x 1024 slices (~85.33 MiB)
//     Pool 1 (`detailPool`):   512x512 BGRA8Unorm_sRGB mipmapped x 120 slices  (~160.00 MiB)
//     Total texture VRAM = ~245.33 MiB (hard ceiling < 256 MiB, zero pan/zoom allocations).
// - Pass 1 (1 instanced draw): Rounded-rect artboard chrome with analytical SDF soft drop shadow,
//   crisp 1-device-pixel hairline border, and hover/selection/working accent rings.
// - Pass 2 (<= 2 instanced draws): Mipmapped overview + 2x Retina 510px(+1px apron) sub-tile pyramid
//   clipped analytically to each frame's rounded-rect SDF.
// - Demand-driven 120Hz CAMetalDisplayLink (macOS 14+) / CVDisplayLink fallback that auto-pauses
//   after 3 clean frames -> 0% idle CPU/GPU.

enum {
    DL_OVERVIEW_TEX_SIZE    = 128,
    DL_OVERVIEW_CAPACITY    = 1024,
    DL_DETAIL_TEX_SIZE      = 512,
    DL_DETAIL_CONTENT       = 510, // 1px apron on each side for zero-seam filtering
    DL_DETAIL_INITIAL_CAP   = 48,
    DL_DETAIL_GROW_STEP     = 24,
    DL_DETAIL_CAPACITY      = 120,
    DL_DEFAULT_TILE_H       = 720,
    DL_PERF_RING_CAP        = 512,
    DL_MAX_DECODE_INFLIGHT  = 8,
    DL_MAX_SUBTILES_PER_JOB = 8,
    DL_SPATIAL_GRID_CELL    = 1024,
};

static inline NSString *dlStripTierTag(int32_t tier) {
    switch (tier) {
        case 0: return @"sf1";
        case 1: return @"sf2";
        case 2: return @"sf4";
        default: return @"st";
    }
}

static inline uint32_t dlStripTierMaxPx(int32_t tier) {
    switch (tier) {
        case 0: return DL_DETAIL_TEX_SIZE - 1; // 511px (1:1 slot fit without 512->511 double-resample!)
        case 1: return DL_DETAIL_CONTENT * 2;  // 1020px (2x1 slices for 2:1 strips)
        case 2: return DL_DETAIL_CONTENT * 4;  // 2040px (4x2 slices for 2:1 strips)
        default: return 0;                     // native full resolution
    }
}

typedef struct {
    NSUInteger fStart, fCount;
    NSUInteger ovStart, ovCount;
    NSUInteger dtStart, dtCount;
} DLDrawBatch;

typedef struct {
    float x0, y0, x1, y1;
} DLScreenBox;

static inline BOOL dlEnsureArrayCapacity(void **buf, NSUInteger *cap, NSUInteger needed, size_t elemSize) {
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

static inline uint64_t dlGridCellKey(int32_t gx, int32_t gy) {
    return (((uint64_t)(uint32_t)gx) << 32) | (uint64_t)(uint32_t)gy;
}

static inline uint64_t dlFnv1a64(const char *str) {
    uint64_t h = 14695981039346656037ULL;
    if (!str) return h;
    for (const unsigned char *p = (const unsigned char *)str; *p; ++p) {
        h ^= (uint64_t)(*p);
        h *= 1099511628211ULL;
    }
    return h;
}

static inline float dlSrgbToLinear(float c) {
    c = fminf(fmaxf(c, 0.0f), 1.0f);
    return (c <= 0.04045f) ? (c / 12.92f) : powf((c + 0.055f) / 1.055f, 2.4f);
}

static inline void dlUnpackRgbaLinear(uint32_t rgba, float *r, float *g, float *b, float *a) {
    *r = dlSrgbToLinear((float)((rgba >> 24) & 0xFFu) / 255.0f);
    *g = dlSrgbToLinear((float)((rgba >> 16) & 0xFFu) / 255.0f);
    *b = dlSrgbToLinear((float)((rgba >> 8)  & 0xFFu) / 255.0f);
    *a = (float)(rgba & 0xFFu) / 255.0f;
}

static inline uint32_t dlParseColorValue(id val, uint32_t fallback) {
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

static int dlDoubleCompare(const void *a, const void *b) {
    double da = *(const double *)a;
    double db = *(const double *)b;
    return (da < db) ? -1 : ((da > db) ? 1 : 0);
}

static void dlComputePercentiles(const double *samples, uint32_t count, double *outP50, double *outP95, double *outMax) {
    if (!samples || count == 0) {
        if (outP50) *outP50 = 0.0;
        if (outP95) *outP95 = 0.0;
        if (outMax) *outMax = 0.0;
        return;
    }
    double buf[DL_PERF_RING_CAP];
    uint32_t n = count < DL_PERF_RING_CAP ? count : DL_PERF_RING_CAP;
    memcpy(buf, samples, sizeof(double) * n);
    qsort(buf, n, sizeof(double), dlDoubleCompare);
    if (outP50) *outP50 = buf[n / 2];
    if (outP95) *outP95 = buf[(uint32_t)((double)(n - 1) * 0.95)];
    if (outMax) *outMax = buf[n - 1];
}

// ============================================================================
// Fast Lock-Protected Quartz Viewport Rect Table (Zero-DFS dl_cursor_in_view)
// ============================================================================

typedef struct {
    char testId[96];
    double qx, qy, w, h;
    double updatedSec;
    bool visible;
    bool occupied;
} DLViewportRectEntry;

static os_unfair_lock gViewportRectLock = OS_UNFAIR_LOCK_INIT;
static DLViewportRectEntry gViewportRects[16];

void dl_metal_canvas_register_viewport_rect(
    const char *test_id_utf8,
    double quartz_x,
    double quartz_y,
    double width,
    double height,
    bool visible
) {
    if (!test_id_utf8 || !test_id_utf8[0]) return;
    double now = dlNowSec();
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
    DLViewportRectEntry *e = &gViewportRects[slot];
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

int dl_metal_canvas_lookup_cursor_in_viewport(
    const char *test_id_utf8,
    double *out_x,
    double *out_y,
    double max_age_sec
) {
    if (!test_id_utf8 || !test_id_utf8[0] || !out_x || !out_y) return -1;
    DLViewportRectEntry snap = {0};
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
    if (max_age_sec > 0.0 && (dlNowSec() - snap.updatedSec) > max_age_sec) return -1;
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

static void dlRegisterViewQuartzRect(NSView *view, NSString *testId) {
    if (!view || !testId.length) return;
    NSWindow *win = view.window;
    BOOL visible = (win != nil && win.isVisible && !view.isHiddenOrHasHiddenAncestor && view.alphaValue > 0.01);
    if (!visible || view.bounds.size.width <= 0.0 || view.bounds.size.height <= 0.0) {
        dl_metal_canvas_register_viewport_rect(testId.UTF8String, 0.0, 0.0, 0.0, 0.0, false);
        return;
    }
    NSRect rectInWin = [view convertRect:view.bounds toView:nil];
    NSRect contentRect = win.contentView ? win.contentView.bounds : NSZeroRect;
    if (!NSIntersectsRect(rectInWin, contentRect)) {
        dl_metal_canvas_register_viewport_rect(testId.UTF8String, 0.0, 0.0, 0.0, 0.0, false);
        return;
    }
    NSRect screenRect = [win convertRectToScreen:rectInWin];
    NSScreen *primary = NSScreen.screens.firstObject;
    CGFloat primaryH = primary ? primary.frame.size.height : 0.0;
    double qx = (double)screenRect.origin.x;
    double qy = (double)(primaryH - NSMaxY(screenRect));
    dl_metal_canvas_register_viewport_rect(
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
    float _pad0;
    float _pad1;
} DLGpuUniforms;

typedef struct {
    float x, y, w, h;
    float bgR, bgG, bgB, bgA;
    float bdR, bdG, bdB, bdA;
    float radius;
    uint32_t flags;
    float shadowPad;
    float _pad;
} DLGpuFrameInstance;

typedef struct {
    float qx, qy, qw, qh;
    float ux, uy, uw, uh;
    float cx, cy, cw, ch;
    float clipRadius;
    uint32_t sliceIndex;
    float opacity;
    float _pad;
} DLGpuTileInstance;

static NSString *const kDLMetalShaderSource = @""
"#include <metal_stdlib>\n"
"using namespace metal;\n"
"\n"
"constant uint FLAG_SELECTED = 1u << 0;\n"
"constant uint FLAG_HOVERED  = 1u << 1;\n"
"constant uint FLAG_WORKING  = 1u << 2;\n"
"\n"
"struct Uniforms {\n"
"    float2 viewportSize;\n"
"    float backingScale;\n"
"    float zoom;\n"
"    float4 accentLinear;\n"
"    float timeSec;\n"
"    uint darkMode;\n"
"    float2 _pad;\n"
"};\n"
"\n"
"struct FrameInstance {\n"
"    float4 rect;\n"
"    float4 bgLinear;\n"
"    float4 borderLinear;\n"
"    float radius;\n"
"    uint flags;\n"
"    float shadowPad;\n"
"    float _pad;\n"
"};\n"
"\n"
"struct TileInstance {\n"
"    float4 quadRect;\n"
"    float4 uvRect;\n"
"    float4 clipRect;\n"
"    float clipRadius;\n"
"    uint sliceIndex;\n"
"    float opacity;\n"
"    float _pad;\n"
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
"    // Selection / Hover / Working outer accent ring\n"
"    if ((in.flags & (FLAG_SELECTED | FLAG_HOVERED | FLAG_WORKING)) != 0u) {\n"
"        float ringW = (in.flags & FLAG_SELECTED) ? max(1.5, 2.0 * px) : max(1.0, 1.5 * px);\n"
"        float ringD = abs(d - 0.5 * ringW) - 0.5 * ringW;\n"
"        float ringCov = clamp(0.5 - ringD * scale, 0.0, 1.0);\n"
"        if (ringCov > 0.001) {\n"
"            float ringAlpha = u.accentLinear.a;\n"
"            if ((in.flags & FLAG_SELECTED) == 0u) {\n"
"                if ((in.flags & FLAG_WORKING) != 0u) {\n"
"                    ringAlpha *= (0.45 + 0.35 * sin(u.timeSec * 3.5));\n"
"                } else {\n"
"                    ringAlpha *= 0.65;\n"
"                }\n"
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
"    return out;\n"
"}\n"
"\n"
"fragment float4 fs_tile_quad(\n"
"    TileVSOut in [[stage_in]],\n"
"    constant Uniforms &u [[buffer(0)]],\n"
"    texture2d_array<float> texArray [[texture(0)]],\n"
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
"    float4 sampleCol = texArray.sample(tileSampler, in.uv, in.sliceIndex, bias(-0.5));\n"
"    float factor = clipA * in.opacity;\n"
"    float4 outCol = sampleCol * factor;\n"
"    if (outCol.a <= 0.001) discard_fragment();\n"
"    return outCol;\n"
"}\n";

// ============================================================================
// Scene Data Model & Texture Pool Structures
// ============================================================================

@interface DLSceneFrameItem : NSObject {
@public
    NSString *frameId;
    uint64_t frameHash;
    NSString *snapshotKey;
    NSString *overviewPath;
    NSArray<NSString *> *tilePaths;
    double x, y, w, h;
    double radius;
    int32_t tileHeight;
    int32_t tileCount;
    uint32_t zOrder;
    uint32_t seqOrder;
    uint32_t bgRgba;
    uint32_t borderRgba;
    uint32_t flags;
    uint64_t lastVisitedSeq;
    BOOL useWorldCoords;
    BOOL hasCustomBg;
    BOOL hasCustomBorder;
}
@end
@implementation DLSceneFrameItem
@end

@interface DLSceneLabelItem : NSObject {
@public
    NSString *labelId;
    NSString *text;
    NSString *badgeText;
    NSString *secondaryText;
    NSAttributedString *attributed;
    NSString *contentKey;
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
    BOOL primaryBold;
    BOOL secondarySmall;
    BOOL forceOpaque;
}
@end
@implementation DLSceneLabelItem
@end

@interface DLTextLabelLayer : CATextLayer {
@public
    uint32_t lastRgba;
    uint32_t lastDotRgba;
    NSString *lastContentKey;
    CALayer *dotLayer;
}
@end
@implementation DLTextLabelLayer
@end

static NSDictionary<NSString *, id<CAAction>> *dlLabelNoAnimActions(void) {
    static NSDictionary<NSString *, id<CAAction>> *actions = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        id<CAAction> nullAct = (id<CAAction>)[NSNull null];
        actions = @{
            @"position": nullAct,
            @"bounds": nullAct,
            @"frame": nullAct,
            @"opacity": nullAct,
            @"hidden": nullAct,
            @"backgroundColor": nullAct,
            @"foregroundColor": nullAct,
            @"contents": nullAct,
            @"contentsScale": nullAct,
            @"string": nullAct,
            @"sublayers": nullAct,
        };
    });
    return actions;
}

static NSFont *dlFrameLabelFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightRegular];
    });
    return font;
}

static NSFont *dlFrameLabelMediumFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightMedium];
    });
    return font;
}

static NSFont *dlFrameLabelSmallFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont systemFontOfSize:11.5 weight:NSFontWeightRegular];
    });
    return font;
}

static NSFont *dlFrameLabelSmallMediumFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont systemFontOfSize:11.5 weight:NSFontWeightMedium];
    });
    return font;
}

static NSColor *dlSrgbNSColor(uint32_t rgba) {
    CGFloat r = (CGFloat)((rgba >> 24) & 0xFFu) / 255.0;
    CGFloat g = (CGFloat)((rgba >> 16) & 0xFFu) / 255.0;
    CGFloat b = (CGFloat)((rgba >> 8) & 0xFFu) / 255.0;
    CGFloat a = (CGFloat)(rgba & 0xFFu) / 255.0;
    return [NSColor colorWithSRGBRed:r green:g blue:b alpha:a];
}

static NSParagraphStyle *dlTruncatingParagraphStyle(void) {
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

static NSAttributedString *dlBuildRichLabelAttributed(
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
    NSParagraphStyle *ps = dlTruncatingParagraphStyle();
    NSDictionary *pAttrs = @{
        NSFontAttributeName: primaryBold ? dlFrameLabelMediumFont() : dlFrameLabelFont(),
        NSForegroundColorAttributeName: dlSrgbNSColor(primaryRgba),
        NSParagraphStyleAttributeName: ps,
    };
    [attr appendAttributedString:[[NSAttributedString alloc] initWithString:primary attributes:pAttrs]];
    if (badge.length > 0) {
        NSDictionary *bAttrs = @{
            NSFontAttributeName: dlFrameLabelSmallMediumFont(),
            NSForegroundColorAttributeName: dlSrgbNSColor(badgeRgba),
            NSParagraphStyleAttributeName: ps,
        };
        [attr appendAttributedString:[[NSAttributedString alloc] initWithString:[NSString stringWithFormat:@"  %@", badge] attributes:bAttrs]];
    }
    if (secondary.length > 0) {
        NSDictionary *sAttrs = @{
            NSFontAttributeName: secondarySmall ? dlFrameLabelSmallFont() : dlFrameLabelFont(),
            NSForegroundColorAttributeName: dlSrgbNSColor(secondaryRgba),
            NSParagraphStyleAttributeName: ps,
        };
        [attr appendAttributedString:[[NSAttributedString alloc] initWithString:[NSString stringWithFormat:@"  %@", secondary] attributes:sAttrs]];
    }
    return [attr copy];
}

static CGFloat dlMeasureLabelWidth(NSString *text) {
    if (!text.length) return 0.0;
    static NSMutableDictionary<NSString *, NSNumber *> *cache = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ cache = [NSMutableDictionary dictionaryWithCapacity:128]; });
    NSNumber *hit = cache[text];
    if (hit) return (CGFloat)hit.doubleValue;
    CGSize sz = [text sizeWithAttributes:@{NSFontAttributeName: dlFrameLabelFont()}];
    CGFloat w = ceil(sz.width);
    if (cache.count > 1024) [cache removeAllObjects];
    cache[text] = @(w);
    return w;
}

static CGColorRef dlCreateSrgbCGColor(uint32_t rgba) {
    CGFloat r = (CGFloat)((rgba >> 24) & 0xFFu) / 255.0;
    CGFloat g = (CGFloat)((rgba >> 16) & 0xFFu) / 255.0;
    CGFloat b = (CGFloat)((rgba >> 8) & 0xFFu) / 255.0;
    CGFloat a = (CGFloat)(rgba & 0xFFu) / 255.0;
    return CGColorRetain([NSColor colorWithSRGBRed:r green:g blue:b alpha:a].CGColor);
}

@interface DLStripMeta : NSObject {
@public
    int32_t pixelW;
    int32_t pixelH;
    int32_t cols;
    int32_t rows;
    BOOL valid;
    BOOL fallbackToOverview;
}
@end
@implementation DLStripMeta
@end

@interface DLDecodedTileUpload : NSObject {
@public
    int32_t poolId;
    NSString *cacheKey;
    NSArray<NSData *> *mipLevels;
    float uvX, uvY, uvW, uvH;
    int32_t srcPixelW, srcPixelH;
}
@end
@implementation DLDecodedTileUpload
@end

static NSArray<NSData *> *dlBuildMipChainBGRA8sRGB(NSData *level0, uint32_t baseSize) {
    if (!level0 || baseSize == 0 || level0.length < (NSUInteger)(baseSize * baseSize * 4)) return nil;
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

    NSMutableArray<NSData *> *levels = [NSMutableArray arrayWithCapacity:10];
    [levels addObject:level0];
    NSData *prev = level0;
    uint32_t prevDim = baseSize;
    while (prevDim > 1) {
        uint32_t nextDim = prevDim >> 1;
        NSMutableData *next = [NSMutableData dataWithLength:(NSUInteger)(nextDim * nextDim * 4)];
        const uint8_t *src = (const uint8_t *)prev.bytes;
        uint8_t *dst = (uint8_t *)next.mutableBytes;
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
                float lb = 0.25f * (sSrgbToLin[p00[0]] + sSrgbToLin[p10[0]] + sSrgbToLin[p01[0]] + sSrgbToLin[p11[0]]);
                float lg = 0.25f * (sSrgbToLin[p00[1]] + sSrgbToLin[p10[1]] + sSrgbToLin[p01[1]] + sSrgbToLin[p11[1]]);
                float lr = 0.25f * (sSrgbToLin[p00[2]] + sSrgbToLin[p10[2]] + sSrgbToLin[p01[2]] + sSrgbToLin[p11[2]]);
                uint32_t a = ((uint32_t)p00[3] + (uint32_t)p10[3] + (uint32_t)p01[3] + (uint32_t)p11[3] + 2u) >> 2;
                uint8_t *o = outRow + (NSUInteger)x * 4;
                o[0] = sLinToSrgb[(int)lroundf(fminf(1.0f, fmaxf(0.0f, lb)) * 4095.0f)];
                o[1] = sLinToSrgb[(int)lroundf(fminf(1.0f, fmaxf(0.0f, lg)) * 4095.0f)];
                o[2] = sLinToSrgb[(int)lroundf(fminf(1.0f, fmaxf(0.0f, lr)) * 4095.0f)];
                o[3] = (uint8_t)a;
            }
        }
        [levels addObject:next];
        prev = next;
        prevDim = nextDim;
    }
    return levels;
}

typedef struct {
    bool occupied;
    uint64_t lastUsedFrameSeq;
    float uvX, uvY, uvW, uvH;
    int32_t srcPixelW, srcPixelH;
} DLMetalPoolSlot;

@interface DLMetalTexturePool : NSObject
@property (nonatomic, readonly) id<MTLTexture> texture;
@property (nonatomic, readonly) uint32_t texSize;
@property (nonatomic, readonly) uint32_t capacity;
@property (nonatomic, readonly) uint64_t vramBytes;
- (instancetype)initWithDevice:(id<MTLDevice>)device texSize:(uint32_t)texSize capacity:(uint32_t)capacity;
- (int32_t)lookupKey:(NSString *)key frameSeq:(uint64_t)frameSeq outSlot:(DLMetalPoolSlot *)outSlot;
- (BOOL)hasReusableSlotForCompletedFrameSeq:(uint64_t)completedFrameSeq currentFrameSeq:(uint64_t)currentFrameSeq;
- (BOOL)allSlotsPinnedOnFrameSeq:(uint64_t)frameSeq;
- (BOOL)growToCapacity:(uint32_t)newCapacity device:(id<MTLDevice>)device;
- (int32_t)allocateSlotForKey:(NSString *)key
                     frameSeq:(uint64_t)frameSeq
            completedFrameSeq:(uint64_t)completedFrameSeq
                          uvX:(float)uvX uvY:(float)uvY uvW:(float)uvW uvH:(float)uvH
                    srcPixelW:(int32_t)srcPixelW srcPixelH:(int32_t)srcPixelH;
- (void)evictMatchingSubstring:(NSString *)needle;
- (void)clearAll;
@end

@implementation DLMetalTexturePool {
    DLMetalPoolSlot *_slots;
    NSMutableArray<NSString *> *_slotKeys;
    NSMutableDictionary<NSString *, NSNumber *> *_keyToSlot;
    uint32_t _nextFreeScan;
}

- (instancetype)initWithDevice:(id<MTLDevice>)device texSize:(uint32_t)texSize capacity:(uint32_t)capacity {
    if ((self = [super init])) {
        _texSize = texSize;
        _capacity = capacity;
        _slots = (DLMetalPoolSlot *)calloc(capacity, sizeof(DLMetalPoolSlot));
        _slotKeys = [NSMutableArray arrayWithCapacity:capacity];
        for (uint32_t i = 0; i < capacity; ++i) {
            [_slotKeys addObject:@""];
        }
        _keyToSlot = [NSMutableDictionary dictionaryWithCapacity:capacity];

        MTLTextureDescriptor *desc = [[MTLTextureDescriptor alloc] init];
        desc.textureType = MTLTextureType2DArray;
        desc.pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
        desc.width = texSize;
        desc.height = texSize;
        desc.arrayLength = capacity;
        NSUInteger mipCount = 1;
        uint32_t dim = texSize;
        while (dim > 1) { dim >>= 1; mipCount++; }
        desc.mipmapLevelCount = mipCount;
        desc.usage = MTLTextureUsageShaderRead;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        desc.storageMode = device.hasUnifiedMemory ? MTLStorageModeShared : MTLStorageModeManaged;
#pragma clang diagnostic pop
        _texture = [device newTextureWithDescriptor:desc];
        // Exact mipmap chain byte estimate: W * H * 4 * (4/3) * slices
        _vramBytes = (uint64_t)capacity * (uint64_t)texSize * (uint64_t)texSize * 4ULL * 4ULL / 3ULL;
    }
    return self;
}

- (void)dealloc {
    if (_slots) {
        free(_slots);
        _slots = NULL;
    }
}

- (int32_t)lookupKey:(NSString *)key frameSeq:(uint64_t)frameSeq outSlot:(DLMetalPoolSlot *)outSlot {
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

- (BOOL)growToCapacity:(uint32_t)newCapacity device:(id<MTLDevice>)device {
    if (!device || !_texture || !_slots || newCapacity <= _capacity) return NO;
    MTLTextureDescriptor *desc = [[MTLTextureDescriptor alloc] init];
    desc.textureType = MTLTextureType2DArray;
    desc.pixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
    desc.width = _texSize;
    desc.height = _texSize;
    desc.arrayLength = newCapacity;
    desc.mipmapLevelCount = _texture.mipmapLevelCount;
    desc.usage = MTLTextureUsageShaderRead;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    desc.storageMode = device.hasUnifiedMemory ? MTLStorageModeShared : MTLStorageModeManaged;
#pragma clang diagnostic pop
    id<MTLTexture> nextTex = [device newTextureWithDescriptor:desc];
    if (!nextTex) return NO;

    DLMetalPoolSlot *nextSlots = (DLMetalPoolSlot *)calloc(newCapacity, sizeof(DLMetalPoolSlot));
    if (!nextSlots) return NO;

    size_t maxBufBytes = (size_t)_texSize * (size_t)_texSize * 4;
    void *copyBuf = malloc(maxBufBytes);
    if (!copyBuf) {
        free(nextSlots);
        return NO;
    }

    // Preserve all occupied mipmap chains via CPU unified-memory copy (avoids +128 MiB Metal blit heap).
    uint32_t oldCap = _capacity;
    NSUInteger mipCount = _texture.mipmapLevelCount;
    for (uint32_t i = 0; i < oldCap; ++i) {
        nextSlots[i] = _slots[i];
        if (!_slots[i].occupied) continue;
        uint32_t dim = _texSize;
        for (NSUInteger lvl = 0; lvl < mipCount && dim > 0; ++lvl) {
            NSUInteger bpr = (NSUInteger)dim * 4;
            NSUInteger bpi = bpr * (NSUInteger)dim;
            MTLRegion reg = MTLRegionMake2D(0, 0, dim, dim);
            [_texture getBytes:copyBuf bytesPerRow:bpr bytesPerImage:bpi fromRegion:reg mipmapLevel:lvl slice:i];
            [nextTex replaceRegion:reg mipmapLevel:lvl slice:i withBytes:copyBuf bytesPerRow:bpr bytesPerImage:bpi];
            dim >>= 1;
        }
    }
    free(copyBuf);

    for (uint32_t i = oldCap; i < newCapacity; ++i) {
        [_slotKeys addObject:@""];
    }
    free(_slots);
    _slots = nextSlots;
    _texture = nextTex; // ARC keeps old texture alive until any in-flight command buffer finishes.
    _capacity = newCapacity;
    _nextFreeScan = oldCap;
    _vramBytes = (uint64_t)newCapacity * (uint64_t)_texSize * (uint64_t)_texSize * 4ULL * 4ULL / 3ULL;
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
        // First scan for an unoccupied slot whose last GPU read has already completed.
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
        // LRU eviction: strictly never overwrite an in-flight slice OR a slice drawn on the current frame (prevents thrash flashing).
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

    // If re-homing an in-flight key into a fresh slot, retire the old mapping without zeroing its GPU read seq.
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
    DLMetalPoolSlot *s = &_slots[chosen];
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

- (void)evictMatchingSubstring:(NSString *)needle {
    if (!needle.length || !_slots) return;
    for (uint32_t i = 0; i < _capacity; ++i) {
        if (!_slots[i].occupied) continue;
        NSString *k = _slotKeys[i];
        if ([k containsString:needle]) {
            [_keyToSlot removeObjectForKey:k];
            _slotKeys[i] = @"";
            _slots[i].occupied = false;
            // Preserve lastUsedFrameSeq so in-flight GPU samples cannot be overwritten before completion!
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

static NSString *dlResolveDiskFile(NSString *cacheRoot, NSString *slug, NSString *key, BOOL preferPng) {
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

static NSString *dlResolveOverviewDiskFile(NSString *cacheRoot, NSString *slug, NSString *key, int32_t poolId) {
    if (!cacheRoot.length || !slug.length || !key.length) return nil;
    // Prefer pre-filtered linear-sRGB disk mipmaps that are >= the target pool resolution
    // so we never upscale -m8 (49x106) into 128px overview or -m2 (196x426) into 512px hi: slots.
    if (poolId == 0) {
        NSString *m4 = dlResolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m4"], NO);
        if (m4) return m4;
        NSString *m2 = dlResolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m2"], NO);
        if (m2) return m2;
        NSString *m1 = dlResolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m1"], NO);
        if (m1) return m1;
        NSString *base = dlResolveDiskFile(cacheRoot, slug, key, NO);
        if (base) return base;
        return dlResolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m8"], NO);
    } else {
        NSString *m1 = dlResolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m1"], NO);
        if (m1) return m1;
        NSString *base = dlResolveDiskFile(cacheRoot, slug, key, NO);
        if (base) return base;
        return dlResolveDiskFile(cacheRoot, slug, [key stringByAppendingString:@"-m2"], NO);
    }
}

static NSString *dlNormalizeLocalPath(NSString *raw) {
    if (!raw.length) return nil;
    if ([raw hasPrefix:@"file://"]) {
        NSURL *u = [NSURL URLWithString:raw];
        return u.isFileURL ? u.path : nil;
    }
    if ([raw hasPrefix:@"/"]) return raw;
    return nil;
}

static CGColorSpaceRef dlSharedSrgbColorSpace(void) {
    static CGColorSpaceRef cs = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    });
    return cs;
}

static NSData *dlRasterizeCGImageIntoSquareSlot(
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
        dlSharedSrgbColorSpace(),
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

static NSData *dlRasterizeSubTileWithApron(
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
    int32_t contentX = col * (int32_t)DL_DETAIL_CONTENT;
    int32_t contentY = row * (int32_t)DL_DETAIL_CONTENT;
    if (contentX >= imgW || contentY >= imgH) return nil;
    int32_t cw = MIN((int32_t)DL_DETAIL_CONTENT, imgW - contentX);
    int32_t ch = MIN((int32_t)DL_DETAIL_CONTENT, imgH - contentY);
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

    const uint32_t T = DL_DETAIL_TEX_SIZE;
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
        dlSharedSrgbColorSpace(),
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

static CGImageRef dlCreateThumbnailFromPath(NSString *path, uint32_t maxPixelSize) {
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

static CGImageRef dlCreateFullImageFromPath(NSString *path) {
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
// DLMetalCanvasView
// ============================================================================

#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
@interface DLMetalCanvasView : NSView <CAMetalDisplayLinkDelegate>
#else
@interface DLMetalCanvasView : NSView
#endif
- (void)setCamera:(DLMetalCamera)camera;
- (void)setSceneJson:(NSString *)json cacheRoot:(NSString *)cacheRoot slug:(NSString *)slug;
- (void)setDarkMode:(BOOL)dark canvasBg:(uint32_t)canvasBg cardBg:(uint32_t)cardBg border:(uint32_t)border accent:(uint32_t)accent;
- (void)setCanvasActive:(BOOL)active;
- (BOOL)isLiveActive;
- (void)invalidateSnapshotKey:(NSString *)snapshotKey;
- (void)notifySnapshotAvailable:(NSString *)snapshotKey;
- (void)setPresentsWithTransactionEnabled:(BOOL)enabled;
- (void)displayMetalLayer:(CALayer *)layer;
- (void)resetPerfWindow;
- (void)fillPerfStats:(DLMetalPerfStats *)outStats;
- (void)teardown;
@end

static os_unfair_lock gActiveMetalViewLock = OS_UNFAIR_LOCK_INIT;
static __weak DLMetalCanvasView *gActiveMetalCanvasView = nil;
static NSHashTable<DLMetalCanvasView *> *gLiveMetalViews = nil;

@interface DLMetalLayerDelegateProxy : NSObject <CALayerDelegate>
@property (nonatomic, weak) DLMetalCanvasView *target;
@end
@implementation DLMetalLayerDelegateProxy
- (void)displayLayer:(CALayer *)layer {
    [self.target displayMetalLayer:layer];
}
- (id<CAAction>)actionForLayer:(__unused CALayer *)layer forKey:(__unused NSString *)event {
    return (id<CAAction>)[NSNull null];
}
@end

#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
// Weak-proxy delegate avoids a retain cycle between CAMetalDisplayLink and DLMetalCanvasView.
@interface DLMetalDisplayLinkProxy : NSObject <CAMetalDisplayLinkDelegate>
@property (nonatomic, weak) DLMetalCanvasView *target;
@end
@implementation DLMetalDisplayLinkProxy
- (void)metalDisplayLink:(CAMetalDisplayLink *)link needsUpdate:(CAMetalDisplayLinkUpdate *)update API_AVAILABLE(macos(14.0)) {
    [self.target metalDisplayLink:link needsUpdate:update];
}
@end
#endif

static CVReturn dlCvDisplayLinkCallback(
    CVDisplayLinkRef displayLink,
    const CVTimeStamp *inNow,
    const CVTimeStamp *inOutputTime,
    CVOptionFlags flagsIn,
    CVOptionFlags *flagsOut,
    void *displayLinkContext
);

@implementation DLMetalCanvasView {
    id<MTLDevice> _device;
    id<MTLCommandQueue> _commandQueue;
    id<MTLRenderPipelineState> _framePipeline;
    id<MTLRenderPipelineState> _tilePipeline;
    id<MTLSamplerState> _overviewSampler;
    id<MTLSamplerState> _detailSampler;

    DLMetalTexturePool *_overviewPool;
    DLMetalTexturePool *_detailPool;

    id<MTLBuffer> _frameBuffers[3];
    id<MTLBuffer> _tileBuffers[3];
    NSUInteger _frameBufCaps[3];
    NSUInteger _tileBufCaps[3];
    uint32_t _ringIdx;

    dispatch_queue_t _decodeQueue;
    NSMutableSet<NSString *> *_pendingDecodes;
    NSMutableDictionary<NSString *, NSNumber *> *_negativeRetryUntil;
    NSMutableDictionary<NSString *, DLStripMeta *> *_stripMetaCache;

    NSArray<DLSceneFrameItem *> *_sceneItems;
    NSArray<DLSceneLabelItem *> *_sceneLabels;
    CALayer *_labelHostLayer;
    NSMutableDictionary<NSString *, DLTextLabelLayer *> *_labelLayers;
    uint32_t _labelDefaultRgba;
    uint32_t _labelAccentRgba;
    NSMutableDictionary<NSNumber *, NSMutableArray<DLSceneFrameItem *> *> *_spatialGrid;
    NSMutableArray<DLSceneFrameItem *> *_visibleScratch;
    BOOL _sceneHasOverlaps;
    NSString *_cacheRoot;
    NSString *_slug;

    // Persistent CPU instance scratch buffers (reused across frames; zero per-frame malloc/free)
    DLGpuFrameInstance *_frameInstScratch;
    NSUInteger _frameInstCap;
    DLGpuTileInstance *_ovInstScratch;
    NSUInteger _ovInstCap;
    DLGpuTileInstance *_dtInstScratch;
    NSUInteger _dtInstCap;
    DLDrawBatch *_batchScratch;
    NSUInteger _batchCap;
    DLScreenBox *_batchBoxScratch;
    NSUInteger _batchBoxCap;

    DLMetalCamera _camera;
    BOOL _hasCamera;
    BOOL _darkMode;
    BOOL _active;
    BOOL _presentsWithTransaction;
    BOOL _tornDown;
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
    DLMetalLayerDelegateProxy *_layerDelegateProxy;
    CVDisplayLinkRef _cvDisplayLink;
@package
    atomic_bool _cvTickPending;
@private
    __weak NSWindow *_observedWindow;
    __weak NSView *_observedHost;
    NSString *_hostTestId;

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
    double _perfGpuRing[DL_PERF_RING_CAP];
    uint32_t _perfGpuCount;
    uint32_t _perfGpuHead;
    double _perfDtRing[DL_PERF_RING_CAP];
    uint32_t _perfDtCount;
    uint32_t _perfDtHead;
}

- (instancetype)initWithFrame:(NSRect)frameRect {
    if ((self = [super initWithFrame:frameRect])) {
        _perfLock = OS_UNFAIR_LOCK_INIT;
        _active = YES;
        _presentsWithTransaction = YES;
        _darkMode = NO;
        _canvasBgRgba = 0xF4F4F5FFu;
        _cardBgRgba = 0xFFFFFFFFu;
        _borderRgba = 0xD4D4D8FFu;
        _accentRgba = 0x2563EBFFu;
        _camera = (DLMetalCamera){0.0, 0.0, 1.0, 0.0, 0.0};
        _startTimeSec = dlNowSec();
        _sceneItems = @[];
        _sceneLabels = @[];
        _labelLayers = [NSMutableDictionary dictionaryWithCapacity:32];
        _labelDefaultRgba = 0x737378FFu;
        _labelAccentRgba = 0x2463EBFFu;
        _spatialGrid = [NSMutableDictionary dictionary];
        _visibleScratch = [NSMutableArray array];
        _pendingDecodes = [NSMutableSet set];
        _negativeRetryUntil = [NSMutableDictionary dictionary];
        _stripMetaCache = [NSMutableDictionary dictionary];
        atomic_init(&_completedFrameSeq, 0);
        atomic_init(&_deferredUploadRetry, false);

        dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(
            DISPATCH_QUEUE_CONCURRENT,
            QOS_CLASS_USER_INITIATED,
            0
        );
        _decodeQueue = dispatch_queue_create("dev.lane.metal.tile-decode", attr);

        _device = MTLCreateSystemDefaultDevice();
        _layerDelegateProxy = [DLMetalLayerDelegateProxy new];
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
    id<MTLLibrary> lib = [_device newLibraryWithSource:kDLMetalShaderSource options:nil error:&err];
    if (!lib) {
        NSLog(@"DLMetalCanvasView: MSL shader compilation failed: %@", err);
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
            NSLog(@"DLMetalCanvasView: frame pipeline failed: %@", err);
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
            NSLog(@"DLMetalCanvasView: tile pipeline failed: %@", err);
        }
    }

    // Samplers: trilinear + anisotropic filtering for crisp rendering from 5% to 6000%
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
    }

    // Texture pools are allocated lazily and tiered to actual scene size (<= 171 MiB max VRAM):
    // small projects (<= 16 frames) use 32 overview (2.7 MiB) + 32 detail (42.7 MiB) = 45.4 MiB;
    // 1,000-frame projects use 1024 overview (85.3 MiB) + 0 MiB detail in fit overview, up to 64 detail (85.3 MiB) zoomed in.
}

- (uint32_t)targetOverviewCapacity {
    NSUInteger n = _sceneItems.count;
    if (n <= 32) return 32;
    if (n <= 128) return 128;
    if (n <= 512) return 512;
    return DL_OVERVIEW_CAPACITY;
}

- (uint32_t)targetDetailCapacity {
    return DL_DETAIL_INITIAL_CAP;
}

- (DLMetalTexturePool *)ensureOverviewPool {
    if (!_device) return nil;
    uint32_t want = [self targetOverviewCapacity];
    if (!_overviewPool || _overviewPool.capacity < want) {
        _overviewPool = [[DLMetalTexturePool alloc] initWithDevice:_device texSize:DL_OVERVIEW_TEX_SIZE capacity:want];
    }
    return _overviewPool;
}

- (DLMetalTexturePool *)ensureDetailPool {
    if (!_device) return nil;
    uint32_t want = [self targetDetailCapacity];
    if (!_detailPool || _detailPool.capacity < want) {
        _detailPool = [[DLMetalTexturePool alloc] initWithDevice:_device texSize:DL_DETAIL_TEX_SIZE capacity:want];
    }
    return _detailPool;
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
                DLMetalDisplayLinkProxy *proxy = [DLMetalDisplayLinkProxy new];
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
            CVDisplayLinkSetOutputCallback(_cvDisplayLink, dlCvDisplayLinkCallback, (__bridge void *)self);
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
    __weak DLMetalCanvasView *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(32 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        DLMetalCanvasView *s = weakSelf;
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

- (void)markDirty {
    if (_tornDown || !_active) return;
    _dirty = YES;
    _idleFrames = 0;
    if (!self.window) {
        if (_hostTestId.length > 0 && !self.superview && !_reattachPending) {
            _reattachPending = YES;
            NSString *hostId = [_hostTestId copy];
            __weak DLMetalCanvasView *weakSelf = self;
            dispatch_async(dispatch_get_main_queue(), ^{
                DLMetalCanvasView *s = weakSelf;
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
        [self syncFrameLabelLayers];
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

// 120Hz native CoreText frame labels locked in the exact same CoreAnimation transaction as Metal.
// Truncates live on character boundaries (`kCATruncationEnd`) when frame screen width < natural width,
// synchronously rasterizes via `displayIfNeeded` before transaction commit (zero blink/stretch),
// and keeps constant layer bounds whenever the full title fits.
- (void)syncFrameLabelLayers {
    if (_tornDown || !self.layer) return;
    if (!_active || !_hasCamera || _sceneLabels.count == 0) {
        if (_labelHostLayer) {
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            _labelHostLayer.hidden = YES;
            [CATransaction commit];
        }
        return;
    }

    NSSize vpPt = self.bounds.size;
    if (vpPt.width < 1.0 || vpPt.height < 1.0) return;
    CAMetalLayer *metalLayer = [self metalLayer];
    CGFloat backingScale = fmax(1.0, metalLayer ? metalLayer.contentsScale : 2.0);
    double vpW = (double)vpPt.width;
    double vpH = (double)vpPt.height;
    double z = fmax(0.01, _camera.zoom);
    double panX = _camera.pan_x;
    double panY = _camera.pan_y;
    double originX = _camera.world_origin_x;
    double originY = _camera.world_origin_y;

    [CATransaction begin];
    [CATransaction setDisableActions:YES];

    if (!_labelHostLayer) {
        _labelHostLayer = [CALayer layer];
        _labelHostLayer.anchorPoint = CGPointZero;
        _labelHostLayer.masksToBounds = YES;
        _labelHostLayer.zPosition = 10.0;
        _labelHostLayer.actions = dlLabelNoAnimActions();
        [self.layer addSublayer:_labelHostLayer];
    }
    _labelHostLayer.hidden = NO;
    CGRect hostRect = CGRectMake(0.0, 0.0, vpPt.width, vpPt.height);
    if (!CGRectEqualToRect(_labelHostLayer.frame, hostRect)) {
        _labelHostLayer.frame = hostRect;
    }
    if (fabs(_labelHostLayer.contentsScale - backingScale) > 0.01) {
        _labelHostLayer.contentsScale = backingScale;
    }

    BOOL flipped = _labelHostLayer.contentsAreFlipped;
    NSFont *font = dlFrameLabelFont();
    static const CGFloat kLabelH = 17.0;
    static const CGFloat kDotSize = 6.0;
    static const NSUInteger kMaxVisibleLabels = 96;

    uint32_t defRgba = _labelDefaultRgba ? _labelDefaultRgba : (_darkMode ? 0x9A9AA0FFu : 0x737378FFu);
    uint32_t accRgba = _labelAccentRgba ? _labelAccentRgba : _accentRgba;
    CGColorRef defColor = dlCreateSrgbCGColor(defRgba);
    CGColorRef accColor = dlCreateSrgbCGColor(accRgba);

    NSMutableSet<NSString *> *usedIds = [NSMutableSet setWithCapacity:MIN(_sceneLabels.count, kMaxVisibleLabels)];
    for (DLSceneLabelItem *lbl in _sceneLabels) {
        if (usedIds.count >= kMaxVisibleLabels) break;
        double sx = (lbl->x - originX) * z + panX;
        double sy = (lbl->y - originY) * z + panY;
        double sw = lbl->w * z;
        if (sx + sw < -24.0 || sx > vpW + 24.0 || sy < -4.0 || sy - lbl->yOffset > vpH + 24.0) {
            continue;
        }
        double fadeStart = lbl->fadeStart > 0.0 ? lbl->fadeStart : 16.0;
        double fadeSpan = lbl->fadeSpan > 0.0 ? lbl->fadeSpan : 18.0;
        float alpha = lbl->forceOpaque
            ? 1.0f
            : (float)fmin(1.0, fmax(0.0, (sw - fadeStart) / fadeSpan));
        if (alpha <= 0.01f) continue;

        double reserve = 0.0;
        if (lbl->trailingFadeStart > 0.0 && lbl->trailingReserve > 0.0) {
            double ramp = fmin(1.0, fmax(0.0, (sw - (lbl->trailingFadeStart - 16.0)) / 20.0));
            reserve = lbl->trailingReserve * ramp;
        }
        double availW = floor(sw - lbl->insetX - reserve - 2.0);
        if (availW < 10.0) continue;

        [usedIds addObject:lbl->labelId];
        DLTextLabelLayer *tl = _labelLayers[lbl->labelId];
        BOOL needsDisplay = NO;
        if (!tl) {
            tl = [DLTextLabelLayer layer];
            tl.anchorPoint = CGPointZero;
            tl.contentsGravity = kCAGravityTopLeft;
            tl.font = (__bridge CFTypeRef)font;
            tl.fontSize = 13.0;
            tl.wrapped = NO;
            tl.truncationMode = kCATruncationEnd;
            tl.alignmentMode = kCAAlignmentLeft;
            tl.allowsFontSubpixelQuantization = YES;
            tl.actions = dlLabelNoAnimActions();
            tl->lastRgba = 0;
            tl->lastDotRgba = 0;
            tl->lastContentKey = nil;
            tl->dotLayer = nil;
            [_labelHostLayer addSublayer:tl];
            _labelLayers[lbl->labelId] = tl;
            needsDisplay = YES;
        }

        if (fabs(tl.contentsScale - backingScale) > 0.01) {
            tl.contentsScale = backingScale;
            needsDisplay = YES;
        }

        if (lbl->attributed) {
            if (!tl->lastContentKey || ![tl->lastContentKey isEqualToString:lbl->contentKey]) {
                tl.string = lbl->attributed;
                tl->lastContentKey = lbl->contentKey;
                tl->lastRgba = 0;
                needsDisplay = YES;
            }
        } else {
            if (tl->lastContentKey != nil || ![tl.string isKindOfClass:NSString.class] || ![(NSString *)tl.string isEqualToString:lbl->text]) {
                tl.string = lbl->text;
                tl->lastContentKey = nil;
                needsDisplay = YES;
            }
            uint32_t wantRgba = lbl->textRgba ? lbl->textRgba : (lbl->accent ? accRgba : defRgba);
            if (tl->lastRgba != wantRgba) {
                if (wantRgba == accRgba) {
                    tl.foregroundColor = accColor;
                } else if (wantRgba == defRgba) {
                    tl.foregroundColor = defColor;
                } else {
                    CGColorRef custom = dlCreateSrgbCGColor(wantRgba);
                    tl.foregroundColor = custom;
                    CGColorRelease(custom);
                }
                tl->lastRgba = wantRgba;
                needsDisplay = YES;
            }
        }

        double targetW = (lbl->naturalWidth <= availW) ? (ceil(lbl->naturalWidth) + 2.0) : availW;
        targetW = fmin(targetW, fmax(10.0, vpW));
        if (fabs(tl.bounds.size.width - targetW) > 0.5 || fabs(tl.bounds.size.height - kLabelH) > 0.5) {
            tl.bounds = CGRectMake(0.0, 0.0, (CGFloat)targetW, kLabelH);
            needsDisplay = YES;
        }

        double topY = sy - lbl->yOffset + lbl->topPad;
        CGFloat lx = (CGFloat)(round((sx + lbl->insetX) * backingScale) / backingScale);
        CGFloat ly = flipped
            ? (CGFloat)(round(topY * backingScale) / backingScale)
            : (CGFloat)(round((vpH - topY - (double)kLabelH) * backingScale) / backingScale);
        tl.position = CGPointMake(lx, ly);
        tl.opacity = alpha;
        tl.hidden = NO;
        if (needsDisplay) {
            [tl setNeedsDisplay];
            [tl displayIfNeeded];
        }

        if (lbl->dotRgba != 0) {
            if (!tl->dotLayer) {
                CALayer *dot = [CALayer layer];
                dot.anchorPoint = CGPointZero;
                dot.bounds = CGRectMake(0.0, 0.0, kDotSize, kDotSize);
                dot.cornerRadius = kDotSize * 0.5;
                dot.actions = dlLabelNoAnimActions();
                [_labelHostLayer addSublayer:dot];
                tl->dotLayer = dot;
            }
            if (tl->lastDotRgba != lbl->dotRgba) {
                CGColorRef dotCol = dlCreateSrgbCGColor(lbl->dotRgba);
                tl->dotLayer.backgroundColor = dotCol;
                CGColorRelease(dotCol);
                tl->lastDotRgba = lbl->dotRgba;
            }
            if (fabs(tl->dotLayer.contentsScale - backingScale) > 0.01) {
                tl->dotLayer.contentsScale = backingScale;
            }
            double dotTopY = topY + 5.5;
            CGFloat dx = (CGFloat)(round((sx + 2.0) * backingScale) / backingScale);
            CGFloat dy = flipped
                ? (CGFloat)(round(dotTopY * backingScale) / backingScale)
                : (CGFloat)(round((vpH - dotTopY - (double)kDotSize) * backingScale) / backingScale);
            tl->dotLayer.position = CGPointMake(dx, dy);
            tl->dotLayer.opacity = alpha;
            tl->dotLayer.hidden = NO;
        } else if (tl->dotLayer) {
            tl->dotLayer.hidden = YES;
        }
    }

    for (NSString *existingId in _labelLayers) {
        if (![usedIds containsObject:existingId]) {
            DLTextLabelLayer *tl = _labelLayers[existingId];
            tl.hidden = YES;
            if (tl->dotLayer) tl->dotLayer.hidden = YES;
        }
    }

    CGColorRelease(defColor);
    CGColorRelease(accColor);
    [CATransaction commit];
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
    dlRegisterViewQuartzRect(vp, @"canvas-viewport");
    dlRegisterViewQuartzRect(vp, @"canvas-backdrop");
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
        : dlFindViewInAppWindows(hostTestId, NO);
    if (!host) {
        if (retriesLeft > 0) {
            __weak DLMetalCanvasView *weakSelf = self;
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
        dlUnregisterCanvasWebViewDrags(_observedHost.superview);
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
        dl_maybe_move_window_to_secondary_display((__bridge void *)win);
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
        dl_metal_canvas_register_viewport_rect("canvas-viewport", 0.0, 0.0, 0.0, 0.0, false);
        dl_metal_canvas_register_viewport_rect("canvas-backdrop", 0.0, 0.0, 0.0, 0.0, false);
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
    return _active && !_tornDown;
}

- (void)setCamera:(DLMetalCamera)camera {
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
    // Do NOT sync labels eagerly here: panX/panY/zoom arrive as 3 sequential animated prop updates.
    // Syncing once inside `displayMetalLayer:` / display-link render guarantees atomic (panX, panY, zoom)
    // locked 1:1 with the Metal drawable in the exact same CoreAnimation transaction (zero torn frames/flash).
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
    [self markDirty];
}

- (void)setCanvasActive:(BOOL)active {
    if (_tornDown) return;
    _active = active;
    self.hidden = !active;
    os_unfair_lock_lock(&gActiveMetalViewLock);
    if (active) {
        gActiveMetalCanvasView = self;
    } else if (gActiveMetalCanvasView == self && gLiveMetalViews) {
        DLMetalCanvasView *fallback = nil;
        for (DLMetalCanvasView *v in gLiveMetalViews) {
            if (v && v != self && v->_active && !v->_tornDown) {
                fallback = v;
                break;
            }
        }
        gActiveMetalCanvasView = fallback;
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);
    if (!active) {
        _dirty = NO;
        [self setDisplayLinkPaused:YES];
        [self syncFrameLabelLayers];
        // Release detail texture pool when canvas is hidden (Projects launcher / inactive tab);
        // overview pool stays warm for instant reopen while freeing ~60-110 MB of IOAccelerator RAM.
        _detailPool = nil;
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
        [self markDirty];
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
    [self markDirty];
}

// Parallel warm-open preload: decodes up to 16 tiny 128px overview tiles synchronously before
// Frame 0 draws (~1-2ms total across Apple Silicon cores), eliminating warm-open white flashes.
- (void)prewarmCachedOverviewsSyncForItems:(NSArray<DLSceneFrameItem *> *)items {
    if (_tornDown || !_active || !_device || !items.count) return;
    static const NSUInteger kMaxSyncWarm = 16;
    NSMutableArray<NSString *> *keys = [NSMutableArray arrayWithCapacity:kMaxSyncWarm];
    NSMutableArray<NSString *> *paths = [NSMutableArray arrayWithCapacity:kMaxSyncWarm];
    NSMutableSet<NSString *> *seen = [NSMutableSet setWithCapacity:kMaxSyncWarm];

    for (DLSceneFrameItem *item in items) {
        if (keys.count >= kMaxSyncWarm) break;
        NSString *baseId = item->snapshotKey.length > 0 ? item->snapshotKey : item->overviewPath;
        if (!baseId.length) continue;
        NSString *ovKey = [@"ov:" stringByAppendingString:baseId];
        if ([seen containsObject:ovKey]) continue;
        if (_overviewPool && [_overviewPool lookupKey:ovKey frameSeq:_frameSeq outSlot:NULL] >= 0) continue;
        NSString *path = item->overviewPath.length > 0
            ? ((access(item->overviewPath.fileSystemRepresentation, R_OK) == 0) ? item->overviewPath : nil)
            : dlResolveOverviewDiskFile(_cacheRoot, _slug, item->snapshotKey, 0);
        if (!path.length) continue;
        [seen addObject:ovKey];
        [keys addObject:ovKey];
        [paths addObject:path];
    }
    NSUInteger count = keys.count;
    if (count == 0) return;

    NSMutableArray<id> *decoded = [NSMutableArray arrayWithCapacity:count];
    for (NSUInteger i = 0; i < count; ++i) [decoded addObject:NSNull.null];
    dispatch_apply(count, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t i) {
        @autoreleasepool {
            CGImageRef img = dlCreateThumbnailFromPath(paths[i], DL_OVERVIEW_TEX_SIZE - 1);
            if (!img) return;
            float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
            int32_t sw = 0, sh = 0;
            NSData *bgra = dlRasterizeCGImageIntoSquareSlot(img, DL_OVERVIEW_TEX_SIZE, &uvX, &uvY, &uvW, &uvH, &sw, &sh);
            CGImageRelease(img);
            if (!bgra) return;
            NSArray<NSData *> *mips = dlBuildMipChainBGRA8sRGB(bgra, DL_OVERVIEW_TEX_SIZE);
            if (!mips) return;
            DLDecodedTileUpload *u = [DLDecodedTileUpload new];
            u->poolId = 0;
            u->cacheKey = keys[i];
            u->mipLevels = mips;
            u->uvX = uvX;
            u->uvY = uvY;
            u->uvW = uvW;
            u->uvH = uvH;
            u->srcPixelW = sw;
            u->srcPixelH = sh;
            @synchronized(decoded) { decoded[i] = u; }
        }
    });

    NSMutableArray<DLDecodedTileUpload *> *ready = [NSMutableArray arrayWithCapacity:count];
    for (id obj in decoded) {
        if ([obj isKindOfClass:DLDecodedTileUpload.class]) [ready addObject:(DLDecodedTileUpload *)obj];
    }
    if (ready.count > 0) {
        [self uploadDecodedBatch:ready];
    }
}

- (void)appendItemsFromArray:(NSArray *)arr
                       into:(NSMutableArray<DLSceneFrameItem *> *)outItems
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

        DLSceneFrameItem *item = [DLSceneFrameItem new];
        item->seqOrder = (uint32_t)outItems.count;
        item->zOrder = [d[@"zOrder"] unsignedIntValue];
        NSString *fid = [d[@"id"] isKindOfClass:NSString.class]
            ? d[@"id"]
            : ([d[@"frameId"] isKindOfClass:NSString.class] ? d[@"frameId"] : @"");
        item->frameId = [fid copy];
        item->frameHash = dlFnv1a64(item->frameId.UTF8String);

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
        item->overviewPath = [dlNormalizeLocalPath(rawOv) copy];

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
                item->bgRgba = dlParseColorValue(bgVal, _cardBgRgba);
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
                item->borderRgba = dlParseColorValue(bdVal, _borderRgba);
                item->hasCustomBorder = YES;
            }
        }

        uint32_t flags = [d[@"flags"] unsignedIntValue];
        if ([d[@"selected"] boolValue]) flags |= DL_METAL_FRAME_SELECTED;
        if ([d[@"hovered"] boolValue]) flags |= DL_METAL_FRAME_HOVERED;
        if ([d[@"working"] boolValue]) flags |= DL_METAL_FRAME_WORKING;
        if ([d[@"liveCovered"] boolValue] || [d[@"live"] boolValue]) flags |= DL_METAL_FRAME_LIVE_COVERED;
        if (isRefList || [d[@"isReference"] boolValue] ||
            ([d[@"kind"] isKindOfClass:NSString.class] && [d[@"kind"] isEqualToString:@"reference"])) {
            flags |= DL_METAL_FRAME_IS_REFERENCE;
        }
        if ([d[@"isRace"] boolValue] ||
            ([d[@"kind"] isKindOfClass:NSString.class] && [d[@"kind"] isEqualToString:@"race"])) {
            flags |= DL_METAL_FRAME_IS_RACE;
        }
        item->flags = flags;
        [outItems addObject:item];
    }
}

- (void)setSceneJson:(NSString *)json cacheRoot:(NSString *)cacheRoot slug:(NSString *)slug {
    if (_tornDown) return;
    if (_observedHost.superview) {
        dlUnregisterCanvasWebViewDrags(_observedHost.superview);
    }
    if (cacheRoot.length > 0) _cacheRoot = [cacheRoot copy];
    if (slug.length > 0) _slug = [slug copy];
    if (!json.length) {
        _sceneItems = @[];
        [self markDirty];
        return;
    }

    NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
    id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (!parsed) return;

    NSMutableArray<DLSceneFrameItem *> *items = [NSMutableArray array];
    int32_t defaultTileH = DL_DEFAULT_TILE_H;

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
            _labelDefaultRgba = dlParseColorValue(root[@"labelColor"], _darkMode ? 0x9A9AA0FFu : 0x737378FFu);
        }
        if (root[@"labelAccentColor"]) {
            _labelAccentRgba = dlParseColorValue(root[@"labelAccentColor"], _accentRgba);
        }
        NSMutableArray<DLSceneLabelItem *> *parsedLabels = [NSMutableArray array];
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
                DLSceneLabelItem *li = [DLSceneLabelItem new];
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
                li->fadeStart = ld[@"fadeStart"] ? [ld[@"fadeStart"] doubleValue] : 16.0;
                li->fadeSpan = ld[@"fadeSpan"] ? [ld[@"fadeSpan"] doubleValue] : 18.0;
                li->trailingFadeStart = ld[@"trailingFadeStart"] ? [ld[@"trailingFadeStart"] doubleValue] : 0.0;
                li->trailingReserve = ld[@"trailingReserve"] ? [ld[@"trailingReserve"] doubleValue] : 0.0;
                li->accent = [ld[@"accent"] boolValue];
                li->primaryBold = [ld[@"primaryBold"] boolValue];
                li->secondarySmall = [ld[@"secondarySmall"] boolValue];
                li->forceOpaque = [ld[@"forceOpaque"] boolValue];
                li->textRgba = ld[@"textColor"] ? dlParseColorValue(ld[@"textColor"], 0) : 0;
                li->badgeRgba = ld[@"badgeColor"] ? dlParseColorValue(ld[@"badgeColor"], accLabelRgba) : accLabelRgba;
                li->secondaryRgba = ld[@"secondaryColor"] ? dlParseColorValue(ld[@"secondaryColor"], defLabelRgba) : defLabelRgba;
                li->dotRgba = ld[@"dotColor"] ? dlParseColorValue(ld[@"dotColor"], 0) : 0;

                BOOL needsRich = li->primaryBold || li->badgeText.length > 0 || li->secondaryText.length > 0;
                if (needsRich) {
                    uint32_t pRgba = li->textRgba ? li->textRgba : (li->accent ? accLabelRgba : defLabelRgba);
                    li->attributed = dlBuildRichLabelAttributed(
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
                    li->naturalWidth = dlMeasureLabelWidth(li->text);
                }
                [parsedLabels addObject:li];
            }
        }
        _sceneLabels = parsedLabels;
        if (_labelLayers.count > 0) {
            NSMutableSet<NSString *> *liveLabelIds = [NSMutableSet setWithCapacity:parsedLabels.count];
            for (DLSceneLabelItem *li in parsedLabels) [liveLabelIds addObject:li->labelId];
            NSArray<NSString *> *existingKeys = [_labelLayers.allKeys copy];
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            for (NSString *k in existingKeys) {
                if (![liveLabelIds containsObject:k]) {
                    DLTextLabelLayer *tl = _labelLayers[k];
                    if (tl->dotLayer) {
                        [tl->dotLayer removeFromSuperlayer];
                        tl->dotLayer = nil;
                    }
                    [tl removeFromSuperlayer];
                    [_labelLayers removeObjectForKey:k];
                }
            }
            [CATransaction commit];
        }
    }

    [items sortUsingComparator:^NSComparisonResult(DLSceneFrameItem *a, DLSceneFrameItem *b) {
        if (a->zOrder != b->zOrder) return a->zOrder < b->zOrder ? NSOrderedAscending : NSOrderedDescending;
        return a->seqOrder < b->seqOrder ? NSOrderedAscending : NSOrderedDescending;
    }];

    // Assign monotonic paint-order index and build uniform spatial grid + overlap flag once per scene change.
    [_spatialGrid removeAllObjects];
    BOOL hasOverlaps = NO;
    BOOL buildGrid = (items.count > 64);
    for (NSUInteger i = 0; i < items.count; ++i) {
        DLSceneFrameItem *it = items[i];
        it->seqOrder = (uint32_t)i;
        it->lastVisitedSeq = 0;
        if (buildGrid && !it->useWorldCoords) {
            int32_t gx0 = (int32_t)floor(it->x / (double)DL_SPATIAL_GRID_CELL);
            int32_t gx1 = (int32_t)floor((it->x + it->w) / (double)DL_SPATIAL_GRID_CELL);
            int32_t gy0 = (int32_t)floor(it->y / (double)DL_SPATIAL_GRID_CELL);
            int32_t gy1 = (int32_t)floor((it->y + it->h) / (double)DL_SPATIAL_GRID_CELL);
            // Clamp huge items to at most 64 cells; if larger, fall back to direct scan.
            if ((int64_t)(gx1 - gx0 + 1) * (int64_t)(gy1 - gy0 + 1) > 64) {
                buildGrid = NO;
                [_spatialGrid removeAllObjects];
            } else {
                for (int32_t gy = gy0; gy <= gy1; ++gy) {
                    for (int32_t gx = gx0; gx <= gx1; ++gx) {
                        NSNumber *ck = @(dlGridCellKey(gx, gy));
                        NSMutableArray<DLSceneFrameItem *> *bucket = _spatialGrid[ck];
                        if (!bucket) {
                            bucket = [NSMutableArray arrayWithCapacity:4];
                            _spatialGrid[ck] = bucket;
                        }
                        if (!hasOverlaps) {
                            for (DLSceneFrameItem *other in bucket) {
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
            DLSceneFrameItem *a = items[i];
            if (!a->snapshotKey.length && !a->overviewPath.length) continue;
            for (NSUInteger j = i + 1; j < items.count; ++j) {
                DLSceneFrameItem *b = items[j];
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

    _sceneItems = items;
    _sceneHasOverlaps = hasOverlaps;
    // Clear negative retry timers so freshly captured snapshot keys load immediately
    [_negativeRetryUntil removeAllObjects];
    [self prewarmCachedOverviewsSyncForItems:items];
    if (_sceneLabels.count == 0 || !_active) {
        [self syncFrameLabelLayers];
    }
    [self markDirty];
}

// ============================================================================
// Asynchronous Tile Decode & GPU Upload Pipeline
// ============================================================================

- (void)uploadDecodedBatch:(NSArray<DLDecodedTileUpload *> *)uploads {
    if (_tornDown || !_active || !uploads.count) return;

    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    BOOL uploadedAny = NO;
    BOOL deferredAny = NO;

    for (DLDecodedTileUpload *u in uploads) {
        DLMetalTexturePool *pool = (u->poolId == 0) ? [self ensureOverviewPool] : [self ensureDetailPool];
        if (!pool || !pool.texture || !u->mipLevels.count) continue;

        int32_t slice = [pool allocateSlotForKey:u->cacheKey
                                        frameSeq:_frameSeq
                               completedFrameSeq:completedSeq
                                             uvX:u->uvX
                                             uvY:u->uvY
                                             uvW:u->uvW
                                             uvH:u->uvH
                                       srcPixelW:u->srcPixelW
                                       srcPixelH:u->srcPixelH];
        if (slice < 0 && u->poolId != 0 && pool.capacity < DL_DETAIL_CAPACITY && [pool allSlotsPinnedOnFrameSeq:_frameSeq]) {
            uint32_t nextCap = MIN((uint32_t)DL_DETAIL_CAPACITY, pool.capacity + (uint32_t)DL_DETAIL_GROW_STEP);
            if ([pool growToCapacity:nextCap device:_device]) {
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

        // Upload CPU-generated mipmap chain directly via replaceRegion (zero MTLBlitCommandEncoder:
        // avoids Apple Silicon's permanent +128 MiB compute-blit heap and keeps untouched array slices sparse!).
        NSUInteger maxLevels = MIN(u->mipLevels.count, pool.texture.mipmapLevelCount);
        uint32_t dim = pool.texSize;
        for (NSUInteger lvl = 0; lvl < maxLevels && dim > 0; ++lvl) {
            NSData *mipData = u->mipLevels[lvl];
            NSUInteger need = (NSUInteger)dim * (NSUInteger)dim * 4;
            if (mipData.length < need) break;
            [pool.texture replaceRegion:MTLRegionMake2D(0, 0, dim, dim)
                            mipmapLevel:lvl
                                  slice:(NSUInteger)slice
                              withBytes:mipData.bytes
                            bytesPerRow:dim * 4
                          bytesPerImage:need];
            dim >>= 1;
        }
        uploadedAny = YES;
    }

    if (deferredAny && completedSeq < _frameSeq) {
        atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
    }
    if (uploadedAny) {
        [self markDirty];
    }
}

- (void)requestOverviewDecodeForKey:(NSString *)cacheKey
                            poolId:(int32_t)poolId
                       snapshotKey:(NSString *)snapshotKey
                      explicitPath:(NSString *)explicitPath
                               now:(double)now {
    if (_pendingDecodes.count >= DL_MAX_DECODE_INFLIGHT) return;
    if ([_pendingDecodes containsObject:cacheKey]) return;
    NSNumber *retryAt = _negativeRetryUntil[cacheKey];
    if (retryAt && now < retryAt.doubleValue) return;
    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    if (_detailPool && _detailPool.capacity >= DL_DETAIL_CAPACITY &&
        ![_detailPool hasReusableSlotForCompletedFrameSeq:completedSeq currentFrameSeq:_frameSeq]) {
        if (completedSeq < _frameSeq) atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
        return;
    }

    [_pendingDecodes addObject:cacheKey];
    NSString *cacheRoot = _cacheRoot;
    NSString *slug = _slug;
    uint32_t targetSize = (poolId == 0) ? DL_OVERVIEW_TEX_SIZE : DL_DETAIL_TEX_SIZE;
    __weak DLMetalCanvasView *weakSelf = self;

    dispatch_async(_decodeQueue, ^{
        @autoreleasepool {
            NSString *path = explicitPath.length > 0
                ? ((access(explicitPath.fileSystemRepresentation, R_OK) == 0) ? explicitPath : nil)
                : dlResolveOverviewDiskFile(cacheRoot, slug, snapshotKey, poolId);

            DLDecodedTileUpload *upload = nil;
            if (path.length > 0) {
                // Request (targetSize - 1) so dlRasterizeCGImageIntoSquareSlot copies 1:1 without a second resample.
                CGImageRef img = dlCreateThumbnailFromPath(path, targetSize - 1);
                if (img) {
                    float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
                    int32_t sw = 0, sh = 0;
                    NSData *bgra = dlRasterizeCGImageIntoSquareSlot(img, targetSize, &uvX, &uvY, &uvW, &uvH, &sw, &sh);
                    CGImageRelease(img);
                    if (bgra) {
                        NSArray<NSData *> *mips = dlBuildMipChainBGRA8sRGB(bgra, targetSize);
                        if (mips) {
                            upload = [DLDecodedTileUpload new];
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

            dispatch_async(dispatch_get_main_queue(), ^{
                DLMetalCanvasView *strong = weakSelf;
                if (!strong || strong->_tornDown) return;
                [strong->_pendingDecodes removeObject:cacheKey];
                if (upload) {
                    [strong->_negativeRetryUntil removeObjectForKey:cacheKey];
                    [strong uploadDecodedBatch:@[upload]];
                } else {
                    strong->_negativeRetryUntil[cacheKey] = @(dlNowSec() + 0.75);
                }
            });
        }
    });
}

- (void)requestStripFitDecodeForKey:(NSString *)cacheKey
                        snapshotKey:(NSString *)snapshotKey
                       explicitPath:(NSString *)explicitStripPath
                           stripIdx:(int32_t)stripIdx
                                now:(double)now {
    if (_pendingDecodes.count >= DL_MAX_DECODE_INFLIGHT) return;
    if ([_pendingDecodes containsObject:cacheKey]) return;
    NSNumber *retryAt = _negativeRetryUntil[cacheKey];
    if (retryAt && now < retryAt.doubleValue) return;
    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    if (_detailPool && _detailPool.capacity >= DL_DETAIL_CAPACITY &&
        ![_detailPool hasReusableSlotForCompletedFrameSeq:completedSeq currentFrameSeq:_frameSeq]) {
        if (completedSeq < _frameSeq) atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
        return;
    }

    [_pendingDecodes addObject:cacheKey];
    NSString *cacheRoot = _cacheRoot;
    NSString *slug = _slug;
    __weak DLMetalCanvasView *weakSelf = self;

    dispatch_async(_decodeQueue, ^{
        @autoreleasepool {
            NSString *path = nil;
            if (explicitStripPath.length > 0 && access(explicitStripPath.fileSystemRepresentation, R_OK) == 0) {
                path = explicitStripPath;
            } else if (snapshotKey.length > 0) {
                NSString *stripKey = [NSString stringWithFormat:@"%@-r%d", snapshotKey, stripIdx];
                path = dlResolveDiskFile(cacheRoot, slug, stripKey, YES);
            }

            DLDecodedTileUpload *upload = nil;
            if (path.length > 0) {
                // Request (DL_DETAIL_TEX_SIZE - 1) = 511 so rasterize blits 1:1 with zero fractional resample blur.
                CGImageRef img = dlCreateThumbnailFromPath(path, DL_DETAIL_TEX_SIZE - 1);
                if (img) {
                    float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
                    int32_t sw = 0, sh = 0;
                    NSData *bgra = dlRasterizeCGImageIntoSquareSlot(img, DL_DETAIL_TEX_SIZE, &uvX, &uvY, &uvW, &uvH, &sw, &sh);
                    CGImageRelease(img);
                    if (bgra) {
                        NSArray<NSData *> *mips = dlBuildMipChainBGRA8sRGB(bgra, DL_DETAIL_TEX_SIZE);
                        if (mips) {
                            upload = [DLDecodedTileUpload new];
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

            dispatch_async(dispatch_get_main_queue(), ^{
                DLMetalCanvasView *strong = weakSelf;
                if (!strong || strong->_tornDown) return;
                [strong->_pendingDecodes removeObject:cacheKey];
                if (upload) {
                    [strong->_negativeRetryUntil removeObjectForKey:cacheKey];
                    [strong uploadDecodedBatch:@[upload]];
                } else {
                    strong->_negativeRetryUntil[cacheKey] = @(dlNowSec() + 0.75);
                }
            });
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
    NSString *tierTag = dlStripTierTag(tier);
    uint32_t maxPx = dlStripTierMaxPx(tier);
    NSString *jobKey = [NSString stringWithFormat:@"strip:%@:%@:%d", tierTag, baseId, stripIdx];
    if (_pendingDecodes.count >= DL_MAX_DECODE_INFLIGHT) return;
    if ([_pendingDecodes containsObject:jobKey]) return;
    NSNumber *retryAt = _negativeRetryUntil[jobKey];
    if (retryAt && now < retryAt.doubleValue) return;
    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    if (_detailPool && _detailPool.capacity >= DL_DETAIL_CAPACITY &&
        ![_detailPool hasReusableSlotForCompletedFrameSeq:completedSeq currentFrameSeq:_frameSeq]) {
        if (completedSeq < _frameSeq) atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
        return;
    }

    [_pendingDecodes addObject:jobKey];
    NSString *cacheRoot = _cacheRoot;
    NSString *slug = _slug;
    NSString *metaKey = [NSString stringWithFormat:@"meta:%@:%@:%d", tierTag, baseId, stripIdx];
    NSArray<NSNumber *> *wantedCoords = [missingCoords copy];
    __weak DLMetalCanvasView *weakSelf = self;

    dispatch_async(_decodeQueue, ^{
        @autoreleasepool {
            BOOL usedOverviewFallback = NO;
            NSString *path = nil;
            if (explicitStripPath.length > 0 && access(explicitStripPath.fileSystemRepresentation, R_OK) == 0) {
                path = explicitStripPath;
            } else if (snapshotKey.length > 0) {
                NSString *stripKey = [NSString stringWithFormat:@"%@-r%d", snapshotKey, stripIdx];
                path = dlResolveDiskFile(cacheRoot, slug, stripKey, YES);
            }
            if (!path && stripIdx == 0) {
                // Fallback to full-res -m1 or base overview file for high-res references / un-tiled snapshots
                if (explicitOverviewPath.length > 0 && access(explicitOverviewPath.fileSystemRepresentation, R_OK) == 0) {
                    path = explicitOverviewPath;
                    usedOverviewFallback = YES;
                } else if (snapshotKey.length > 0) {
                    path = dlResolveDiskFile(cacheRoot, slug, [snapshotKey stringByAppendingString:@"-m1"], NO)
                        ?: dlResolveDiskFile(cacheRoot, slug, snapshotKey, NO);
                    usedOverviewFallback = (path != nil);
                }
            }

            DLStripMeta *meta = nil;
            NSMutableArray<DLDecodedTileUpload *> *uploads = [NSMutableArray array];

            if (path.length > 0) {
                CGImageRef fullImg = (maxPx > 0) ? dlCreateThumbnailFromPath(path, maxPx) : dlCreateFullImageFromPath(path);
                if (fullImg) {
                    int32_t iw = (int32_t)CGImageGetWidth(fullImg);
                    int32_t ih = (int32_t)CGImageGetHeight(fullImg);
                    if (iw > 0 && ih > 0) {
                        int32_t cols = MAX(1, (iw + (int32_t)DL_DETAIL_CONTENT - 1) / (int32_t)DL_DETAIL_CONTENT);
                        int32_t rows = MAX(1, (ih + (int32_t)DL_DETAIL_CONTENT - 1) / (int32_t)DL_DETAIL_CONTENT);
                        meta = [DLStripMeta new];
                        meta->pixelW = iw;
                        meta->pixelH = ih;
                        meta->cols = cols;
                        meta->rows = rows;
                        meta->valid = YES;
                        meta->fallbackToOverview = usedOverviewFallback;

                        int32_t decodedCount = 0;
                        if (wantedCoords.count > 0) {
                            for (NSNumber *packed in wantedCoords) {
                                if (decodedCount >= DL_MAX_SUBTILES_PER_JOB) break;
                                uint32_t v = packed.unsignedIntValue;
                                int32_t c = (int32_t)(v & 0xFFFFu);
                                int32_t r = (int32_t)((v >> 16) & 0xFFFFu);
                                if (c < 0 || c >= cols || r < 0 || r >= rows) continue;
                                float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
                                NSData *bgra = dlRasterizeSubTileWithApron(fullImg, c, r, &uvX, &uvY, &uvW, &uvH);
                                if (bgra) {
                                    NSArray<NSData *> *mips = dlBuildMipChainBGRA8sRGB(bgra, DL_DETAIL_TEX_SIZE);
                                    if (mips) {
                                        DLDecodedTileUpload *u = [DLDecodedTileUpload new];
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
                            int32_t c0 = MAX(0, (int32_t)floor(visFrac.origin.x * iw / (double)DL_DETAIL_CONTENT));
                            int32_t c1 = MIN(cols - 1, (int32_t)floor((visFrac.origin.x + visFrac.size.width) * iw / (double)DL_DETAIL_CONTENT));
                            int32_t r0 = MAX(0, (int32_t)floor(visFrac.origin.y * ih / (double)DL_DETAIL_CONTENT));
                            int32_t r1 = MIN(rows - 1, (int32_t)floor((visFrac.origin.y + visFrac.size.height) * ih / (double)DL_DETAIL_CONTENT));

                            for (int32_t r = r0; r <= r1 && decodedCount < DL_MAX_SUBTILES_PER_JOB; ++r) {
                                for (int32_t c = c0; c <= c1 && decodedCount < DL_MAX_SUBTILES_PER_JOB; ++c) {
                                    float uvX = 0, uvY = 0, uvW = 1, uvH = 1;
                                    NSData *bgra = dlRasterizeSubTileWithApron(fullImg, c, r, &uvX, &uvY, &uvW, &uvH);
                                    if (bgra) {
                                        NSArray<NSData *> *mips = dlBuildMipChainBGRA8sRGB(bgra, DL_DETAIL_TEX_SIZE);
                                        if (mips) {
                                            DLDecodedTileUpload *u = [DLDecodedTileUpload new];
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

            dispatch_async(dispatch_get_main_queue(), ^{
                DLMetalCanvasView *strong = weakSelf;
                if (!strong || strong->_tornDown) return;
                [strong->_pendingDecodes removeObject:jobKey];
                if (meta && meta->valid) {
                    strong->_stripMetaCache[metaKey] = meta;
                    [strong->_negativeRetryUntil removeObjectForKey:jobKey];
                    if (uploads.count > 0) {
                        [strong uploadDecodedBatch:uploads];
                    } else {
                        [strong markDirty];
                    }
                } else {
                    strong->_negativeRetryUntil[jobKey] = @(dlNowSec() + 0.75);
                }
            });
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
    double now = dlNowSec();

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
    NSArray<DLSceneFrameItem *> *candidates = _sceneItems;
    if (_spatialGrid.count > 0) {
        double marginDoc = 24.0 / z;
        double docX0 = (0.0 - panX) / z + originX - marginDoc;
        double docY0 = (0.0 - panY) / z + originY - marginDoc;
        double docX1 = (vpW - panX) / z + originX + marginDoc;
        double docY1 = (vpH - panY) / z + originY + marginDoc;
        int32_t gx0 = (int32_t)floor(docX0 / (double)DL_SPATIAL_GRID_CELL);
        int32_t gx1 = (int32_t)floor(docX1 / (double)DL_SPATIAL_GRID_CELL);
        int32_t gy0 = (int32_t)floor(docY0 / (double)DL_SPATIAL_GRID_CELL);
        int32_t gy1 = (int32_t)floor(docY1 / (double)DL_SPATIAL_GRID_CELL);
        int64_t cellSpan = (int64_t)(gx1 - gx0 + 1) * (int64_t)(gy1 - gy0 + 1);
        if (cellSpan > 0 && cellSpan <= 256) {
            [_visibleScratch removeAllObjects];
            for (int32_t gy = gy0; gy <= gy1; ++gy) {
                for (int32_t gx = gx0; gx <= gx1; ++gx) {
                    NSArray<DLSceneFrameItem *> *bucket = _spatialGrid[@(dlGridCellKey(gx, gy))];
                    for (DLSceneFrameItem *it in bucket) {
                        if (it->lastVisitedSeq != seq) {
                            it->lastVisitedSeq = seq;
                            [_visibleScratch addObject:it];
                        }
                    }
                }
            }
            if (_visibleScratch.count > 1) {
                [_visibleScratch sortUsingComparator:^NSComparisonResult(DLSceneFrameItem *a, DLSceneFrameItem *b) {
                    return a->seqOrder < b->seqOrder ? NSOrderedAscending : NSOrderedDescending;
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
    DLDrawBatch curBatch = {0, 0, 0, 0, 0, 0};
    BOOL oom = NO;

    uint64_t completedSeq = atomic_load_explicit(&_completedFrameSeq, memory_order_acquire);
    BOOL detailCanDecode = (!_detailPool || _detailPool.capacity < DL_DETAIL_CAPACITY ||
                            [_detailPool hasReusableSlotForCompletedFrameSeq:completedSeq currentFrameSeq:seq]);

    uint64_t frameHits = 0;
    uint64_t frameMisses = 0;
    BOOL hasWorkingAnim = NO;

    float defCardR, defCardG, defCardB, defCardA;
    dlUnpackRgbaLinear(_cardBgRgba, &defCardR, &defCardG, &defCardB, &defCardA);
    float defBdR, defBdG, defBdB, defBdA;
    dlUnpackRgbaLinear(_borderRgba, &defBdR, &defBdG, &defBdB, &defBdA);

    for (DLSceneFrameItem *item in candidates) {
        if (oom) break;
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
                DLScreenBox b = _batchBoxScratch[bi];
                if (bx0 < b.x1 && bx1 > b.x0 && by0 < b.y1 && by1 > b.y0) {
                    overlapsBatch = YES;
                    break;
                }
            }
            if (overlapsBatch) {
                curBatch.fCount = frameCount - curBatch.fStart;
                curBatch.ovCount = ovCount - curBatch.ovStart;
                curBatch.dtCount = dtCount - curBatch.dtStart;
                if (!dlEnsureArrayCapacity((void **)&_batchScratch, &_batchCap, batchCount + 1, sizeof(DLDrawBatch))) {
                    oom = YES; break;
                }
                _batchScratch[batchCount++] = curBatch;
                curBatch = (DLDrawBatch){frameCount, 0, ovCount, 0, dtCount, 0};
                curBoxCount = 0;
            }
        }
        if (_sceneHasOverlaps && (item->snapshotKey.length > 0 || item->overviewPath.length > 0)) {
            if (!dlEnsureArrayCapacity((void **)&_batchBoxScratch, &_batchBoxCap, curBoxCount + 1, sizeof(DLScreenBox))) {
                oom = YES; break;
            }
            _batchBoxScratch[curBoxCount++] = (DLScreenBox){(float)sx, (float)sy, (float)(sx + sw), (float)(sy + sh)};
        }

        float screenRadius = (float)fmin(fmax(0.0, item->radius * z), fmin(sw, sh) * 0.5);
        float shadowPad = (z < 0.15) ? 4.0f : (float)fmin(20.0, fmax(6.0, 14.0 * fmin(1.0, z)));
        if (item->flags & (DL_METAL_FRAME_SELECTED | DL_METAL_FRAME_HOVERED | DL_METAL_FRAME_WORKING)) {
            shadowPad = fmaxf(shadowPad, 6.0f);
        }
        if (item->flags & DL_METAL_FRAME_WORKING) {
            hasWorkingAnim = YES;
        }

        // Append Frame Chrome instance
        if (!dlEnsureArrayCapacity((void **)&_frameInstScratch, &_frameInstCap, frameCount + 1, sizeof(DLGpuFrameInstance))) {
            oom = YES; break;
        }
        NSUInteger frameInstIdx = frameCount;
        DLGpuFrameInstance fi;
        fi.x = (float)sx;
        fi.y = (float)sy;
        fi.w = (float)sw;
        fi.h = (float)sh;
        if (item->hasCustomBg) {
            dlUnpackRgbaLinear(item->bgRgba, &fi.bgR, &fi.bgG, &fi.bgB, &fi.bgA);
        } else {
            fi.bgR = defCardR; fi.bgG = defCardG; fi.bgB = defCardB; fi.bgA = defCardA;
        }
        if (item->hasCustomBorder) {
            dlUnpackRgbaLinear(item->borderRgba, &fi.bdR, &fi.bdG, &fi.bdB, &fi.bdA);
        } else {
            fi.bdR = defBdR; fi.bdG = defBdG; fi.bdB = defBdB; fi.bdA = defBdA;
        }
        fi.radius = screenRadius;
        fi.flags = item->flags;
        fi.shadowPad = shadowPad;
        fi._pad = 0.0f;
        _frameInstScratch[frameCount++] = fi;

        // Texture pyramid resolution
        NSString *baseId = item->snapshotKey.length > 0 ? item->snapshotKey : item->overviewPath;
        if (!baseId.length) continue;

        double screenMaxPx = fmax(sw, sh) * (double)backingScale;
        double stripDocHForTier = (item->tileCount > 0) ? fmin((double)item->tileHeight, item->h) : item->h;
        double stripMaxScreenPx = fmax(sw, stripDocHForTier * z) * (double)backingScale;

        // Tier 0: 128px mipmapped overview (always kept warm for instant zero-blank fallback)
        NSString *ovKey = [@"ov:" stringByAppendingString:baseId];
        DLMetalPoolSlot ovSlot = {0};
        int32_t ovSlice = _overviewPool ? [_overviewPool lookupKey:ovKey frameSeq:seq outSlot:&ovSlot] : -1;
        if (ovSlice >= 0) {
            frameHits++;
            if (!dlEnsureArrayCapacity((void **)&_ovInstScratch, &_ovInstCap, ovCount + 1, sizeof(DLGpuTileInstance))) {
                oom = YES; break;
            }
            DLGpuTileInstance ti = {
                (float)sx, (float)sy, (float)sw, (float)sh,
                ovSlot.uvX, ovSlot.uvY, ovSlot.uvW, ovSlot.uvH,
                (float)sx, (float)sy, (float)sw, (float)sh,
                screenRadius, (uint32_t)ovSlice, 1.0f, 0.0f
            };
            _ovInstScratch[ovCount++] = ti;
        } else {
            frameMisses++;
            [self requestOverviewDecodeForKey:ovKey poolId:0 snapshotKey:item->snapshotKey explicitPath:item->overviewPath now:now];
        }

        // True 2x strip pyramid selection keyed on the strip's LONGEST physical screen edge
        // (`stripMaxScreenPx`), matching `dlStripTierMaxPx` (which caps max(w, h)).
        // Thresholds stay strictly BELOW each tier's resolution (460 < 511, 960 < 1020, 1920 < 2040)
        // so neither portrait iOS strips nor landscape Web strips ever suffer bilinear upscaling blur:
        //   Tier -1 (hi:, 511px whole-frame from -m1):   stripMaxScreenPx <= 220px
        //   Tier 0  (sf1, 511px, 1 slice/strip):         220px < stripMaxScreenPx <= 460px
        //   Tier 1  (sf2, 1020px, 2 slices/strip):       460px < stripMaxScreenPx <= 960px
        //   Tier 2  (sf4, 2040px, 4-8 slices/strip):     960px < stripMaxScreenPx <= 1920px
        //   Tier 3  (st,  native 2x Retina 2880px):      stripMaxScreenPx > 1920px
        int32_t targetTier = -1;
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

        // Tier 1 (whole-frame 511px overview decoded from -m1): active when targetTier < 0 (or un-tiled refs),
        // AND also painted as a zero-flash warm fallback if already resident while targetTier decodes.
        NSString *hiKey = [@"hi:" stringByAppendingString:baseId];
        DLMetalPoolSlot hiSlot = {0};
        BOOL wantHiPrimary = (screenMaxPx > 104.0 && (item->tileCount <= 0 || targetTier < 0));
        int32_t hiSlice = _detailPool ? [_detailPool lookupKey:hiKey frameSeq:seq outSlot:&hiSlot] : -1;
        // While a cold uncached frame is still capturing (no overview or detail texture yet), use a calm
        // matte canvas-tinted surface instead of a stark pure-white card flash.
        if (ovSlice < 0 && hiSlice < 0 && !item->hasCustomBg) {
            uint32_t placeholderRgba = _darkMode ? 0x19191CFFu : 0xECECEFFFu;
            dlUnpackRgbaLinear(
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
                if (!dlEnsureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(DLGpuTileInstance))) {
                    oom = YES; break;
                }
                DLGpuTileInstance ti = {
                    (float)sx, (float)sy, (float)sw, (float)sh,
                    hiSlot.uvX, hiSlot.uvY, hiSlot.uvW, hiSlot.uvH,
                    (float)sx, (float)sy, (float)sw, (float)sh,
                    screenRadius, (uint32_t)hiSlice, 1.0f, 0.0f
                };
                _dtInstScratch[dtCount++] = ti;
            } else {
                frameMisses++;
                if (detailCanDecode) {
                    [self requestOverviewDecodeForKey:hiKey poolId:1 snapshotKey:item->snapshotKey explicitPath:item->overviewPath now:now];
                } else {
                    atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
                }
            }
        }

        if (targetTier >= 0) {
            int32_t stripCount = (item->tileCount > 0) ? item->tileCount : 1;
            double stripDocH = (item->tileCount > 0) ? (double)item->tileHeight : item->h;
            NSString *targetTag = dlStripTierTag(targetTier);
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
                    DLMetalPoolSlot sfSlot = {0};
                    int32_t sfSlice = _detailPool ? [_detailPool lookupKey:sfKey frameSeq:seq outSlot:&sfSlot] : -1;
                    if (sfSlice >= 0) {
                        frameHits++;
                        if (!dlEnsureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(DLGpuTileInstance))) {
                            oom = YES; break;
                        }
                        DLGpuTileInstance ti = {
                            (float)sx, (float)stripSy, (float)sw, (float)stripSh,
                            sfSlot.uvX, sfSlot.uvY, sfSlot.uvW, sfSlot.uvH,
                            (float)sx, (float)sy, (float)sw, (float)sh,
                            screenRadius, (uint32_t)sfSlice, 1.0f, 0.0f
                        };
                        _dtInstScratch[dtCount++] = ti;
                    } else {
                        // Fall back to any cached finer tier (sf2/sf4/st) or warm hi: while sf1 decodes on zoom-out!
                        BOOL drewFiner = NO;
                        for (int32_t fbTier = 1; fbTier <= 3 && !oom; ++fbTier) {
                            NSString *fbTag = dlStripTierTag(fbTier);
                            DLStripMeta *fbMeta = _stripMetaCache[[NSString stringWithFormat:@"meta:%@:%@:%d", fbTag, baseId, sIdx]];
                            if (!fbMeta || !fbMeta->valid || (fbMeta->fallbackToOverview && sIdx > 0)) continue;
                            double fbSy = fbMeta->fallbackToOverview ? sy : stripSy;
                            double fbSh = fbMeta->fallbackToOverview ? sh : stripSh;
                            double fbVy0 = fbMeta->fallbackToOverview ? fmax(0.0, (0.0 - sy) / fmax(1.0, sh)) : vy0;
                            double fbVy1 = fbMeta->fallbackToOverview ? fmin(1.0, (vpH - sy) / fmax(1.0, sh)) : vy1;
                            if (fbVy1 <= fbVy0) continue;
                            int32_t fiw = fbMeta->pixelW, fih = fbMeta->pixelH;
                            int32_t fc0 = MAX(0, (int32_t)floor(vx0 * fiw / (double)DL_DETAIL_CONTENT));
                            int32_t fc1 = MIN(fbMeta->cols - 1, (int32_t)floor(vx1 * fiw / (double)DL_DETAIL_CONTENT));
                            int32_t fr0 = MAX(0, (int32_t)floor(fbVy0 * fih / (double)DL_DETAIL_CONTENT));
                            int32_t fr1 = MIN(fbMeta->rows - 1, (int32_t)floor(fbVy1 * fih / (double)DL_DETAIL_CONTENT));
                            BOOL drewAny = NO;
                            for (int32_t r = fr0; r <= fr1 && !oom; ++r) {
                                int32_t py0 = r * (int32_t)DL_DETAIL_CONTENT;
                                int32_t ph = MIN((int32_t)DL_DETAIL_CONTENT, fih - py0);
                                double qy = fbSy + ((double)py0 / (double)fih) * fbSh;
                                double qh = ((double)ph / (double)fih) * fbSh;
                                for (int32_t c = fc0; c <= fc1; ++c) {
                                    int32_t px0 = c * (int32_t)DL_DETAIL_CONTENT;
                                    int32_t pw = MIN((int32_t)DL_DETAIL_CONTENT, fiw - px0);
                                    double qx = sx + ((double)px0 / (double)fiw) * sw;
                                    double qw = ((double)pw / (double)fiw) * sw;
                                    NSString *fbKey = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", fbTag, baseId, sIdx, c, r];
                                    DLMetalPoolSlot fbSlot = {0};
                                    int32_t fbSlice = _detailPool ? [_detailPool lookupKey:fbKey frameSeq:seq outSlot:&fbSlot] : -1;
                                    if (fbSlice >= 0) {
                                        if (!dlEnsureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(DLGpuTileInstance))) {
                                            oom = YES; break;
                                        }
                                        DLGpuTileInstance ti = {
                                            (float)qx, (float)qy, (float)qw, (float)qh,
                                            fbSlot.uvX, fbSlot.uvY, fbSlot.uvW, fbSlot.uvH,
                                            (float)sx, (float)sy, (float)sw, (float)sh,
                                            screenRadius, (uint32_t)fbSlice, 1.0f, 0.0f
                                        };
                                        _dtInstScratch[dtCount++] = ti;
                                        drewAny = YES;
                                    }
                                }
                            }
                            if (drewAny) { drewFiner = YES; break; }
                        }
                        if (!drewFiner && !wantHiPrimary && !emittedHiFallback && hiSlice >= 0 && !oom) {
                            if (dlEnsureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(DLGpuTileInstance))) {
                                DLGpuTileInstance ti = {
                                    (float)sx, (float)sy, (float)sw, (float)sh,
                                    hiSlot.uvX, hiSlot.uvY, hiSlot.uvW, hiSlot.uvH,
                                    (float)sx, (float)sy, (float)sw, (float)sh,
                                    screenRadius, (uint32_t)hiSlice, 1.0f, 0.0f
                                };
                                _dtInstScratch[dtCount++] = ti;
                                emittedHiFallback = YES;
                            } else {
                                oom = YES;
                            }
                        }
                        frameMisses++;
                        if (detailCanDecode) {
                            [self requestStripFitDecodeForKey:sfKey snapshotKey:item->snapshotKey explicitPath:explicitStrip stripIdx:sIdx now:now];
                        } else {
                            atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
                        }
                    }
                    continue;
                }

                // Target tier >= 1 (sf2 / sf4 / st): inspect target residency first so we only emit fallback tiers when incomplete.
                NSString *metaKey = [NSString stringWithFormat:@"meta:%@:%@:%d", targetTag, baseId, sIdx];
                DLStripMeta *meta = _stripMetaCache[metaKey];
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
                    c0 = MAX(0, (int32_t)floor(vx0 * iw / (double)DL_DETAIL_CONTENT));
                    c1 = MIN(meta->cols - 1, (int32_t)floor(vx1 * iw / (double)DL_DETAIL_CONTENT));
                    r0 = MAX(0, (int32_t)floor(mapVy0 * ih / (double)DL_DETAIL_CONTENT));
                    r1 = MIN(meta->rows - 1, (int32_t)floor(mapVy1 * ih / (double)DL_DETAIL_CONTENT));
                    targetComplete = YES;
                    for (int32_t r = r0; r <= r1; ++r) {
                        for (int32_t c = c0; c <= c1; ++c) {
                            NSString *k = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", targetTag, baseId, sIdx, c, r];
                            if (!_detailPool || [_detailPool lookupKey:k frameSeq:seq outSlot:NULL] < 0) {
                                targetComplete = NO;
                                if (!missingCoords) missingCoords = [NSMutableArray arrayWithCapacity:DL_MAX_SUBTILES_PER_JOB];
                                if (missingCoords.count < DL_MAX_SUBTILES_PER_JOB) {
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
                        if (dlEnsureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(DLGpuTileInstance))) {
                            DLGpuTileInstance ti = {
                                (float)sx, (float)sy, (float)sw, (float)sh,
                                hiSlot.uvX, hiSlot.uvY, hiSlot.uvW, hiSlot.uvH,
                                (float)sx, (float)sy, (float)sw, (float)sh,
                                screenRadius, (uint32_t)hiSlice, 1.0f, 0.0f
                            };
                            _dtInstScratch[dtCount++] = ti;
                            emittedHiFallback = YES;
                        } else {
                            oom = YES;
                        }
                    }
                    if (!oom && item->tileCount >= 1) {
                        NSString *sfKey = [NSString stringWithFormat:@"sf1:%@:%d", baseId, sIdx];
                        DLMetalPoolSlot sfSlot = {0};
                        int32_t sfSlice = [_detailPool lookupKey:sfKey frameSeq:seq outSlot:&sfSlot];
                        if (sfSlice >= 0) {
                            if (!dlEnsureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(DLGpuTileInstance))) {
                                oom = YES; break;
                            }
                            DLGpuTileInstance ti = {
                                (float)sx, (float)stripSy, (float)sw, (float)stripSh,
                                sfSlot.uvX, sfSlot.uvY, sfSlot.uvW, sfSlot.uvH,
                                (float)sx, (float)sy, (float)sw, (float)sh,
                                screenRadius, (uint32_t)sfSlice, 1.0f, 0.0f
                            };
                            _dtInstScratch[dtCount++] = ti;
                        }
                    }
                    for (int32_t fbTier = 1; fbTier <= 3 && !oom; ++fbTier) {
                        if (fbTier == targetTier) continue;
                        NSString *fbTag = dlStripTierTag(fbTier);
                        DLStripMeta *fbMeta = _stripMetaCache[[NSString stringWithFormat:@"meta:%@:%@:%d", fbTag, baseId, sIdx]];
                        if (!fbMeta || !fbMeta->valid || (fbMeta->fallbackToOverview && sIdx > 0)) continue;
                        double fbSy = fbMeta->fallbackToOverview ? sy : stripSy;
                        double fbSh = fbMeta->fallbackToOverview ? sh : stripSh;
                        double fbVy0 = fbMeta->fallbackToOverview ? fmax(0.0, (0.0 - sy) / fmax(1.0, sh)) : vy0;
                        double fbVy1 = fbMeta->fallbackToOverview ? fmin(1.0, (vpH - sy) / fmax(1.0, sh)) : vy1;
                        if (fbVy1 <= fbVy0) continue;
                        int32_t fiw = fbMeta->pixelW, fih = fbMeta->pixelH;
                        int32_t fc0 = MAX(0, (int32_t)floor(vx0 * fiw / (double)DL_DETAIL_CONTENT));
                        int32_t fc1 = MIN(fbMeta->cols - 1, (int32_t)floor(vx1 * fiw / (double)DL_DETAIL_CONTENT));
                        int32_t fr0 = MAX(0, (int32_t)floor(fbVy0 * fih / (double)DL_DETAIL_CONTENT));
                        int32_t fr1 = MIN(fbMeta->rows - 1, (int32_t)floor(fbVy1 * fih / (double)DL_DETAIL_CONTENT));
                        for (int32_t r = fr0; r <= fr1 && !oom; ++r) {
                            int32_t py0 = r * (int32_t)DL_DETAIL_CONTENT;
                            int32_t ph = MIN((int32_t)DL_DETAIL_CONTENT, fih - py0);
                            double qy = fbSy + ((double)py0 / (double)fih) * fbSh;
                            double qh = ((double)ph / (double)fih) * fbSh;
                            for (int32_t c = fc0; c <= fc1; ++c) {
                                int32_t px0 = c * (int32_t)DL_DETAIL_CONTENT;
                                int32_t pw = MIN((int32_t)DL_DETAIL_CONTENT, fiw - px0);
                                double qx = sx + ((double)px0 / (double)fiw) * sw;
                                double qw = ((double)pw / (double)fiw) * sw;
                                NSString *fbKey = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", fbTag, baseId, sIdx, c, r];
                                DLMetalPoolSlot fbSlot = {0};
                                int32_t fbSlice = [_detailPool lookupKey:fbKey frameSeq:seq outSlot:&fbSlot];
                                if (fbSlice >= 0) {
                                    if (!dlEnsureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(DLGpuTileInstance))) {
                                        oom = YES; break;
                                    }
                                    DLGpuTileInstance ti = {
                                        (float)qx, (float)qy, (float)qw, (float)qh,
                                        fbSlot.uvX, fbSlot.uvY, fbSlot.uvW, fbSlot.uvH,
                                        (float)sx, (float)sy, (float)sw, (float)sh,
                                        screenRadius, (uint32_t)fbSlice, 1.0f, 0.0f
                                    };
                                    _dtInstScratch[dtCount++] = ti;
                                }
                            }
                        }
                    }
                }

                if (!meta || !meta->valid) {
                    frameMisses++;
                    if (detailCanDecode) {
                        [self requestStripDecodeForBaseId:baseId
                                              snapshotKey:item->snapshotKey
                                             explicitPath:explicitStrip
                                             overviewPath:item->overviewPath
                                                 stripIdx:sIdx
                                                     tier:targetTier
                                            visFracBounds:CGRectMake(vx0, vy0, vx1 - vx0, vy1 - vy0)
                                            missingCoords:nil
                                                      now:now];
                    } else {
                        atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
                    }
                    continue;
                }

                int32_t iw = meta->pixelW, ih = meta->pixelH;
                for (int32_t r = r0; r <= r1 && !oom; ++r) {
                    int32_t py0 = r * (int32_t)DL_DETAIL_CONTENT;
                    int32_t ph = MIN((int32_t)DL_DETAIL_CONTENT, ih - py0);
                    double qy = mapSy + ((double)py0 / (double)ih) * mapSh;
                    double qh = ((double)ph / (double)ih) * mapSh;
                    for (int32_t c = c0; c <= c1; ++c) {
                        int32_t px0 = c * (int32_t)DL_DETAIL_CONTENT;
                        int32_t pw = MIN((int32_t)DL_DETAIL_CONTENT, iw - px0);
                        double qx = sx + ((double)px0 / (double)iw) * sw;
                        double qw = ((double)pw / (double)iw) * sw;

                        NSString *stKey = [NSString stringWithFormat:@"%@:%@:%d:%d:%d", targetTag, baseId, sIdx, c, r];
                        DLMetalPoolSlot stSlot = {0};
                        int32_t stSlice = _detailPool ? [_detailPool lookupKey:stKey frameSeq:seq outSlot:&stSlot] : -1;
                        if (stSlice >= 0) {
                            frameHits++;
                            if (!dlEnsureArrayCapacity((void **)&_dtInstScratch, &_dtInstCap, dtCount + 1, sizeof(DLGpuTileInstance))) {
                                oom = YES; break;
                            }
                            DLGpuTileInstance ti = {
                                (float)qx, (float)qy, (float)qw, (float)qh,
                                stSlot.uvX, stSlot.uvY, stSlot.uvW, stSlot.uvH,
                                (float)sx, (float)sy, (float)sw, (float)sh,
                                screenRadius, (uint32_t)stSlice, 1.0f, 0.0f
                            };
                            _dtInstScratch[dtCount++] = ti;
                        } else {
                            frameMisses++;
                        }
                    }
                }
                if (missingCoords.count > 0 && !oom) {
                    if (detailCanDecode) {
                        [self requestStripDecodeForBaseId:baseId
                                              snapshotKey:item->snapshotKey
                                             explicitPath:explicitStrip
                                             overviewPath:item->overviewPath
                                                 stripIdx:sIdx
                                                     tier:targetTier
                                            visFracBounds:CGRectMake(vx0, vy0, vx1 - vx0, vy1 - vy0)
                                            missingCoords:missingCoords
                                                      now:now];
                    } else {
                        atomic_store_explicit(&_deferredUploadRetry, true, memory_order_release);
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
        if (dlEnsureArrayCapacity((void **)&_batchScratch, &_batchCap, batchCount + 1, sizeof(DLDrawBatch))) {
            _batchScratch[batchCount++] = curBatch;
        }
    }

    // Upload CPU instance arrays to triple-buffered shared MTLBuffers
    id<MTLBuffer> frameBuf = [self ensureBufferSlot:_frameBuffers caps:_frameBufCaps ringIdx:_ringIdx neededBytes:frameCount * sizeof(DLGpuFrameInstance)];
    if (frameBuf && frameCount > 0) {
        memcpy(frameBuf.contents, _frameInstScratch, frameCount * sizeof(DLGpuFrameInstance));
    }

    NSUInteger totalTileInst = ovCount + dtCount;
    id<MTLBuffer> tileBuf = [self ensureBufferSlot:_tileBuffers caps:_tileBufCaps ringIdx:_ringIdx neededBytes:totalTileInst * sizeof(DLGpuTileInstance)];
    if (tileBuf && totalTileInst > 0) {
        uint8_t *dst = (uint8_t *)tileBuf.contents;
        if (ovCount > 0) {
            memcpy(dst, _ovInstScratch, ovCount * sizeof(DLGpuTileInstance));
        }
        if (dtCount > 0) {
            memcpy(dst + ovCount * sizeof(DLGpuTileInstance), _dtInstScratch, dtCount * sizeof(DLGpuTileInstance));
        }
    }

    // Encode Render Pass (<= 3 instanced draws when non-overlapping; exact painter-ordered batches on overlap)
    MTLRenderPassDescriptor *rpd = [MTLRenderPassDescriptor renderPassDescriptor];
    rpd.colorAttachments[0].texture = drawable.texture;
    rpd.colorAttachments[0].loadAction = MTLLoadActionClear;
    rpd.colorAttachments[0].storeAction = MTLStoreActionStore;
    float bgR, bgG, bgB, bgA;
    dlUnpackRgbaLinear(_canvasBgRgba, &bgR, &bgG, &bgB, &bgA);
    rpd.colorAttachments[0].clearColor = MTLClearColorMake(bgR, bgG, bgB, 1.0);

    DLGpuUniforms uniforms;
    uniforms.viewportW = (float)vpW;
    uniforms.viewportH = (float)vpH;
    uniforms.backingScale = (float)backingScale;
    uniforms.zoom = (float)z;
    dlUnpackRgbaLinear(_accentRgba, &uniforms.accentR, &uniforms.accentG, &uniforms.accentB, &uniforms.accentA);
    uniforms.timeSec = (float)(now - _startTimeSec);
    uniforms.darkMode = _darkMode ? 1u : 0u;
    uniforms._pad0 = 0.0f;
    uniforms._pad1 = 0.0f;

    id<MTLCommandBuffer> cb = [_commandQueue commandBuffer];
    id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rpd];

    uint64_t drawCalls = 0;
    for (NSUInteger bi = 0; bi < batchCount; ++bi) {
        DLDrawBatch b = _batchScratch[bi];
        if (b.fCount > 0 && frameBuf) {
            [enc setRenderPipelineState:_framePipeline];
            [enc setVertexBytes:&uniforms length:sizeof(uniforms) atIndex:0];
            [enc setVertexBuffer:frameBuf offset:b.fStart * sizeof(DLGpuFrameInstance) atIndex:1];
            [enc setFragmentBytes:&uniforms length:sizeof(uniforms) atIndex:0];
            [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:b.fCount];
            drawCalls++;
        }
        if ((b.ovCount > 0 || b.dtCount > 0) && tileBuf) {
            [enc setRenderPipelineState:_tilePipeline];
            [enc setVertexBytes:&uniforms length:sizeof(uniforms) atIndex:0];
            [enc setFragmentBytes:&uniforms length:sizeof(uniforms) atIndex:0];
            if (b.ovCount > 0 && _overviewPool.texture) {
                [enc setVertexBuffer:tileBuf offset:b.ovStart * sizeof(DLGpuTileInstance) atIndex:1];
                [enc setFragmentTexture:_overviewPool.texture atIndex:0];
                [enc setFragmentSamplerState:_overviewSampler atIndex:0];
                [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:b.ovCount];
                drawCalls++;
            }
            if (b.dtCount > 0 && _detailPool.texture) {
                [enc setVertexBuffer:tileBuf offset:(ovCount + b.dtStart) * sizeof(DLGpuTileInstance) atIndex:1];
                [enc setFragmentTexture:_detailPool.texture atIndex:0];
                [enc setFragmentSamplerState:_detailSampler atIndex:0];
                [enc drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:b.dtCount];
                drawCalls++;
            }
        }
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
    __weak DLMetalCanvasView *weakSelf = self;
    [cb addCompletedHandler:^(id<MTLCommandBuffer> completed) {
        DLMetalCanvasView *s = weakSelf;
        if (!s) return;
        // Advance retired GPU frame sequence atomically so texture pool slots sampled by this frame may now be reused.
        uint64_t prev = atomic_load_explicit(&s->_completedFrameSeq, memory_order_relaxed);
        while (submittedSeq > prev &&
               !atomic_compare_exchange_weak_explicit(&s->_completedFrameSeq, &prev, submittedSeq,
                                                      memory_order_release, memory_order_relaxed)) {
        }
        if (atomic_exchange_explicit(&s->_deferredUploadRetry, false, memory_order_acq_rel)) {
            dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf markDirty]; });
        }
        CFTimeInterval start = completed.GPUStartTime;
        CFTimeInterval end = completed.GPUEndTime;
        if (end > start && start > 0.0) {
            double gpuMs = (end - start) * 1000.0;
            os_unfair_lock_lock(&s->_perfLock);
            s->_perfLastGpuMs = gpuMs;
            s->_perfGpuRing[s->_perfGpuHead] = gpuMs;
            s->_perfGpuHead = (s->_perfGpuHead + 1) % DL_PERF_RING_CAP;
            if (s->_perfGpuCount < DL_PERF_RING_CAP) s->_perfGpuCount++;
            os_unfair_lock_unlock(&s->_perfLock);
        }
    }];

    [drawable addPresentedHandler:^(id<MTLDrawable> presented) {
        DLMetalCanvasView *s = weakSelf;
        if (!s) return;
        double t = (double)presented.presentedTime;
        if (t <= 0.0) t = dlNowSec();
        os_unfair_lock_lock(&s->_perfLock);
        s->_perfFramesPresented++;
        if (s->_perfLastPresentedSec > 0.0 && t > s->_perfLastPresentedSec) {
            double dtMs = (t - s->_perfLastPresentedSec) * 1000.0;
            // Ignore idle pauses (> 250ms) when display link was asleep
            if (dtMs <= 250.0) {
                s->_perfDtRing[s->_perfDtHead] = dtMs;
                s->_perfDtHead = (s->_perfDtHead + 1) % DL_PERF_RING_CAP;
                if (s->_perfDtCount < DL_PERF_RING_CAP) s->_perfDtCount++;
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

    if (hasWorkingAnim) {
        _dirty = YES;
        _idleFrames = 0;
        if (_presentsWithTransaction) {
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
    [self syncFrameLabelLayers];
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
    [self syncFrameLabelLayers];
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

- (void)fillPerfStats:(DLMetalPerfStats *)outStats {
    if (!outStats) return;
    memset(outStats, 0, sizeof(*outStats));
    os_unfair_lock_lock(&_perfLock);
    outStats->frames_presented = _perfFramesPresented;
    outStats->draw_calls = _perfDrawCalls;
    outStats->visible_frames = _perfVisibleFrames;
    outStats->visible_tiles = _perfVisibleTiles;
    outStats->tile_hits = _perfTileHits;
    outStats->tile_misses = _perfTileMisses;
    outStats->vram_bytes = (_overviewPool ? _overviewPool.vramBytes : 0) + (_detailPool ? _detailPool.vramBytes : 0);
    outStats->gpu_ms_last = _perfLastGpuMs;
    outStats->last_presented_sec = _perfLastPresentedSec;
    outStats->active = _active && !_tornDown;
    dlComputePercentiles(_perfGpuRing, _perfGpuCount, &outStats->gpu_ms_p50, &outStats->gpu_ms_p95, NULL);
    dlComputePercentiles(_perfDtRing, _perfDtCount, &outStats->presented_dt_p50_ms, &outStats->presented_dt_p95_ms, &outStats->presented_dt_max_ms);
    os_unfair_lock_unlock(&_perfLock);
}

- (void)teardown {
    if (_tornDown) return;
    _tornDown = YES;
    _active = NO;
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
        DLMetalCanvasView *fallback = nil;
        for (DLMetalCanvasView *v in gLiveMetalViews) {
            if (v && v != self && !v->_tornDown) {
                if (v->_active || !fallback) fallback = v;
                if (v->_active) break;
            }
        }
        gActiveMetalCanvasView = fallback;
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);

    [_overviewPool clearAll];
    [_detailPool clearAll];
    [_pendingDecodes removeAllObjects];
    [_negativeRetryUntil removeAllObjects];
    [_stripMetaCache removeAllObjects];
    [_spatialGrid removeAllObjects];
    [_visibleScratch removeAllObjects];
    _sceneItems = @[];
    _sceneLabels = @[];
    if (_labelHostLayer) {
        [_labelHostLayer removeFromSuperlayer];
        _labelHostLayer = nil;
    }
    [_labelLayers removeAllObjects];
    free(_frameInstScratch); _frameInstScratch = NULL; _frameInstCap = 0;
    free(_ovInstScratch); _ovInstScratch = NULL; _ovInstCap = 0;
    free(_dtInstScratch); _dtInstScratch = NULL; _dtInstCap = 0;
    free(_batchScratch); _batchScratch = NULL; _batchCap = 0;
    free(_batchBoxScratch); _batchBoxScratch = NULL; _batchBoxCap = 0;
    for (int i = 0; i < 3; ++i) {
        _frameBuffers[i] = nil;
        _tileBuffers[i] = nil;
        _frameBufCaps[i] = 0;
        _tileBufCaps[i] = 0;
    }
    _overviewPool = nil;
    _detailPool = nil;
    _framePipeline = nil;
    _tilePipeline = nil;
    _overviewSampler = nil;
    _detailSampler = nil;
    _commandQueue = nil;
    _device = nil;
}

@end

static CVReturn dlCvDisplayLinkCallback(
    CVDisplayLinkRef displayLink,
    const CVTimeStamp *inNow,
    const CVTimeStamp *inOutputTime,
    CVOptionFlags flagsIn,
    CVOptionFlags *flagsOut,
    void *displayLinkContext
) {
    (void)displayLink; (void)inNow; (void)inOutputTime; (void)flagsIn; (void)flagsOut;
    DLMetalCanvasView *view = (__bridge DLMetalCanvasView *)displayLinkContext;
    if (!view) return kCVReturnSuccess;
    if (!atomic_exchange_explicit(&view->_cvTickPending, true, memory_order_acq_rel)) {
        __weak DLMetalCanvasView *weakView = view;
        dispatch_async(dispatch_get_main_queue(), ^{
            [weakView onCvDisplayLinkTick];
        });
    }
    return kCVReturnSuccess;
}

// ============================================================================
// C ABI Entrypoints
// ============================================================================

static inline void dlMetalOnMain(void (^block)(void)) {
    if (NSThread.isMainThread) block();
    else dispatch_async(dispatch_get_main_queue(), block);
}

void *dl_metal_canvas_create(void) {
    __block DLMetalCanvasView *view = nil;
    if (NSThread.isMainThread) {
        view = [[DLMetalCanvasView alloc] initWithFrame:NSMakeRect(0.0, 0.0, 1.0, 1.0)];
    } else {
        dispatch_sync(dispatch_get_main_queue(), ^{
            view = [[DLMetalCanvasView alloc] initWithFrame:NSMakeRect(0.0, 0.0, 1.0, 1.0)];
        });
    }
    return (__bridge_retained void *)view;
}

void *dl_metal_canvas_create_anchor(void) {
    __block NSView *anchor = nil;
    void (^make)(void) = ^{
        anchor = [[NSView alloc] initWithFrame:NSZeroRect];
        anchor.hidden = YES;
    };
    if (NSThread.isMainThread) make();
    else dispatch_sync(dispatch_get_main_queue(), make);
    return (__bridge_retained void *)anchor;
}

void dl_metal_canvas_attach_host(void *view, const char *host_test_id_utf8) {
    if (!view || !host_test_id_utf8 || !host_test_id_utf8[0]) return;
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    NSString *hostId = @(host_test_id_utf8);
    dlMetalOnMain(^{
        [v attachToHostTestId:hostId retry:45];
    });
}

void dl_metal_canvas_set_camera(
    void *view,
    double pan_x,
    double pan_y,
    double zoom,
    double world_origin_x,
    double world_origin_y
) {
    if (!view) return;
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    DLMetalCamera cam = {pan_x, pan_y, zoom, world_origin_x, world_origin_y};
    if (NSThread.isMainThread) {
        [v setCamera:cam];
    } else {
        __weak DLMetalCanvasView *weakV = v;
        dispatch_async(dispatch_get_main_queue(), ^{ [weakV setCamera:cam]; });
    }
}

void dl_metal_canvas_set_scene_json(
    void *view,
    const char *json_utf8,
    const char *cache_root_utf8,
    const char *slug_utf8
) {
    if (!view) return;
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    NSString *json = json_utf8 ? @(json_utf8) : @"";
    NSString *cacheRoot = cache_root_utf8 ? @(cache_root_utf8) : @"";
    NSString *slug = slug_utf8 ? @(slug_utf8) : @"";
    dlMetalOnMain(^{
        [v setSceneJson:json cacheRoot:cacheRoot slug:slug];
    });
}

void dl_metal_canvas_set_theme(
    void *view,
    bool dark_mode,
    uint32_t canvas_bg_rgba,
    uint32_t card_bg_rgba,
    uint32_t border_rgba,
    uint32_t accent_rgba
) {
    if (!view) return;
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    dlMetalOnMain(^{
        [v setDarkMode:(dark_mode ? YES : NO)
              canvasBg:canvas_bg_rgba
                cardBg:card_bg_rgba
                border:border_rgba
                accent:accent_rgba];
    });
}

void dl_metal_canvas_set_active(void *view, bool active) {
    if (!view) return;
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    dlMetalOnMain(^{
        [v setCanvasActive:(active ? YES : NO)];
    });
}

void dl_metal_canvas_invalidate_key(void *view, const char *snapshot_key_utf8) {
    if (!view) return;
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    NSString *key = snapshot_key_utf8 ? @(snapshot_key_utf8) : @"";
    dlMetalOnMain(^{
        [v invalidateSnapshotKey:key];
    });
}

void dl_metal_canvas_get_perf_stats(void *view, DLMetalPerfStats *out_stats) {
    if (!out_stats) return;
    if (!view) {
        memset(out_stats, 0, sizeof(*out_stats));
        return;
    }
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    [v fillPerfStats:out_stats];
}

void dl_metal_canvas_destroy(void *view) {
    if (!view) return;
    // Transfer ownership of the +1 retain from dl_metal_canvas_create
    DLMetalCanvasView *v = (__bridge_transfer DLMetalCanvasView *)view;
    if (NSThread.isMainThread) {
        [v teardown];
    } else {
        dispatch_async(dispatch_get_main_queue(), ^{
            [v teardown];
        });
    }
}

void *dl_metal_canvas_active_view(void) {
    os_unfair_lock_lock(&gActiveMetalViewLock);
    DLMetalCanvasView *v = gActiveMetalCanvasView;
    if ((!v || ![v isLiveActive]) && gLiveMetalViews) {
        v = nil;
        for (DLMetalCanvasView *cand in gLiveMetalViews) {
            if (cand && [cand isLiveActive]) {
                v = cand;
                gActiveMetalCanvasView = cand;
                break;
            }
        }
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);
    return (__bridge void *)v;
}

void dl_metal_canvas_invalidate_active_key(const char *snapshot_key_utf8) {
    NSArray<DLMetalCanvasView *> *views = nil;
    os_unfair_lock_lock(&gActiveMetalViewLock);
    if (gLiveMetalViews) {
        views = gLiveMetalViews.allObjects;
    } else if (gActiveMetalCanvasView) {
        views = @[gActiveMetalCanvasView];
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);
    if (!views.count) return;
    NSString *key = snapshot_key_utf8 ? @(snapshot_key_utf8) : @"";
    dlMetalOnMain(^{
        for (DLMetalCanvasView *v in views) {
            [v invalidateSnapshotKey:key];
        }
    });
}

void dl_metal_canvas_notify_active_key(const char *snapshot_key_utf8) {
    NSArray<DLMetalCanvasView *> *views = nil;
    os_unfair_lock_lock(&gActiveMetalViewLock);
    if (gLiveMetalViews) {
        views = gLiveMetalViews.allObjects;
    } else if (gActiveMetalCanvasView) {
        views = @[gActiveMetalCanvasView];
    }
    os_unfair_lock_unlock(&gActiveMetalViewLock);
    if (!views.count) return;
    NSString *key = snapshot_key_utf8 ? @(snapshot_key_utf8) : @"";
    dlMetalOnMain(^{
        for (DLMetalCanvasView *v in views) {
            [v notifySnapshotAvailable:key];
        }
    });
}

void dl_metal_canvas_reset_perf_window(void *view) {
    if (!view) return;
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    [v resetPerfWindow];
}

void dl_metal_canvas_set_presents_with_transaction(void *view, bool enabled) {
    if (!view) return;
    DLMetalCanvasView *v = (__bridge DLMetalCanvasView *)view;
    dlMetalOnMain(^{
        [v setPresentsWithTransactionEnabled:(enabled ? YES : NO)];
    });
}
