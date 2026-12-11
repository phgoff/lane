#import "overview_atlas.h"
#import <Foundation/Foundation.h>
#import <compression.h>
#import <errno.h>
#import <fcntl.h>
#import <math.h>
#import <pthread.h>
#import <stdlib.h>
#import <string.h>
#import <sys/file.h>
#import <sys/mman.h>
#import <sys/stat.h>
#import <unistd.h>

static const off_t OVERVIEW_ATLAS_MAX_APPEND_BYTES = 256LL * 1024LL * 1024LL;
static const off_t OVERVIEW_ATLAS_MAX_MAP_BYTES    = 320LL * 1024LL * 1024LL;

static CGColorSpaceRef atlasSrgbColorSpace(void) {
    static CGColorSpaceRef cs = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    });
    return cs;
}

static dispatch_queue_t atlasWriteQueue(void) {
    static dispatch_queue_t q = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(
            DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0
        );
        q = dispatch_queue_create("lane.overview.atlas.write", attr);
    });
    return q;
}

static pthread_mutex_t gAtlasWriteMutex = PTHREAD_MUTEX_INITIALIZER;
static NSMutableDictionary<NSString *, NSMutableSet<NSString *> *> *gWrittenAtlasKeys = nil;

static BOOL readAllBytesFromZero(int fd, uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t r = pread(fd, buf + off, len - off, (off_t)off);
        if (r < 0) {
            if (errno == EINTR) continue;
            return NO;
        }
        if (r == 0) return NO;
        off += (size_t)r;
    }
    return YES;
}

static BOOL isSafeAtlasSlug(const char *slug) {
    if (!slug || !slug[0]) return NO;
    size_t len = strlen(slug);
    if (len > 255) return NO;
    if (strcmp(slug, ".") == 0 || strcmp(slug, "..") == 0) return NO;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)slug[i];
        if (c < 0x20 || c == '/' || c == '\\' || c == ':' || c == '%') return NO;
    }
    return YES;
}

static BOOL buildAtlasPath(const char *cache_root_utf8, const char *slug_utf8, char *outBuf, size_t outCap) {
    if (!cache_root_utf8 || !cache_root_utf8[0] || !isSafeAtlasSlug(slug_utf8) || !outBuf || outCap < 32) {
        return NO;
    }
    int n = snprintf(outBuf, outCap, "%s/thumbs/%s/overview.latlas", cache_root_utf8, slug_utf8);
    return (n > 0 && (size_t)n < outCap);
}

static BOOL buildAtlasDirPath(const char *cache_root_utf8, const char *slug_utf8, char *outBuf, size_t outCap) {
    if (!cache_root_utf8 || !cache_root_utf8[0] || !isSafeAtlasSlug(slug_utf8) || !outBuf || outCap < 32) {
        return NO;
    }
    int n = snprintf(outBuf, outCap, "%s/thumbs/%s", cache_root_utf8, slug_utf8);
    return (n > 0 && (size_t)n < outCap);
}

static BOOL writeAllBytes(int fd, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t w = write(fd, buf + off, len - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            return NO;
        }
        if (w == 0) return NO;
        off += (size_t)w;
    }
    return YES;
}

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
) {
    if (!image || !out_bgra || slot_size < 4) return false;
    size_t iw = CGImageGetWidth(image);
    size_t ih = CGImageGetHeight(image);
    if (iw == 0 || ih == 0) return false;
    if (out_src_w) *out_src_w = (int32_t)iw;
    if (out_src_h) *out_src_h = (int32_t)ih;

    uint32_t maxDimInt = slot_size - 1;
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

    size_t bytesPerRow = (size_t)slot_size * 4;
    memset(out_bgra, 0, bytesPerRow * (size_t)slot_size);

    CGContextRef ctx = CGBitmapContextCreate(
        out_bgra,
        slot_size,
        slot_size,
        8,
        bytesPerRow,
        atlasSrgbColorSpace(),
        kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst
    );
    if (!ctx) return false;

    CGContextSetInterpolationQuality(ctx, exactCopy ? kCGInterpolationNone : kCGInterpolationHigh);
    CGContextDrawImage(ctx, CGRectMake(0.0, (CGFloat)(slot_size - dstH), (CGFloat)dstW, (CGFloat)dstH), image);
    CGContextRelease(ctx);

    uint32_t *px = (uint32_t *)out_bgra;
    if (dstW < slot_size) {
        for (uint32_t y = 0; y < dstH; ++y) {
            uint32_t *row = px + (size_t)y * slot_size;
            uint32_t edge = row[dstW - 1];
            for (uint32_t x = dstW; x < slot_size; ++x) {
                row[x] = edge;
            }
        }
    }
    if (dstH < slot_size) {
        const uint32_t *lastRow = px + (size_t)(dstH - 1) * slot_size;
        for (uint32_t y = dstH; y < slot_size; ++y) {
            memcpy(px + (size_t)y * slot_size, lastRow, (size_t)slot_size * sizeof(uint32_t));
        }
    }

    float inv = 1.0f / (float)slot_size;
    if (out_uv_x) *out_uv_x = 0.0f;
    if (out_uv_y) *out_uv_y = 0.0f;
    if (out_uv_w) *out_uv_w = (float)dstW * inv;
    if (out_uv_h) *out_uv_h = (float)dstH * inv;
    return true;
}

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
) {
    if (!cache_root_utf8 || !slug_utf8 || !snapshot_key_utf8 || !bgra_bytes) return;
    if (bgra_len != OVERVIEW_ATLAS_RAW_BYTES) return;
    size_t keyLen = strlen(snapshot_key_utf8);
    if (keyLen == 0 || keyLen > 255) return;

    char dirPath[2048];
    char filePath[2048];
    if (!buildAtlasDirPath(cache_root_utf8, slug_utf8, dirPath, sizeof(dirPath))) return;
    if (!buildAtlasPath(cache_root_utf8, slug_utf8, filePath, sizeof(filePath))) return;

    // Compress off-lock using macOS hardware/SIMD LZ4 (libcompression).
    size_t compCap = OVERVIEW_ATLAS_RAW_BYTES + 256;
    uint8_t *compBuf = (uint8_t *)malloc(compCap);
    if (!compBuf) return;

    size_t compLen = compression_encode_buffer(
        compBuf,
        compCap,
        bgra_bytes,
        OVERVIEW_ATLAS_RAW_BYTES,
        NULL,
        COMPRESSION_LZ4
    );

    uint32_t codec = OVERVIEW_ATLAS_CODEC_RAW;
    const uint8_t *payloadPtr = bgra_bytes;
    uint32_t payloadLen = OVERVIEW_ATLAS_RAW_BYTES;
    if (compLen > 0 && compLen < OVERVIEW_ATLAS_RAW_BYTES) {
        codec = OVERVIEW_ATLAS_CODEC_LZ4;
        payloadPtr = compBuf;
        payloadLen = (uint32_t)compLen;
    }

    size_t totalRecordBytes = sizeof(OverviewAtlasRecordHeader) + keyLen + (size_t)payloadLen;
    uint8_t *recBuf = (uint8_t *)malloc(totalRecordBytes);
    if (!recBuf) {
        free(compBuf);
        return;
    }

    OverviewAtlasRecordHeader hdr;
    hdr.rec_magic = OVERVIEW_ATLAS_REC_MAGIC;
    hdr.codec = codec;
    hdr.raw_len = OVERVIEW_ATLAS_RAW_BYTES;
    hdr.payload_len = payloadLen;
    hdr.key_len = (uint16_t)keyLen;
    hdr.reserved = 0;
    hdr.uv_x = uv_x;
    hdr.uv_y = uv_y;
    hdr.uv_w = uv_w;
    hdr.uv_h = uv_h;
    hdr.src_w = src_w;
    hdr.src_h = src_h;

    memcpy(recBuf, &hdr, sizeof(hdr));
    memcpy(recBuf + sizeof(hdr), snapshot_key_utf8, keyLen);
    memcpy(recBuf + sizeof(hdr) + keyLen, payloadPtr, payloadLen);
    free(compBuf);

    // Ensure target directory exists before opening atlas file.
    @autoreleasepool {
        [NSFileManager.defaultManager createDirectoryAtPath:@(dirPath)
                                withIntermediateDirectories:YES
                                                 attributes:nil
                                                      error:nil];
    }

    pthread_mutex_lock(&gAtlasWriteMutex);
    @autoreleasepool {
        if (!gWrittenAtlasKeys) {
            gWrittenAtlasKeys = [NSMutableDictionary dictionaryWithCapacity:8];
        }
        NSString *pathKey = @(filePath);
        NSString *snapKey = @(snapshot_key_utf8);
        int fd = open(filePath, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0644);
        if (fd >= 0) {
            if (flock(fd, LOCK_EX) == 0) {
                struct stat st;
                if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size < OVERVIEW_ATLAS_MAX_APPEND_BYTES) {
                    off_t preSize = st.st_size;
                    if (preSize == 0) {
                        [gWrittenAtlasKeys removeObjectForKey:pathKey];
                    }
                    NSMutableSet<NSString *> *seen = gWrittenAtlasKeys[pathKey];
                    BOOL alreadyWritten = (preSize > 0 && seen && [seen containsObject:snapKey]);
                    if (!alreadyWritten) {
                        BOOL needHeader = (preSize == 0);
                        if (preSize > 0) {
                            if (preSize < (off_t)sizeof(OverviewAtlasHeader)) {
                                if (ftruncate(fd, 0) == 0) {
                                    preSize = 0;
                                    needHeader = YES;
                                    [gWrittenAtlasKeys removeObjectForKey:pathKey];
                                }
                            } else {
                                OverviewAtlasHeader existing;
                                ssize_t r = pread(fd, &existing, sizeof(existing), 0);
                                if (r != (ssize_t)sizeof(existing) ||
                                    existing.magic != OVERVIEW_ATLAS_MAGIC ||
                                    existing.version != OVERVIEW_ATLAS_VERSION ||
                                    existing.tex_size != OVERVIEW_ATLAS_TEX_SIZE) {
                                    if (ftruncate(fd, 0) == 0) {
                                        preSize = 0;
                                        needHeader = YES;
                                        [gWrittenAtlasKeys removeObjectForKey:pathKey];
                                    }
                                }
                            }
                        }

                        BOOL wrote = NO;
                        if (needHeader) {
                            size_t combinedLen = sizeof(OverviewAtlasHeader) + totalRecordBytes;
                            uint8_t *combined = (uint8_t *)malloc(combinedLen);
                            if (combined) {
                                OverviewAtlasHeader fhdr;
                                fhdr.magic = OVERVIEW_ATLAS_MAGIC;
                                fhdr.version = OVERVIEW_ATLAS_VERSION;
                                fhdr.tex_size = OVERVIEW_ATLAS_TEX_SIZE;
                                fhdr.reserved = 0;
                                memcpy(combined, &fhdr, sizeof(fhdr));
                                memcpy(combined + sizeof(fhdr), recBuf, totalRecordBytes);
                                if (lseek(fd, 0, SEEK_SET) == 0 && writeAllBytes(fd, combined, combinedLen)) {
                                    wrote = YES;
                                } else {
                                    (void)ftruncate(fd, 0);
                                }
                                free(combined);
                            }
                        } else {
                            off_t endPos = lseek(fd, 0, SEEK_END);
                            if (endPos >= (off_t)sizeof(OverviewAtlasHeader)) {
                                if (writeAllBytes(fd, recBuf, totalRecordBytes)) {
                                    wrote = YES;
                                } else {
                                    (void)ftruncate(fd, preSize);
                                }
                            }
                        }

                        if (wrote) {
                            if (gWrittenAtlasKeys.count >= 64 && !gWrittenAtlasKeys[pathKey]) {
                                [gWrittenAtlasKeys removeAllObjects];
                            }
                            NSMutableSet<NSString *> *set = gWrittenAtlasKeys[pathKey];
                            if (!set) {
                                set = [NSMutableSet setWithCapacity:64];
                                gWrittenAtlasKeys[pathKey] = set;
                            }
                            if (set.count < 65536) {
                                [set addObject:snapKey];
                            }
                        }
                    }
                }
                flock(fd, LOCK_UN);
            }
            close(fd);
        }
    }
    pthread_mutex_unlock(&gAtlasWriteMutex);
    free(recBuf);
}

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
) {
    if (!cache_root_utf8 || !slug_utf8 || !snapshot_key_utf8 || !bgra_bytes || bgra_len != OVERVIEW_ATLAS_RAW_BYTES) {
        return;
    }
    NSString *root = @(cache_root_utf8);
    NSString *slug = @(slug_utf8);
    NSString *key = @(snapshot_key_utf8);
    NSData *copyData = [NSData dataWithBytes:bgra_bytes length:bgra_len];
    if (!copyData) return;
    dispatch_async(atlasWriteQueue(), ^{
        @autoreleasepool {
            overview_atlas_append_bgra(
                root.UTF8String,
                slug.UTF8String,
                key.UTF8String,
                (const uint8_t *)copyData.bytes,
                copyData.length,
                uv_x, uv_y, uv_w, uv_h,
                src_w, src_h
            );
        }
    });
}

void overview_atlas_append_cgimage_sync(
    const char *cache_root_utf8,
    const char *slug_utf8,
    const char *snapshot_key_utf8,
    CGImageRef image
) {
    if (!cache_root_utf8 || !slug_utf8 || !snapshot_key_utf8 || !image) return;
    uint8_t *bgra = (uint8_t *)malloc(OVERVIEW_ATLAS_RAW_BYTES);
    if (!bgra) return;
    float uvX = 0.0f, uvY = 0.0f, uvW = 1.0f, uvH = 1.0f;
    int32_t sw = 0, sh = 0;
    if (overview_atlas_rasterize_cgimage(
            image, OVERVIEW_ATLAS_TEX_SIZE, bgra, &uvX, &uvY, &uvW, &uvH, &sw, &sh)) {
        overview_atlas_append_bgra(
            cache_root_utf8,
            slug_utf8,
            snapshot_key_utf8,
            bgra,
            OVERVIEW_ATLAS_RAW_BYTES,
            uvX, uvY, uvW, uvH,
            sw, sh
        );
    }
    free(bgra);
}

void *overview_atlas_mmap_open(
    const char *cache_root_utf8,
    const char *slug_utf8,
    size_t *out_size
) {
    if (out_size) *out_size = 0;
    char filePath[2048];
    if (!buildAtlasPath(cache_root_utf8, slug_utf8, filePath, sizeof(filePath))) return NULL;

    void *mapped = NULL;
    size_t sz = 0;
    pthread_mutex_lock(&gAtlasWriteMutex);
    int fd = open(filePath, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd >= 0) {
        if (flock(fd, LOCK_SH) == 0) {
            struct stat st;
            if (fstat(fd, &st) == 0 &&
                S_ISREG(st.st_mode) &&
                st.st_size >= (off_t)sizeof(OverviewAtlasHeader) &&
                st.st_size <= OVERVIEW_ATLAS_MAX_MAP_BYTES) {
                sz = (size_t)st.st_size;
                // Copy into a private anonymous mapping under LOCK_SH so concurrent appends or
                // cache eviction/truncation can never raise SIGBUS or expose partial records.
                void *buf = mmap(NULL, sz, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
                if (buf != MAP_FAILED && buf) {
                    if (readAllBytesFromZero(fd, (uint8_t *)buf, sz)) {
                        mapped = buf;
                    } else {
                        munmap(buf, sz);
                    }
                }
            }
            flock(fd, LOCK_UN);
        }
        close(fd);
    }
    pthread_mutex_unlock(&gAtlasWriteMutex);

    if (!mapped) return NULL;
    OverviewAtlasHeader hdr;
    memcpy(&hdr, mapped, sizeof(hdr));
    if (hdr.magic != OVERVIEW_ATLAS_MAGIC ||
        hdr.version != OVERVIEW_ATLAS_VERSION ||
        hdr.tex_size != OVERVIEW_ATLAS_TEX_SIZE) {
        munmap(mapped, sz);
        return NULL;
    }

    (void)mprotect(mapped, sz, PROT_READ);
    (void)madvise(mapped, sz, MADV_SEQUENTIAL);
    if (out_size) *out_size = sz;
    return mapped;
}

void overview_atlas_mmap_close(void *base, size_t size) {
    if (base && size > 0) {
        munmap(base, size);
    }
}

void overview_atlas_truncate_corrupt_tail(
    const char *cache_root_utf8,
    const char *slug_utf8,
    size_t valid_bytes
) {
    char filePath[2048];
    if (!buildAtlasPath(cache_root_utf8, slug_utf8, filePath, sizeof(filePath))) return;
    if (valid_bytes < sizeof(OverviewAtlasHeader)) valid_bytes = 0;

    pthread_mutex_lock(&gAtlasWriteMutex);
    int fd = open(filePath, O_RDWR | O_CLOEXEC | O_NOFOLLOW);
    if (fd >= 0) {
        if (flock(fd, LOCK_EX) == 0) {
            struct stat st;
            if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > (off_t)valid_bytes) {
                (void)ftruncate(fd, (off_t)valid_bytes);
                @autoreleasepool {
                    [gWrittenAtlasKeys removeObjectForKey:@(filePath)];
                }
            }
            flock(fd, LOCK_UN);
        }
        close(fd);
    }
    pthread_mutex_unlock(&gAtlasWriteMutex);
}

bool overview_atlas_decompress_record(
    uint32_t codec,
    const uint8_t *payload,
    uint32_t payload_len,
    uint8_t *out_bgra,
    uint32_t raw_len
) {
    if (!payload || !out_bgra || raw_len != OVERVIEW_ATLAS_RAW_BYTES) return false;
    if (codec == OVERVIEW_ATLAS_CODEC_RAW) {
        if (payload_len != raw_len) return false;
        memcpy(out_bgra, payload, raw_len);
        return true;
    }
    if (codec == OVERVIEW_ATLAS_CODEC_LZ4) {
        size_t decoded = compression_decode_buffer(
            out_bgra,
            raw_len,
            payload,
            payload_len,
            NULL,
            COMPRESSION_LZ4
        );
        return decoded == raw_len;
    }
    return false;
}
