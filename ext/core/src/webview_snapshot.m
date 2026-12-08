#import <AVFoundation/AVFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <ImageIO/ImageIO.h>
#import <math.h>
#import <stdatomic.h>
#import <stdbool.h>
#import "canvas_metal.h"
#import "dl_native_common.h"

static const int DL_TILE_HEIGHT = 720;

// Weak capture-pause coordination: if Rust defines a strong `dl_is_capture_paused`, the
// linker automatically overrides this weak symbol; otherwise Rust can call `dl_set_capture_paused`.
static atomic_bool gDlCapturePaused = false;

__attribute__((weak))
void dl_set_capture_paused(bool paused) {
    atomic_store_explicit(&gDlCapturePaused, paused, memory_order_release);
}

__attribute__((weak))
bool dl_is_capture_paused(void) {
    return atomic_load_explicit(&gDlCapturePaused, memory_order_acquire);
}

static NSScreen *dlPreferredRetinaScreen(void) {
    NSScreen *best = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    for (NSScreen *s in NSScreen.screens) if (!best || s.backingScaleFactor > best.backingScaleFactor) best = s;
    return best;
}

static CGImageRef dlBestCGImage(NSImage *image) {
    if (!image) return NULL;
    NSBitmapImageRep *best = nil;
    NSInteger bestPx = 0, maxW = 0, maxH = 0;
    for (NSImageRep *rep in image.representations) {
        maxW = MAX(maxW, rep.pixelsWide); maxH = MAX(maxH, rep.pixelsHigh);
        if ([rep isKindOfClass:NSBitmapImageRep.class]) {
            NSBitmapImageRep *bmp = (NSBitmapImageRep *)rep;
            NSInteger px = bmp.pixelsWide * bmp.pixelsHigh;
            if (px > bestPx && bmp.CGImage) { bestPx = px; best = bmp; }
        }
    }
    if (best) return best.CGImage;
    if (maxW > 0 && maxH > 0) {
        NSRect full = NSMakeRect(0.0, 0.0, (CGFloat)maxW, (CGFloat)maxH);
        CGImageRef cg = [image CGImageForProposedRect:&full context:nil hints:nil];
        if (cg) return cg;
    }
    return [image CGImageForProposedRect:NULL context:nil hints:nil];
}

static NSData *dlEncodeCGImage(CGImageRef cgImage, CFStringRef utType, CGFloat quality) {
    if (!cgImage) return nil;
    CFStringRef targetType = utType ?: CFSTR("public.png");
    NSMutableData *out = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)out, targetType, 1, NULL);
    if (dest) {
        NSDictionary *props = CFEqual(targetType, CFSTR("public.jpeg"))
            ? @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(quality)}
            : @{(__bridge NSString *)kCGImagePropertyPNGDictionary: @{
                  (__bridge NSString *)kCGImagePropertyPNGCompressionFilter: @(IMAGEIO_PNG_FILTER_SUB),
              }};
        CGImageDestinationAddImage(dest, cgImage, (__bridge CFDictionaryRef)props);
        BOOL ok = CGImageDestinationFinalize(dest);
        CFRelease(dest);
        if (ok && out.length > 0) return out;
    }
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:cgImage];
    if (CFEqual(targetType, CFSTR("public.jpeg"))) {
        NSData *encoded = [bitmap representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor: @(quality)}];
        if (encoded.length) return encoded;
    }
    return [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

static CGImageRef dlDownscaleOverviewIfNeeded(CGImageRef src, int cssW, int cssH) {
    if (!src) return NULL;
    size_t sw = CGImageGetWidth(src), sh = CGImageGetHeight(src);
    if (sw == 0 || sh == 0) return NULL;
    CGFloat maxW = 1440.0, maxH = 2560.0;
    CGFloat targetScale = MIN(2.0, MIN(maxW / MAX(1.0, (CGFloat)cssW), MIN(maxH / MAX(1.0, (CGFloat)cssH), sqrt(2000000.0 / MAX(1.0, (CGFloat)cssW * (CGFloat)cssH)))));
    size_t dstW = (size_t)MAX(1.0, round((CGFloat)cssW * targetScale));
    size_t dstH = (size_t)MAX(1.0, round((CGFloat)cssH * targetScale));
    if (sw <= dstW && sh <= dstH) return CGImageRetain(src);
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef ctx = CGBitmapContextCreate(NULL, dstW, dstH, 8, dstW * 4, cs,
                                             kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst);
    CGColorSpaceRelease(cs);
    if (!ctx) return CGImageRetain(src);
    CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
    CGContextDrawImage(ctx, CGRectMake(0.0, 0.0, (CGFloat)dstW, (CGFloat)dstH), src);
    CGImageRef scaled = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    return scaled ?: CGImageRetain(src);
}

@interface DLOffscreenWindow : NSWindow
@end
@implementation DLOffscreenWindow
- (NSRect)constrainFrameRect:(NSRect)frameRect toScreen:(NSScreen *)screen { (void)screen; return frameRect; }
@end

@interface DLOffscreenCaptureHost : NSObject <WKNavigationDelegate>
@property (nonatomic, strong) DLOffscreenWindow *window;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, assign) BOOL busy;
@end

static const NSUInteger DL_MAX_OFFSCREEN_HOSTS = 3;

@implementation DLOffscreenCaptureHost {
    void (^_pendingFinish)(BOOL ok);
    WKNavigation *_activeNav;
    NSUInteger _teardownGen;
}

+ (NSMutableArray<DLOffscreenCaptureHost *> *)pool {
    static NSMutableArray<DLOffscreenCaptureHost *> *hosts = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ hosts = [NSMutableArray arrayWithCapacity:DL_MAX_OFFSCREEN_HOSTS]; });
    return hosts;
}

+ (DLOffscreenCaptureHost *)acquireHost {
    NSMutableArray<DLOffscreenCaptureHost *> *hosts = [self pool];
    for (DLOffscreenCaptureHost *h in hosts) {
        if (!h.busy) {
            h.busy = YES;
            return h;
        }
    }
    if (hosts.count < DL_MAX_OFFSCREEN_HOSTS) {
        DLOffscreenCaptureHost *h = [DLOffscreenCaptureHost new];
        h.busy = YES;
        [hosts addObject:h];
        return h;
    }
    return nil;
}

- (void)releaseAndScheduleIdleTeardown {
    self.busy = NO;
    [self scheduleIdleTeardown];
}

- (void)scheduleIdleTeardownAfter:(double)delaySec {
    NSUInteger gen = ++_teardownGen;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delaySec * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (self->_teardownGen == gen && !self.busy && self->_pendingFinish == nil) [self teardown];
    });
}

- (void)scheduleIdleTeardown {
    [self scheduleIdleTeardownAfter:4.5];
}

- (void)teardown {
    if (self.webView) {
        self.webView.navigationDelegate = nil;
        [self.webView stopLoading];
        [self.webView loadHTMLString:@"" baseURL:nil];
        self.webView = nil;
    }
    if (self.window) { self.window.contentView = nil; [self.window orderOut:nil]; self.window = nil; }
}

- (void)ensureWebViewForSize:(NSSize)size {
    _teardownGen++;
    NSScreen *screen = dlPreferredRetinaScreen();
    NSPoint origin = screen ? screen.frame.origin : NSZeroPoint;
    CGFloat w = MAX(1.0, size.width), h = MAX(1.0, size.height);
    if (!self.window) {
        DLOffscreenWindow *win = [[DLOffscreenWindow alloc] initWithContentRect:NSMakeRect(0.0, 0.0, w, h)
                                                                      styleMask:NSWindowStyleMaskBorderless
                                                                        backing:NSBackingStoreBuffered defer:NO screen:screen];
        win.alphaValue = 0.0; win.opaque = NO; win.hasShadow = NO; win.ignoresMouseEvents = YES; win.releasedWhenClosed = NO;
        win.collectionBehavior = NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorTransient | NSWindowCollectionBehaviorStationary;
        [win orderBack:nil];
        WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
        static WKWebsiteDataStore *sSharedOffscreenStore = nil;
        static dispatch_once_t sStoreOnce;
        dispatch_once(&sStoreOnce, ^{ sSharedOffscreenStore = [WKWebsiteDataStore nonPersistentDataStore]; });
        cfg.websiteDataStore = sSharedOffscreenStore;
        WKWebView *web = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, w, h) configuration:cfg];
        web.navigationDelegate = self;
        win.contentView = web;
        self.window = win; self.webView = web;
    } else {
        [self.window setFrame:NSMakeRect(origin.x, origin.y, w, h) display:NO];
        self.webView.frame = NSMakeRect(0, 0, w, h);
    }
}

- (void)finishNavigation:(BOOL)ok {
    _activeNav = nil;
    void (^cb)(BOOL) = _pendingFinish;
    _pendingFinish = nil;
    if (cb) cb(ok);
}

- (void)loadURL:(NSURL *)url size:(NSSize)size completion:(void (^)(BOOL ok))completion {
    _teardownGen++;
    [self finishNavigation:NO];
    [self ensureWebViewForSize:size];
    [self.webView stopLoading];
    _pendingFinish = [completion copy];
    _activeNav = [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
}

- (void)webView:(WKWebView *)w didFinishNavigation:(WKNavigation *)n {
    (void)w;
    if (!_activeNav || n != _activeNav) return;
    [self finishNavigation:YES];
}
- (void)webView:(WKWebView *)w didFailNavigation:(WKNavigation *)n withError:(NSError *)e {
    (void)w; (void)e;
    if (!_activeNav || n != _activeNav) return;
    [self finishNavigation:NO];
}
- (void)webView:(WKWebView *)w didFailProvisionalNavigation:(WKNavigation *)n withError:(NSError *)e {
    (void)w; (void)e;
    if (!_activeNav || n != _activeNav) return;
    [self finishNavigation:NO];
}

@end

void dl_prewarm_capture_host(void) {
    if (!NSApp) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!NSApp) return;
        NSMutableArray<DLOffscreenCaptureHost *> *hosts = [DLOffscreenCaptureHost pool];
        if (hosts.count > 0) return;
        DLOffscreenCaptureHost *h = [DLOffscreenCaptureHost new];
        h.busy = NO;
        [hosts addObject:h];
        [h ensureWebViewForSize:NSMakeSize(393.0, 852.0)];
        [h.webView loadHTMLString:@"<!doctype html><html><body></body></html>" baseURL:nil];
        [h scheduleIdleTeardownAfter:8.0];
    });
}

void dl_extract_video_frame_jpeg(const char *videoPath, double timeMs, void (*receive)(void *, const unsigned char *, size_t), void *context) {
    @autoreleasepool {
        if (!videoPath || !receive) return;
        NSString *path = @(videoPath);
        if (![NSFileManager.defaultManager fileExistsAtPath:path]) return;
        AVAssetImageGenerator *gen = [AVAssetImageGenerator assetImageGeneratorWithAsset:[AVURLAsset URLAssetWithURL:[NSURL fileURLWithPath:path] options:nil]];
        gen.appliesPreferredTrackTransform = YES;
        gen.maximumSize = CGSizeMake(960.0, 960.0);
        gen.requestedTimeToleranceBefore = gen.requestedTimeToleranceAfter = CMTimeMakeWithSeconds(0.5, 600);
        NSError *err = nil;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        CGImageRef cg = [gen copyCGImageAtTime:CMTimeMakeWithSeconds(fmax(0.0, timeMs / 1000.0), 600) actualTime:NULL error:&err];
        if (!cg && timeMs > 0.0) cg = [gen copyCGImageAtTime:kCMTimeZero actualTime:NULL error:&err];
#pragma clang diagnostic pop
        if (cg) {
            NSData *jpeg = dlEncodeCGImage(cg, CFSTR("public.jpeg"), 0.84);
            CGImageRelease(cg);
            if (jpeg.length > 0) receive(context, jpeg.bytes, jpeg.length);
        }
    }
}

// ============================================================================
// Zero-dispatch_sync / Zero-DFS Cached Cursor-in-View Lookup
// ============================================================================

@interface DLCursorViewTracker : NSObject
@end

@implementation DLCursorViewTracker {
    NSMapTable<NSString *, NSView *> *_weakViews;
    NSHashTable<NSWindow *> *_observedWindows;
    NSMutableSet<NSString *> *_pendingRefreshIds;
}

+ (instancetype)shared {
    static DLCursorViewTracker *inst = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ inst = [DLCursorViewTracker new]; });
    return inst;
}

- (instancetype)init {
    if ((self = [super init])) {
        _weakViews = [NSMapTable strongToWeakObjectsMapTable];
        _observedWindows = [NSHashTable weakObjectsHashTable];
        _pendingRefreshIds = [NSMutableSet set];
    }
    return self;
}

- (void)observeWindowIfNeeded:(NSWindow *)win {
    if (!win || [_observedWindows containsObject:win]) return;
    [_observedWindows addObject:win];
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(onWindowChanged:) name:NSWindowDidMoveNotification object:win];
    [nc addObserver:self selector:@selector(onWindowChanged:) name:NSWindowDidResizeNotification object:win];
    [nc addObserver:self selector:@selector(onWindowChanged:) name:NSWindowDidChangeScreenNotification object:win];
    [nc addObserver:self selector:@selector(onWindowChanged:) name:NSWindowDidMiniaturizeNotification object:win];
    [nc addObserver:self selector:@selector(onWindowChanged:) name:NSWindowDidDeminiaturizeNotification object:win];
}

- (void)registerView:(NSView *)view forIdentifier:(NSString *)identifier {
    if (!identifier.length) return;
    if (!view || !view.window || !view.window.isVisible || view.isHiddenOrHasHiddenAncestor || view.alphaValue <= 0.01) {
        dl_metal_canvas_register_viewport_rect(identifier.UTF8String, 0.0, 0.0, 0.0, 0.0, false);
        return;
    }
    NSWindow *win = view.window;
    if ([win isKindOfClass:DLOffscreenWindow.class]) {
        dl_metal_canvas_register_viewport_rect(identifier.UTF8String, 0.0, 0.0, 0.0, 0.0, false);
        return;
    }
    [self observeWindowIfNeeded:win];
    NSRect rectInWin = [view convertRect:view.bounds toView:nil];
    NSRect contentRect = win.contentView ? win.contentView.bounds : NSZeroRect;
    if (!NSIntersectsRect(rectInWin, contentRect) || view.bounds.size.width <= 0.0 || view.bounds.size.height <= 0.0) {
        dl_metal_canvas_register_viewport_rect(identifier.UTF8String, 0.0, 0.0, 0.0, 0.0, false);
        return;
    }
    NSRect screenRect = [win convertRectToScreen:rectInWin];
    NSScreen *primary = NSScreen.screens.firstObject;
    CGFloat primaryH = primary ? primary.frame.size.height : 0.0;
    double qx = (double)screenRect.origin.x;
    double qy = (double)(primaryH - NSMaxY(screenRect));
    dl_metal_canvas_register_viewport_rect(
        identifier.UTF8String,
        qx,
        qy,
        (double)screenRect.size.width,
        (double)screenRect.size.height,
        true
    );
}

- (void)refreshIdentifierOnMain:(NSString *)identifier {
    if (!identifier.length) return;
    NSView *cached = [_weakViews objectForKey:identifier];
    if (cached && (!cached.window || cached.isHiddenOrHasHiddenAncestor || ![cached.accessibilityIdentifier isEqualToString:identifier])) {
        [_weakViews removeObjectForKey:identifier];
        cached = nil;
    }
    if (!cached) {
        cached = dlFindViewInAppWindows(identifier, YES);
        if (cached) [_weakViews setObject:cached forKey:identifier];
    }
    [self registerView:cached forIdentifier:identifier];
}

- (void)scheduleAsyncRefreshForIdentifier:(NSString *)identifier {
    if (!identifier.length) return;
    NSString *key = [identifier copy];
    dispatch_async(dispatch_get_main_queue(), ^{
        if ([self->_pendingRefreshIds containsObject:key]) return;
        [self->_pendingRefreshIds addObject:key];
        [self refreshIdentifierOnMain:key];
        [self->_pendingRefreshIds removeObject:key];
    });
}

- (void)onWindowChanged:(__unused NSNotification *)note {
    for (NSString *identifier in [_weakViews.keyEnumerator.allObjects copy]) {
        NSView *v = [_weakViews objectForKey:identifier];
        [self registerView:v forIdentifier:identifier];
    }
}

@end

// Zero-dispatch_sync, zero-DFS cursor lookup: reads lock-protected Quartz viewport rect cache
// (kept warm by DLMetalCanvasView and DLCursorViewTracker window observers) + thread-safe CGEventGetLocation.
bool dl_cursor_in_view(const char *testID, double *outX, double *outY) {
    if (!testID || !testID[0] || !outX || !outY) return false;

    int hit = dl_metal_canvas_lookup_cursor_in_viewport(testID, outX, outY, 0.0);
    if (hit >= 0) {
        // When Metal canvas is not active, keep non-Metal viewport rects gently refreshed async
        if (dl_metal_canvas_active_view() == NULL) {
            static atomic_uint_fast64_t gLastRefreshNs = 0;
            uint64_t nowNs = (uint64_t)(dlNowSec() * 1e9);
            uint64_t prevNs = atomic_load_explicit(&gLastRefreshNs, memory_order_relaxed);
            if (nowNs - prevNs > 300000000ULL &&
                atomic_compare_exchange_strong(&gLastRefreshNs, &prevNs, nowNs)) {
                [[DLCursorViewTracker shared] scheduleAsyncRefreshForIdentifier:@(testID)];
            }
        }
        return hit == 1;
    }

    // Cold cache miss: populate immediately if already on main thread, or schedule non-blocking async
    // warmup if off main thread (never blocks with dispatch_sync!).
    NSString *identifier = @(testID);
    if (NSThread.isMainThread) {
        [[DLCursorViewTracker shared] refreshIdentifierOnMain:identifier];
        return dl_metal_canvas_lookup_cursor_in_viewport(testID, outX, outY, 0.0) == 1;
    }
    [[DLCursorViewTracker shared] scheduleAsyncRefreshForIdentifier:identifier];
    return false;
}

// ============================================================================
// All-Frame 2x Retina Tiled Snapshot Capture (Respecting Gesture Capture Pause)
// ============================================================================

static void finishCapture(DLOffscreenCaptureHost *offHost, dispatch_semaphore_t done) {
    if (offHost) [offHost releaseAndScheduleIdleTeardown];
    dispatch_semaphore_signal(done);
}

static void captureRectsSequentially(
    WKWebView *web, DLOffscreenCaptureHost *offHost, int width, int height, BOOL includeTiles, int step, int tileCount,
    double deadlineSec, NSMutableDictionary<NSNumber *, id> *results, dispatch_semaphore_t done
) {
    if (step >= tileCount) { finishCapture(offHost, done); return; }

    // Yield cleanly (50ms backoff up to deadline) if an interactive pan/pinch gesture is active
    if (dl_is_capture_paused()) {
        if (dlNowSec() >= deadlineSec) {
            finishCapture(offHost, done);
            return;
        }
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.050 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            captureRectsSequentially(web, offHost, width, height, includeTiles, step, tileCount, deadlineSec, results, done);
        });
        return;
    }

    CGFloat winBacking = MAX(1.0, web.window.backingScaleFactor);
    NSScreen *best = dlPreferredRetinaScreen();
    CGFloat desiredScale = MAX(2.0, best ? best.backingScaleFactor : 2.0);

    // Fast single-shot 2x Retina path for standard frames (<= 1440pt tall & <= 2.2M CSS px,
    // covering 1440x900 Web, 1280x800, iPad, and all iPhone sizes): 1 GPU readback instead of 3,
    // then zero-copy CGImageCreateWithImageInRect strip slicing on the exact same paint frame.
    if (step < 0 && includeTiles && height <= 1440 && (int64_t)width * (int64_t)height <= 2200000) {
        CGFloat fullScale = MIN(desiredScale, MIN(2880.0 / MAX(1.0, (CGFloat)width), 2880.0 / MAX(1.0, (CGFloat)height)));
        WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
        config.rect = CGRectMake(0.0, 0.0, (CGFloat)width, (CGFloat)height);
        config.snapshotWidth = @(MAX(1.0, (CGFloat)width * fullScale / winBacking));
        [web takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *err) {
            if (!err && image) {
                CGImageRef fullCg = dlBestCGImage(image);
                if (fullCg) {
                    results[@(-1)] = (__bridge id)fullCg;
                    size_t fullW = CGImageGetWidth(fullCg);
                    size_t fullH = CGImageGetHeight(fullCg);
                    if (fullW > 0 && fullH > 0) {
                        for (int s = 0; s < tileCount; ++s) {
                            int tileY = s * DL_TILE_HEIGHT;
                            int tileH = MIN(DL_TILE_HEIGHT, height - tileY);
                            if (tileH <= 0) break;
                            size_t py0 = (size_t)llround((double)tileY * (double)fullH / (double)height);
                            size_t py1 = (size_t)llround((double)(tileY + tileH) * (double)fullH / (double)height);
                            if (py0 >= fullH) break;
                            if (py1 > fullH) py1 = fullH;
                            if (py1 <= py0) continue;
                            CGImageRef stripCg = CGImageCreateWithImageInRect(
                                fullCg,
                                CGRectMake(0.0, (CGFloat)py0, (CGFloat)fullW, (CGFloat)(py1 - py0))
                            );
                            if (stripCg) results[@(s)] = (__bridge_transfer id)stripCg;
                        }
                    }
                }
            }
            finishCapture(offHost, done);
        }];
        return;
    }

    CGFloat targetScale;
    WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
    if (step < 0) {
        // Width-normalized crisp 1x overview for tall frames (1440x1600, 1440x5100, etc.)
        CGFloat maxWidthScale = 1440.0 / MAX(1.0, (CGFloat)width);
        CGFloat maxHeightScale = 2560.0 / MAX(1.0, (CGFloat)height);
        CGFloat areaScale = sqrt(2000000.0 / MAX(1.0, (CGFloat)width * (CGFloat)height));
        targetScale = MAX(0.1, MIN(desiredScale, MIN(maxWidthScale, MIN(maxHeightScale, areaScale))));
        config.rect = CGRectMake(0.0, 0.0, (CGFloat)width, (CGFloat)height);
    } else {
        // Exact 2x Retina vertical strip tile (DL_TILE_HEIGHT = 720 -> 2880x1440 for 1440pt frames)
        int tileY = step * DL_TILE_HEIGHT, tileH = MIN(DL_TILE_HEIGHT, height - tileY);
        if (tileH <= 0) { finishCapture(offHost, done); return; }
        targetScale = MIN(desiredScale, MIN(2880.0 / MAX(1.0, (CGFloat)width), 2880.0 / MAX(1.0, (CGFloat)tileH)));
        config.rect = CGRectMake(0.0, (CGFloat)tileY, (CGFloat)width, (CGFloat)tileH);
    }
    config.snapshotWidth = @(MAX(1.0, (CGFloat)width * targetScale / winBacking));
    [web takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *err) {
        if (!err && image) { CGImageRef cg = dlBestCGImage(image); if (cg) results[@(step)] = (__bridge id)cg; }
        captureRectsSequentially(web, offHost, width, height, includeTiles, (step < 0) ? (includeTiles ? 0 : tileCount) : (step + 1), tileCount, deadlineSec, results, done);
    }];
}

static void loadOffscreenAndCapture(
    NSString *base, NSString *scheme, NSString *version, int width, int height,
    BOOL includeTiles, int tileCount, double deadlineSec,
    NSMutableDictionary<NSNumber *, id> *results, dispatch_semaphore_t done
) {
    if (dl_is_capture_paused()) {
        if (dlNowSec() >= deadlineSec) {
            dispatch_semaphore_signal(done);
            return;
        }
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.050 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            loadOffscreenAndCapture(base, scheme, version, width, height, includeTiles, tileCount, deadlineSec, results, done);
        });
        return;
    }

    DLOffscreenCaptureHost *host = [DLOffscreenCaptureHost acquireHost];
    if (!host) {
        if (dlNowSec() >= deadlineSec) {
            dispatch_semaphore_signal(done);
            return;
        }
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.025 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            loadOffscreenAndCapture(base, scheme, version, width, height, includeTiles, tileCount, deadlineSec, results, done);
        });
        return;
    }

    NSMutableString *full = [NSMutableString stringWithFormat:@"%@?theme=%@", base, scheme];
    if (version.length > 0) [full appendFormat:@"&v=%@", version];
    NSURL *reqURL = [NSURL URLWithString:full]
        ?: [NSURL URLWithString:[full stringByAddingPercentEncodingWithAllowedCharacters:NSCharacterSet.URLQueryAllowedCharacterSet] ?: @""];
    if (!reqURL) { finishCapture(host, done); return; }
    [host loadURL:reqURL size:NSMakeSize(width, height) completion:^(BOOL ok) {
        if (!ok) { finishCapture(host, done); return; }
        WKWebView *off = host.webView;
        if (!off) { finishCapture(host, done); return; }
        // Offscreen alphaValue=0 windows have rAF throttled by AppKit/WebKit, so awaiting
        // rAF->rAF always hit the full 320ms timeout. Await fonts + image decodes + 16ms flush instead.
        static NSString *const waitJS =
            @"return await Promise.race(["
             "Promise.all(["
             "(document.fonts?document.fonts.ready:Promise.resolve()),"
             "...Array.from(document.images||[]).map(i=>i.complete?Promise.resolve():(i.decode?i.decode().catch(()=>{}):Promise.resolve()))"
             "]).then(()=>new Promise(r=>setTimeout(()=>r(true),16))),"
             "new Promise(r=>setTimeout(()=>r(true),260))"
             "]);";
        [off callAsyncJavaScript:waitJS arguments:nil inFrame:nil inContentWorld:WKContentWorld.pageWorld
               completionHandler:^(__unused id v, __unused NSError *e) {
            captureRectsSequentially(off, host, width, height, includeTiles, -1, tileCount, deadlineSec, results, done);
        }];
    }];
}

// Worker-thread entry: WebKit/AppKit stay on main queue; ONLY the waiting worker invokes `receive`
// after a successful 15s semaphore wait (`TimeoutHasNoCallback` TLA+ invariant).
void dl_capture_canvas_tiled(
    const char *frameID, const char *baseURL, const char *revision, const char *theme,
    int width, int height, void (*receive)(void *, int, const unsigned char *, size_t), void *context
) {
    @autoreleasepool {
        if (!frameID || !baseURL || !revision || !theme || width <= 0 || height <= 0 || !receive) return;
        NSString *identifier = [@"frame-webview-" stringByAppendingString:@(frameID)];
        NSString *base = @(baseURL), *version = @(revision), *scheme = @(theme);
        // Capture exact 2x Retina vertical strip tiles for ALL frames (no DL_TILE_MIN_FRAME_HEIGHT cutoff!)
        BOOL includeTiles = height > 0;
        int tileCount = includeTiles ? MAX(1, (height + DL_TILE_HEIGHT - 1) / DL_TILE_HEIGHT) : 0;
        double deadlineSec = dlNowSec() + 13.5;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        NSMutableDictionary<NSNumber *, id> *results = [NSMutableDictionary dictionary];

        dispatch_async(dispatch_get_main_queue(), ^{
            WKWebView *liveWeb = dlFindFirstWebView(dlFindViewInAppWindows(identifier, NO));
            BOOL liveMatches = NO;
            if (liveWeb && !liveWeb.loading && NSEqualSizes(liveWeb.bounds.size, NSMakeSize(width, height))) {
                NSURLComponents *parts = liveWeb.URL ? [NSURLComponents componentsWithURL:liveWeb.URL resolvingAgainstBaseURL:NO] : nil;
                NSArray *query = parts.queryItems;
                parts.query = nil;
                liveMatches = [parts.URL.absoluteString.stringByRemovingPercentEncoding isEqualToString:base] &&
                              (version.length == 0 || [query containsObject:[NSURLQueryItem queryItemWithName:@"v" value:version]]);
            }
            if (liveMatches) {
                NSString *probe = @"document.readyState === 'complete' && document.fonts.status === 'loaded' && !scrollX && !scrollY && !Array.from(document.querySelectorAll('[data-lane-pick-ui]')).some(el => el.getClientRects().length) && (document.documentElement.dataset.theme || 'light')";
                NSURL *capturedURL = liveWeb.URL;
                [liveWeb evaluateJavaScript:probe completionHandler:^(id value, NSError *error) {
                    if (!error && [value isEqual:scheme] && [capturedURL isEqual:liveWeb.URL]) {
                        captureRectsSequentially(liveWeb, nil, width, height, includeTiles, -1, tileCount, deadlineSec, results, done);
                    } else {
                        loadOffscreenAndCapture(base, scheme, version, width, height, includeTiles, tileCount, deadlineSec, results, done);
                    }
                }];
                return;
            }
            loadOffscreenAndCapture(base, scheme, version, width, height, includeTiles, tileCount, deadlineSec, results, done);
        });

        if (!dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC))) {
            // Progressive publish: encode & deliver the fast overview JPEG (~6ms) IMMEDIATELY
            // so Rust/Metal paints the frame ~100-200ms before lossless 2x PNG strips finish.
            CGImageRef ovCg = (__bridge CGImageRef)results[@(-1)];
            if (ovCg) {
                CGImageRef overviewCg = dlDownscaleOverviewIfNeeded(ovCg, width, height);
                NSData *ovData = dlEncodeCGImage(overviewCg, CFSTR("public.jpeg"), 0.88);
                if (overviewCg) CGImageRelease(overviewCg);
                if (ovData.length) receive(context, -1, ovData.bytes, ovData.length);
            }

            NSMutableArray<NSNumber *> *stripKeys = [NSMutableArray array];
            for (NSNumber *k in results.allKeys) {
                if (k.intValue >= 0) [stripKeys addObject:k];
            }
            [stripKeys sortUsingSelector:@selector(compare:)];
            NSUInteger count = stripKeys.count;
            if (count > 0) {
                NSMutableArray<id> *encoded = [NSMutableArray arrayWithCapacity:count];
                for (NSUInteger i = 0; i < count; ++i) [encoded addObject:NSNull.null];
                dispatch_apply(count, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t i) {
                    @autoreleasepool {
                        CGImageRef cg = (__bridge CGImageRef)results[stripKeys[i]];
                        NSData *data = dlEncodeCGImage(cg, CFSTR("public.png"), 0.0);
                        if (data.length) {
                            @synchronized(encoded) { encoded[i] = data; }
                        }
                    }
                });
                for (NSUInteger i = 0; i < count; ++i) {
                    id obj = encoded[i];
                    if ([obj isKindOfClass:NSData.class]) {
                        NSData *data = (NSData *)obj;
                        receive(context, stripKeys[i].intValue, data.bytes, data.length);
                    }
                }
            }
        }
    }
}
