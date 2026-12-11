#pragma once

#include <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    OVERVIEW_ATLAS_MAGIC     = 0x4154414Cu, // 'LATA'
    OVERVIEW_ATLAS_VERSION   = 1u,
    OVERVIEW_ATLAS_TEX_SIZE  = 128u,
    OVERVIEW_ATLAS_RAW_BYTES = 128u * 128u * 4u,
    OVERVIEW_ATLAS_REC_MAGIC = 0x52454331u, // '1CER'
    OVERVIEW_ATLAS_CODEC_RAW = 0u,
    OVERVIEW_ATLAS_CODEC_LZ4 = 1u,
};

typedef struct __attribute__((packed)) OverviewAtlasHeader {
    uint32_t magic;
    uint32_t version;
    uint32_t tex_size;
    uint32_t reserved;
} OverviewAtlasHeader;

typedef struct __attribute__((packed)) OverviewAtlasRecordHeader {
    uint32_t rec_magic;
    uint32_t codec;
    uint32_t raw_len;
    uint32_t payload_len;
    uint16_t key_len;
    uint16_t reserved;
    float uv_x;
    float uv_y;
    float uv_w;
    float uv_h;
    int32_t src_w;
    int32_t src_h;
} OverviewAtlasRecordHeader;

// Rasterizes a CGImageRef into a square slot (BGRA8 premultiplied sRGB) with full edge-texel
// padding matching MetalCanvasView's overview pool layout.
bool overview_atlas_rasterize_cgimage(
    CGImageRef image,
    uint32_t slot_size,
    uint8_t *out_bgra,
    float *out_uv_x,
    float *out_uv_y,
    float *out_uv_w,
    float *out_uv_h,
    int32_t *out_src_w,
    int32_t *out_src_h
);

// Appends a 128x128 BGRA8 tile record (LZ4-compressed) atomically to
// `<cache_root>/thumbs/<slug>/overview.latlas`.
void overview_atlas_append_bgra(
    const char *cache_root_utf8,
    const char *slug_utf8,
    const char *snapshot_key_utf8,
    const uint8_t *bgra_bytes,
    size_t bgra_len,
    float uv_x,
    float uv_y,
    float uv_w,
    float uv_h,
    int32_t src_w,
    int32_t src_h
);

// Enqueues an asynchronous append of a 128x128 BGRA8 tile (copies bytes).
void overview_atlas_append_bgra_async(
    const char *cache_root_utf8,
    const char *slug_utf8,
    const char *snapshot_key_utf8,
    const uint8_t *bgra_bytes,
    size_t bgra_len,
    float uv_x,
    float uv_y,
    float uv_w,
    float uv_h,
    int32_t src_w,
    int32_t src_h
);

// Rasterizes CGImageRef to 128x128 BGRA8 and appends synchronously (for capture worker threads).
void overview_atlas_append_cgimage_sync(
    const char *cache_root_utf8,
    const char *slug_utf8,
    const char *snapshot_key_utf8,
    CGImageRef image
);

// Maps `<cache_root>/thumbs/<slug>/overview.latlas` read-only for zero-copy bulk preload.
void *overview_atlas_mmap_open(
    const char *cache_root_utf8,
    const char *slug_utf8,
    size_t *out_size
);

void overview_atlas_mmap_close(void *base, size_t size);

// Truncates a corrupt/partial tail beyond `valid_bytes` under the writer lock.
void overview_atlas_truncate_corrupt_tail(
    const char *cache_root_utf8,
    const char *slug_utf8,
    size_t valid_bytes
);

// Decompresses a record payload into `out_bgra` (must be >= `raw_len` bytes).
bool overview_atlas_decompress_record(
    uint32_t codec,
    const uint8_t *payload,
    uint32_t payload_len,
    uint8_t *out_bgra,
    uint32_t raw_len
);

#ifdef __cplusplus
}
#endif
