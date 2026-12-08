#import <QuartzCore/QuartzCore.h>
#import <math.h>
#import <stdlib.h>
#import <string.h>
#import "canvas_metal.h"
#import "dl_native_common.h"

int64_t gDlvsCamCalls = 0;
int64_t gDlvsSwapCompletes = 0;
double gDlvsLastZoom = 0.0;

// Env-gated helper (`LANE_TEST_DISPLAY=secondary`, zero overhead when unset):
// centers an NSWindow on NSScreen.screens[1] without activating or stealing focus from the main display.
void dl_maybe_move_window_to_secondary_display(void *ns_window) {
    static int sWantSecondary = -1;
    if (sWantSecondary < 0) {
        const char *env = getenv("LANE_TEST_DISPLAY");
        sWantSecondary = (env && strcmp(env, "secondary") == 0) ? 1 : 0;
    }
    if (sWantSecondary == 0 || !ns_window) return;

    NSWindow *win = (__bridge NSWindow *)ns_window;
    void (^moveBlock)(void) = ^{
        Class offscreenCls = NSClassFromString(@"DLOffscreenWindow");
        if ((offscreenCls && [win isKindOfClass:offscreenCls]) || win.alphaValue <= 0.01) return;
        NSArray<NSScreen *> *screens = NSScreen.screens;
        if (screens.count < 2) return;
        NSScreen *secondary = screens[1];
        NSRect vis = secondary.visibleFrame;
        NSRect cur = win.frame;
        NSPoint center = NSMakePoint(NSMidX(cur), NSMidY(cur));
        if (win.screen == secondary || NSPointInRect(center, secondary.frame)) return;

        CGFloat w = MIN(cur.size.width, vis.size.width);
        CGFloat h = MIN(cur.size.height, vis.size.height);
        CGFloat x = floor(vis.origin.x + (vis.size.width - w) * 0.5);
        CGFloat y = floor(vis.origin.y + (vis.size.height - h) * 0.5);
        [win setFrame:NSMakeRect(x, y, w, h) display:YES animate:NO];
    };
    if (NSThread.isMainThread) moveBlock();
    else dispatch_async(dispatch_get_main_queue(), moveBlock);
}

// Env-gated passive macOS CADisplayLink + Metal MTLDrawable presentation perf observer
// (0 overhead unless LANE_PERF_REPORT_DIR is set).
@interface DLCanvasPerfProbe : NSObject
@property (nonatomic, strong) id displayLink;
@end

@implementation DLCanvasPerfProbe {
    __weak NSView *_viewport, *_worldView;
    NSString *_phaseName, *_outPath;
    int _totalFrames, _curFrame, _movedFrames, _freezeOver33;
    double _startSec, _lastTickSec, _lastMoveSec, _lastM11, _lastM41, _lastM42, _maxFreezeMs;
    int64_t _camStart, _swapStart;
    NSMutableArray<NSNumber *> *_dts;
    NSMutableArray<NSArray *> *_slowFrames, *_freezeEvents;
}

+ (void)load {
    const char *env = getenv("LANE_TEST_DISPLAY");
    if (!env || strcmp(env, "secondary") != 0) return;
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserverForName:NSWindowDidBecomeKeyNotification object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
        dl_maybe_move_window_to_secondary_display((__bridge void *)note.object);
    }];
    [nc addObserverForName:NSWindowDidUpdateNotification object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
        dl_maybe_move_window_to_secondary_display((__bridge void *)note.object);
    }];
}

- (void)startWithPhase:(NSString *)phase frames:(int)frames outPath:(NSString *)outPath {
    NSView *vp = dlFindViewInAppWindows(@"canvas-viewport", NO);
    if (!vp || !vp.window) {
        [@"{\"error\":\"no-viewport\"}" writeToFile:outPath atomically:YES encoding:NSUTF8StringEncoding error:nil];
        return;
    }
    dl_maybe_move_window_to_secondary_display((__bridge void *)vp.window);
    _viewport = vp;
    _worldView = dlFindViewInAppWindows(@"canvas-world", NO);
    _phaseName = [phase copy];
    _outPath = [outPath copy];
    _totalFrames = frames > 10 ? frames : 120;
    _dts = [NSMutableArray arrayWithCapacity:(NSUInteger)_totalFrames];
    _slowFrames = [NSMutableArray array];
    _freezeEvents = [NSMutableArray array];
    _camStart = gDlvsCamCalls;
    _swapStart = gDlvsSwapCompletes;

    void *metalView = dl_metal_canvas_active_view();
    if (metalView) {
        dl_metal_canvas_reset_perf_window(metalView);
    }

    if (@available(macOS 14.0, *)) {
        CADisplayLink *dl = [vp.window displayLinkWithTarget:self selector:@selector(onTick:)];
        dl.preferredFrameRateRange = CAFrameRateRangeMake(80.0f, 120.0f, 120.0f);
        [dl addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
        self.displayLink = dl;
    }
}

- (void)onTick:(id)link {
    double now = dlNowSec();
    CATransform3D wt = _worldView.layer ? _worldView.layer.transform : CATransform3DIdentity;
    double m11 = wt.m11, m41 = wt.m41, m42 = wt.m42;
    if (_curFrame == 0) {
        _startSec = _lastTickSec = _lastMoveSec = now;
        _lastM11 = m11; _lastM41 = m41; _lastM42 = m42;
    } else {
        double dtMs = (now - _lastTickSec) * 1000.0;
        [_dts addObject:@(dtMs)];
        if (dtMs > 20.0 && _slowFrames.count < 32) {
            [_slowFrames addObject:@[@(_curFrame), @(round(dtMs * 10.0) / 10.0), @(gDlvsSwapCompletes - _swapStart), @(round(m11 * 100.0))]];
        }
        if (fabs(m11 - _lastM11) > 1e-6 || fabs(m41 - _lastM41) > 1e-3 || fabs(m42 - _lastM42) > 1e-3) {
            double gapMs = (now - _lastMoveSec) * 1000.0;
            if (_movedFrames > 0) {
                if (gapMs > _maxFreezeMs) _maxFreezeMs = gapMs;
                if (gapMs > 33.33) {
                    _freezeOver33++;
                    if (_freezeEvents.count < 32) {
                        [_freezeEvents addObject:@[@(_curFrame), @(round(gapMs * 10.0) / 10.0), @(round(_lastM11 * 100.0)), @(round(m11 * 100.0))]];
                    }
                }
            }
            _movedFrames++;
            _lastMoveSec = now;
            _lastM11 = m11; _lastM41 = m41; _lastM42 = m42;
        }
        _lastTickSec = now;
    }
    if (!_viewport || !_viewport.window || _curFrame >= _totalFrames) {
        if (@available(macOS 14.0, *)) [(CADisplayLink *)link invalidate];
        self.displayLink = nil;
        [self finishWithElapsed:(now - _startSec)];
        return;
    }
    _curFrame++;
}

- (void)finishWithElapsed:(double)elapsedSec {
    NSArray<NSNumber *> *sorted = [_dts sortedArrayUsingSelector:@selector(compare:)];
    NSUInteger n = sorted.count;
    int over16 = 0, over33 = 0;
    for (NSNumber *v in sorted) {
        if (v.doubleValue > 16.67) over16++;
        if (v.doubleValue > 33.33) over33++;
    }

    DLMetalPerfStats ms = {0};
    void *metalView = dl_metal_canvas_active_view();
    if (metalView) {
        dl_metal_canvas_get_perf_stats(metalView, &ms);
    }

    NSMutableDictionary *report = [NSMutableDictionary dictionaryWithDictionary:@{
        @"phase": _phaseName ?: @"",
        @"frames": @(n),
        @"fps": @(elapsedSec > 0.001 ? ((double)n / elapsedSec) : 0.0),
        @"p50Ms": @(n ? sorted[n / 2].doubleValue : 0.0),
        @"p95Ms": @(n ? sorted[(NSUInteger)(n * 0.95)].doubleValue : 0.0),
        @"maxMs": @(n ? sorted[n - 1].doubleValue : 0.0),
        @"over16ms": @(over16),
        @"over33ms": @(over33),
        @"transformMovedFrames": @(_movedFrames),
        @"maxTransformFreezeMs": @(round(_maxFreezeMs * 10.0) / 10.0),
        @"transformFreezeOver33": @(_freezeOver33),
        @"freezeEvents": _freezeEvents ?: @[],
        @"slowFrames": _slowFrames ?: @[],
        @"stageCamCalls": @(gDlvsCamCalls - _camStart),
        @"stageSwapCompletes": @(gDlvsSwapCompletes - _swapStart),
        @"endZoom": @(gDlvsLastZoom),
        @"metalActive": @(ms.active),
        @"metalFramesPresented": @(ms.frames_presented),
        @"metalDrawCalls": @(ms.draw_calls),
        @"metalGpuMsP50": @(round(ms.gpu_ms_p50 * 100.0) / 100.0),
        @"metalGpuMsP95": @(round(ms.gpu_ms_p95 * 100.0) / 100.0),
        @"metalPresentedP50Ms": @(round(ms.presented_dt_p50_ms * 100.0) / 100.0),
        @"metalPresentedP95Ms": @(round(ms.presented_dt_p95_ms * 100.0) / 100.0),
        @"metalPresentedMaxMs": @(round(ms.presented_dt_max_ms * 100.0) / 100.0),
        @"metalTileHits": @(ms.tile_hits),
        @"metalTileMisses": @(ms.tile_misses),
        @"metalVisibleFrames": @(ms.visible_frames),
        @"metalVisibleTiles": @(ms.visible_tiles),
        @"metalVramBytes": @(ms.vram_bytes),
    }];

    NSData *json = [NSJSONSerialization dataWithJSONObject:report options:NSJSONWritingPrettyPrinted error:nil];
    if (json && _outPath.length > 0) [json writeToFile:_outPath atomically:YES];
}

@end

static DLCanvasPerfProbe *gDlActivePerfProbe = nil;

void dlPerfStartFromJson(NSString *cmd) {
    const char *reportDir = getenv("LANE_PERF_REPORT_DIR");
    if (!reportDir || !reportDir[0] || !cmd.length) return;
    NSData *d = [cmd dataUsingEncoding:NSUTF8StringEncoding];
    NSDictionary *j = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
    if (![j isKindOfClass:NSDictionary.class]) return;
    NSString *fileName = [j[@"file"] isKindOfClass:NSString.class] ? [j[@"file"] lastPathComponent] : @"perf.json";
    if (!fileName.length) fileName = @"perf.json";
    NSString *dir = @(reportDir);
    [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    if (gDlActivePerfProbe.displayLink) {
        if (@available(macOS 14.0, *)) [(CADisplayLink *)gDlActivePerfProbe.displayLink invalidate];
        gDlActivePerfProbe.displayLink = nil;
    }
    gDlActivePerfProbe = [DLCanvasPerfProbe new];
    [gDlActivePerfProbe startWithPhase:([j[@"phase"] isKindOfClass:NSString.class] ? j[@"phase"] : fileName)
                                frames:[j[@"frames"] intValue] ?: 150
                               outPath:[dir stringByAppendingPathComponent:fileName]];
}
