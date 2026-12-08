#import <QuartzCore/QuartzCore.h>
#import <math.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <stdbool.h>
#import "canvas_metal.h"
#import "dl_native_common.h"

// Native macOS 120Hz Single-WebView Direct Vector Stage (`DLVectorStage` v5):
// Loads the single primary frame URL directly as a top-level WKWebView document
// and coordinates seamlessly with `DLMetalCanvasView`'s 2x Retina tile pyramid underneath:
// - Zoom-out zero-flash protocol: the instant zooming out exposes any unrasterized outer
//   border (`outside && z < _committedScale * 0.96`), `_webView` hides in full in 1 atomic
//   CATransaction (`opacity = 0`), exposing the 100%-covered Metal 2x Retina backdrop with
//   0 shrinking sharp center island, 0 blurry borders, and 0 scale-mismatch pops.
// - Zoom-in re-commit protocol: while `_reanchoring` is pending (`ratio >= 1.65`), never
//   mutates the live visible layer's scale; updates `_committedScale`/`_committedOrigin` +
//   CALayer geometry atomically inside `_doAfterNextPresentationUpdate:` with generation guard.
// - Zero AppKit full-tree NSView DFS: unlocks 120Hz directly on stage/cached WebViews and
//   caches underlying WKWebViews weakly by frameId in an NSMapTable.

@interface WKWebView (DLStagePrivate)
- (void)_doAfterNextPresentationUpdate:(void (^)(void))updateBlock;
- (void)_setLayoutMode:(NSUInteger)mode;
- (void)_setFixedLayoutSize:(CGSize)size;
- (void)_setViewportSizeForCSSViewportUnits:(CGSize)size;
- (void)_setPageScale:(CGFloat)scale withOrigin:(CGPoint)origin;
@end

static const double DLVS_REVEAL_ZOOM = 0.999;
static const double DLVS_HIDE_ZOOM = 0.995;
static const double DLVS_MAX_ZOOM = 64.0;
static const double DLVS_ZOOM_IN_BAND_RATIO = 1.65;
static const double DLVS_REVEAL_STALE_RATIO = 1.35;
static const NSUInteger DLVS_LAYOUT_MODE_FIXED = 1;

typedef struct {
    BOOL visible;
    BOOL outside;
    double z;
    double sx, sy, sw, sh;
    double vx0, vy0, vx1, vy1, vw, vh;
    double clampX, clampY;
    double cs, k, bx, by, bw, bh;
} DLStageLayerMetrics;

static inline void dlvsNoAnim(void (^block)(void)) {
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    block();
    [CATransaction commit];
}

// Unlock native 120Hz ProMotion frame pacing on a specific WKWebView (O(1), zero NSView DFS).
static char kDlvsUnlocked120HzKey;
static void dlvsDisable60FpsCap(WKPreferences *prefs) {
    if (!prefs) return;
    static id feature = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        SEL sel = NSSelectorFromString(@"_features");
        if (![WKPreferences respondsToSelector:sel]) return;
        for (id f in ((NSArray *(*)(id, SEL))objc_msgSend)(WKPreferences.class, sel)) {
            NSString *key = nil;
            @try { key = [f valueForKey:@"key"]; } @catch (NSException *e) { (void)e; }
            if ([key isEqualToString:@"PreferPageRenderingUpdatesNear60FPSEnabled"]) { feature = f; break; }
        }
    });
    SEL setSel = NSSelectorFromString(@"_setEnabled:forFeature:");
    if (feature && [prefs respondsToSelector:setSel]) {
        @try { ((void (*)(id, SEL, BOOL, id))objc_msgSend)(prefs, setSel, NO, feature); }
        @catch (NSException *e) { (void)e; }
    }
}

static void dlvsUnlockWebView120Hz(WKWebView *wv) {
    if (!wv || objc_getAssociatedObject(wv, &kDlvsUnlocked120HzKey)) return;
    objc_setAssociatedObject(wv, &kDlvsUnlocked120HzKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    dlvsDisable60FpsCap(wv.configuration.preferences);
}

static inline void dlvsAfterPresentation(WKWebView *wv, void (^block)(void)) {
    if ([wv respondsToSelector:@selector(_doAfterNextPresentationUpdate:)]) {
        [wv _doAfterNextPresentationUpdate:block];
    } else {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.020 * NSEC_PER_SEC)), dispatch_get_main_queue(), block);
    }
}

static NSString *dlvsUnderlyingWebViewId(NSString *frameId) {
    if (!frameId.length) return nil;
    if ([frameId hasPrefix:@"race:"]) {
        NSArray<NSString *> *parts = [frameId componentsSeparatedByString:@":"];
        if (parts.count >= 3) {
            return [NSString stringWithFormat:@"frame-webview-race-%@-%@", parts[1], parts[2]];
        }
        return nil;
    }
    return [@"frame-webview-" stringByAppendingString:frameId];
}

@interface DLVectorStageWebView : WKWebView
@end
@implementation DLVectorStageWebView
- (instancetype)initWithFrame:(NSRect)frame configuration:(WKWebViewConfiguration *)configuration {
    if ((self = [super initWithFrame:frame configuration:configuration])) {
        [super unregisterDraggedTypes];
    }
    return self;
}
- (void)registerForDraggedTypes:(NSArray<NSPasteboardType> *)newTypes {
    // Never hijack Finder/OS file drops meant for the canvas viewport below.
    (void)newTypes;
}
- (void)viewDidMoveToWindow {
    [super viewDidMoveToWindow];
    [super unregisterDraggedTypes];
}
- (NSView *)hitTest:(NSPoint)point { (void)point; return nil; }
@end

@interface DLStageFrameSpec : NSObject {
@public
    NSString *frameId, *url, *theme, *selKey;
    NSArray<NSString *> *selectedSelectors;
    CGRect rect;
    double radius;
}
@end
@implementation DLStageFrameSpec
@end

@interface DLVectorStageController : NSObject <WKNavigationDelegate>
@property (nonatomic, weak, readonly) NSView *hostView;
@end

@implementation DLVectorStageController {
    __weak NSView *_hostView;
    DLVectorStageWebView *_webView;
    __weak CALayer *_contentLayer;
    __weak WKWebView *_hiddenUnderlyingWebView;
    NSMapTable<NSString *, WKWebView *> *_underlyingCache;
    NSString *_missingUnderlyingId;
    DLStageFrameSpec *_frame;
    NSString *_loadedUrl;
    CGSize _lastHostSize, _appliedLayoutSize, _appliedViewportUnits;
    double _panX, _panY, _zoom, _prevZoom, _vpW, _vpH;
    double _committedScale, _lastZoomChangeSec, _lastScaleCommitSec;
    CGPoint _committedOrigin;
    NSTimer *_settleTimer;
    BOOL _active, _hasCamera, _externalPaused, _appliedPaused;
    BOOL _frameReady, _layoutApplied, _revealed, _revealing, _viewHidden, _reanchoring;
    BOOL _suppressedByZoomOut;
    uint64_t _loadGen, _revealGen, _reanchorGen;
}

- (NSView *)hostView { return _hostView; }

- (instancetype)initWithHostView:(NSView *)hostView {
    if ((self = [super init])) {
        _hostView = hostView;
        _viewHidden = YES;
        _appliedPaused = NO;
        _committedScale = 1.0;
        _committedOrigin = CGPointZero;
        _underlyingCache = [NSMapTable strongToWeakObjectsMapTable];
    }
    return self;
}

- (double)activeVpW { return _hostView ? _hostView.bounds.size.width : _vpW; }
- (double)activeVpH { return _hostView ? _hostView.bounds.size.height : _vpH; }

- (void)cancelSettleTimer {
    if (_settleTimer) {
        [_settleTimer invalidate];
        _settleTimer = nil;
    }
}

- (void)restoreUnderlyingWebView {
    WKWebView *uw = _hiddenUnderlyingWebView;
    _hiddenUnderlyingWebView = nil;
    if (uw && uw.hidden) {
        dlvsNoAnim(^{ uw.hidden = NO; });
        dlUnregisterDraggedTypesRecursive(uw);
    }
}

- (void)unlockKnownWebViews {
    dlvsUnlockWebView120Hz(_webView);
    dlvsUnlockWebView120Hz(_hiddenUnderlyingWebView);
    dlUnregisterDraggedTypesRecursive(_webView);
    dlUnregisterDraggedTypesRecursive(_hiddenUnderlyingWebView);
    for (WKWebView *wv in _underlyingCache.objectEnumerator) {
        dlvsUnlockWebView120Hz(wv);
        dlUnregisterDraggedTypesRecursive(wv);
    }
}

// Weak-cached O(1) lookup of underlying live WKWebView (never suppresses Metal canvas).
- (void)hideUnderlyingWebViewForFrameId:(NSString *)frameId {
    NSString *targetId = dlvsUnderlyingWebViewId(frameId);
    if (!targetId.length) return;

    WKWebView *uw = [_underlyingCache objectForKey:targetId];
    if (uw && !uw.window) {
        [_underlyingCache removeObjectForKey:targetId];
        uw = nil;
    }
    if (!uw) {
        if ([_missingUnderlyingId isEqualToString:targetId]) return;
        NSView *host = dlFindViewInAppWindows(targetId, NO);
        uw = dlFindFirstWebView(host);
        if (uw && uw != _webView) {
            [_underlyingCache setObject:uw forKey:targetId];
            dlvsUnlockWebView120Hz(uw);
            dlUnregisterDraggedTypesRecursive(uw);
            _missingUnderlyingId = nil;
        } else {
            _missingUnderlyingId = [targetId copy];
            return;
        }
    }
    if (!uw || uw == _webView) return;
    if (_hiddenUnderlyingWebView && _hiddenUnderlyingWebView != uw) {
        [self restoreUnderlyingWebView];
    }
    _hiddenUnderlyingWebView = uw;
    if (!uw.hidden) {
        dlvsNoAnim(^{ uw.hidden = YES; });
    }
}

- (void)ensureAttachedToHost:(NSView *)host {
    if (!host) return;
    if (host.window) {
        dl_maybe_move_window_to_secondary_display((__bridge void *)host.window);
    }
    if (_hostView == host && (!_webView || _webView.superview == host)) return;
    _hostView = host;
    host.wantsLayer = YES;
    host.layer.masksToBounds = YES;
    if (_webView) {
        [_webView removeFromSuperview];
        NSRect b = host.bounds;
        if (b.size.width >= 1.0 && b.size.height >= 1.0) _webView.frame = b;
        [host addSubview:_webView];
        _contentLayer = nil;
    }
    _lastHostSize = CGSizeZero;
}

- (void)ensureWebView {
    if (_webView || !_hostView) return;
    _hostView.wantsLayer = YES;
    _hostView.layer.masksToBounds = YES;

    WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
    dlvsDisable60FpsCap(cfg.preferences);

    NSRect b = _hostView.bounds;
    NSRect initFrame = (b.size.width >= 1.0 && b.size.height >= 1.0) ? b : NSMakeRect(0, 0, 1.0, 1.0);
    DLVectorStageWebView *web = [[DLVectorStageWebView alloc] initWithFrame:initFrame configuration:cfg];
    dlvsUnlockWebView120Hz(web);
    dlUnregisterDraggedTypesRecursive(web);
    web.autoresizingMask = 0;
    web.allowsMagnification = YES;
    web.hidden = YES;
    web.navigationDelegate = self;
    @try { [web setValue:@NO forKey:@"drawsBackground"]; } @catch (NSException *e) { (void)e; }
    web.wantsLayer = YES;
    web.layer.masksToBounds = YES;
    web.layer.opacity = 0.0f;
    [_hostView addSubview:web];

    _webView = web;
    _contentLayer = nil;
    _lastHostSize = initFrame.size;
    _viewHidden = YES;
    _frameReady = NO;
    _layoutApplied = NO;
    _revealed = NO;
    _revealing = NO;
    _reanchoring = NO;
    _suppressedByZoomOut = NO;
    _committedScale = 1.0;
    _committedOrigin = CGPointZero;
    _appliedLayoutSize = CGSizeZero;
    _appliedViewportUnits = CGSizeZero;
}

- (void)installViewportSizeShimForSpec:(DLStageFrameSpec *)spec {
    if (!_webView || !spec) return;
    WKUserContentController *ucc = _webView.configuration.userContentController;
    [ucc removeAllUserScripts];
    double fw = fmax(1.0, spec->rect.size.width);
    double fh = fmax(1.0, spec->rect.size.height);
    // Anchor CSS `position: fixed` to the artboard's exact `fw x fh` box instead of WebKit's
    // zoomed visual viewport (which shrinks to `vpSize / pageScale` under `_setPageScale:withOrigin:`).
    // A 2D identity `transform` on `<html>` establishes a fixed-position containing block while
    // preserving `body` background propagation, `backdrop-filter`, and full vector sharpness.
    NSString *src = [NSString stringWithFormat:
        @"try{"
         "window.__laneVsSize={w:%g,h:%g};"
         "Object.defineProperty(window,'innerWidth',{get:()=>window.__laneVsSize.w,configurable:true});"
         "Object.defineProperty(window,'innerHeight',{get:()=>window.__laneVsSize.h,configurable:true});"
         "const apply=(w,h)=>{"
           "window.__laneVsSize={w,h};"
           "const parent=document.head||document.documentElement;"
           "if(!parent)return;"
           "let s=document.getElementById('__lane_vs_viewport');"
           "if(!s){s=document.createElement('style');s.id='__lane_vs_viewport';s.setAttribute('data-lane-bridge','1');parent.appendChild(s);}"
           "s.textContent='html{transform:translate(0,0)!important;width:'+w+'px!important;min-width:'+w+'px!important;max-width:'+w+'px!important;height:'+h+'px!important;min-height:'+h+'px!important;max-height:'+h+'px!important;}';"
         "};"
         "window.__laneApplyVsViewport=apply;"
         "apply(%g,%g);"
         "if(!document.head)document.addEventListener('DOMContentLoaded',()=>apply(window.__laneVsSize.w,window.__laneVsSize.h),{once:true});"
         "}catch{}",
        fw, fh, fw, fh];
    WKUserScript *script = [[WKUserScript alloc] initWithSource:src
                                                  injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                               forMainFrameOnly:YES];
    [ucc addUserScript:script];
}

- (void)parkWebView {
    [self cancelSettleTimer];
    [self restoreUnderlyingWebView];
    _loadGen++;
    _revealGen++;
    _reanchorGen++;
    _frame = nil;
    _frameReady = NO;
    _layoutApplied = NO;
    _revealed = NO;
    _revealing = NO;
    _reanchoring = NO;
    _suppressedByZoomOut = NO;
    BOOL hadLoadedPage = (_loadedUrl.length > 0);
    _loadedUrl = nil;
    _missingUnderlyingId = nil;
    _committedScale = 1.0;
    _committedOrigin = CGPointZero;
    _appliedLayoutSize = CGSizeZero;
    _appliedViewportUnits = CGSizeZero;
    if (_webView) {
        dlvsNoAnim(^{
            self->_webView.layer.opacity = 0.0f;
            if (!self->_viewHidden) {
                self->_viewHidden = YES;
                self->_webView.hidden = YES;
            }
        });
        [_webView stopLoading];
        if (hadLoadedPage) {
            [_webView loadHTMLString:@"" baseURL:nil];
        }
    }
}

- (void)destroyWebView {
    [self cancelSettleTimer];
    [self restoreUnderlyingWebView];
    _loadGen++;
    _revealGen++;
    _reanchorGen++;
    _frameReady = NO;
    _layoutApplied = NO;
    _revealed = NO;
    _revealing = NO;
    _reanchoring = NO;
    _suppressedByZoomOut = NO;
    _loadedUrl = nil;
    _contentLayer = nil;
    _missingUnderlyingId = nil;
    _committedScale = 1.0;
    _committedOrigin = CGPointZero;
    _appliedLayoutSize = CGSizeZero;
    _appliedViewportUnits = CGSizeZero;
    _viewHidden = YES;
    if (_webView) {
        _webView.navigationDelegate = nil;
        [_webView stopLoading];
        [_webView removeFromSuperview];
        _webView = nil;
    }
}

- (CALayer *)resolvedContentLayer {
    if (!_webView || !_webView.layer) return nil;
    CALayer *root = _webView.layer;
    CALayer *target = _contentLayer;
    if (!target || target.superlayer != root) {
        target = nil;
        for (CALayer *sub in root.sublayers) {
            if ([NSStringFromClass(sub.class) isEqualToString:@"CALayer"]) {
                target = sub;
                if (sub.masksToBounds) break;
            }
        }
        if (target) _contentLayer = target;
    }
    return target;
}

- (void)applyFixedLayoutForCurrentFrameForce:(BOOL)force {
    if (!_webView || !_frame) return;
    double fw = fmax(1.0, _frame->rect.size.width);
    double fh = fmax(1.0, _frame->rect.size.height);
    CGSize layoutSz = CGSizeMake(fw, fh);
    CGSize cssUnitSz = CGSizeMake(fw, fh);
    BOOL sameLayout = _layoutApplied &&
                      fabs(_appliedLayoutSize.width - layoutSz.width) < 0.5 &&
                      fabs(_appliedLayoutSize.height - layoutSz.height) < 0.5 &&
                      fabs(_appliedViewportUnits.width - cssUnitSz.width) < 0.5 &&
                      fabs(_appliedViewportUnits.height - cssUnitSz.height) < 0.5;
    if (!force && sameLayout) return;
    if ([_webView respondsToSelector:@selector(_setLayoutMode:)]) {
        if (force && _layoutApplied) [_webView _setLayoutMode:0];
        [_webView _setLayoutMode:DLVS_LAYOUT_MODE_FIXED];
    }
    if ([_webView respondsToSelector:@selector(_setFixedLayoutSize:)]) {
        [_webView _setFixedLayoutSize:layoutSz];
    }
    if ([_webView respondsToSelector:@selector(_setViewportSizeForCSSViewportUnits:)]) {
        [_webView _setViewportSizeForCSSViewportUnits:cssUnitSz];
    }
    if (_frameReady) {
        NSString *js = [NSString stringWithFormat:@"window.__laneApplyVsViewport&&window.__laneApplyVsViewport(%g,%g);", fw, fh];
        [_webView evaluateJavaScript:js completionHandler:nil];
    }
    _appliedLayoutSize = layoutSz;
    _appliedViewportUnits = cssUnitSz;
    _layoutApplied = YES;
}

- (void)hideImmediate {
    [self cancelSettleTimer];
    [self restoreUnderlyingWebView];
    _revealGen++;
    _reanchorGen++;
    _revealed = NO;
    _revealing = NO;
    _reanchoring = NO;
    _suppressedByZoomOut = NO;
    if (!_webView) return;
    dlvsNoAnim(^{
        self->_webView.layer.opacity = 0.0f;
        if (!self->_viewHidden) {
            self->_viewHidden = YES;
            self->_webView.hidden = YES;
        }
    });
    [self syncPauseState];
}

// Zero-flash zoom-out handoff: immediately hides `_webView` in full so the crisp Metal 2x
// Retina backdrop takes over seamlessly with zero shrinking center island or blurry edges,
// and schedules a clean settled reveal if zoom stops >= DLVS_REVEAL_ZOOM.
- (void)hideForZoomOut {
    [self cancelSettleTimer];
    [self restoreUnderlyingWebView];
    _revealGen++;
    _reanchorGen++;
    _revealed = NO;
    _revealing = NO;
    _reanchoring = NO;
    _suppressedByZoomOut = YES;
    if (_webView) {
        dlvsNoAnim(^{
            self->_webView.layer.opacity = 0.0f;
            if (!self->_viewHidden) {
                self->_viewHidden = YES;
                self->_webView.hidden = YES;
            }
        });
    }
    [self syncPauseState];
    if (_zoom >= DLVS_REVEAL_ZOOM) {
        [self scheduleSettleCommit];
    } else {
        _suppressedByZoomOut = NO;
    }
}

- (void)syncPauseState {
    if (!_webView || !_frameReady) return;
    BOOL wantPaused = (!_revealed || !_active || _externalPaused);
    if (wantPaused == _appliedPaused) return;
    _appliedPaused = wantPaused;
    NSString *js = wantPaused
        ? @"window.__laneSetCanvasPaused&&window.__laneSetCanvasPaused(true);"
        : @"window.__laneSetCanvasPaused&&window.__laneSetCanvasPaused(false);";
    [_webView evaluateJavaScript:js completionHandler:nil];
}

- (NSString *)metaJsForSpec:(DLStageFrameSpec *)spec includePause:(BOOL)includePause paused:(BOOL)paused {
    NSDictionary *payload = @{
        @"theme": spec->theme ?: @"",
        @"sels": spec->selectedSelectors ?: @[],
        @"includePause": @(includePause),
        @"paused": @(paused),
    };
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    NSString *json = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"{}";
    return [NSString stringWithFormat:
        @"(()=>{"
         "const m=%@;"
         "window.__laneAllowScroll=false;"
         "if(window.__laneSetPick)window.__laneSetPick(false);"
         "if(window.__laneSetTheme&&m.theme)window.__laneSetTheme(m.theme);"
         "if(m.sels.length&&window.__laneSelectPaths)window.__laneSelectPaths(m.sels,-1);"
         "else if(m.sels.length&&window.__laneSelectPath)window.__laneSelectPath(m.sels[0],-1);"
         "else if(!m.sels.length&&window.__laneClearSelection)window.__laneClearSelection(-1);"
         "if(m.includePause&&window.__laneSetCanvasPaused)window.__laneSetCanvasPaused(Boolean(m.paused));"
         "})();", json];
}

- (void)applyMetaToLoadedFrame {
    if (!_webView || !_frameReady || !_frame) return;
    BOOL wantPaused = (!_revealed || !_active || _externalPaused);
    _appliedPaused = wantPaused;
    [_webView evaluateJavaScript:[self metaJsForSpec:_frame includePause:YES paused:wantPaused] completionHandler:nil];
}

- (void)syncBoundsIfNeeded {
    if (!_hostView || !_webView) return;
    CGSize sz = _hostView.bounds.size;
    if (sz.width < 16.0 || sz.height < 16.0) return;
    if (fabs(sz.width - _lastHostSize.width) <= 0.5 && fabs(sz.height - _lastHostSize.height) <= 0.5) return;
    _lastHostSize = sz;
    dlvsNoAnim(^{
        self->_webView.frame = NSMakeRect(0.0, 0.0, sz.width, sz.height);
    });
    if (_frame && _frameReady) [self applyFixedLayoutForCurrentFrameForce:NO];
}

- (void)applyPageScale:(double)scale origin:(CGPoint)origin {
    if (!_webView) return;
    if ([_webView respondsToSelector:@selector(_setPageScale:withOrigin:)]) {
        [_webView _setPageScale:(CGFloat)scale withOrigin:origin];
    } else {
        [_webView setMagnification:(CGFloat)scale centeredAtPoint:CGPointZero];
    }
}

// Pure geometry computation (no CALayer mutations) so we can check `outside` / zoom-out
// BEFORE mutating any visible layer properties.
- (DLStageLayerMetrics)computeMetricsWithVpW:(double)vpW vpH:(double)vpH {
    DLStageLayerMetrics m = {0};
    if (!_webView || !_frame) return m;
    m.z = fmin(DLVS_MAX_ZOOM, fmax(1.0, _zoom));
    m.sx = _panX + _frame->rect.origin.x * m.z;
    m.sy = _panY + _frame->rect.origin.y * m.z;
    m.sw = _frame->rect.size.width * m.z;
    m.sh = _frame->rect.size.height * m.z;

    m.vx0 = fmax(0.0, m.sx);
    m.vy0 = fmax(0.0, m.sy);
    m.vx1 = fmin(vpW, m.sx + m.sw);
    m.vy1 = fmin(vpH, m.sy + m.sh);
    m.vw = m.vx1 - m.vx0;
    m.vh = m.vy1 - m.vy0;
    if (m.vw < 1.0 || m.vh < 1.0) return m;
    m.visible = YES;

    double rawOx = fmax(0.0, -m.sx),       rawOy = fmax(0.0, -m.sy);
    double maxOx = fmax(0.0, m.sw - vpW),  maxOy = fmax(0.0, m.sh - vpH);
    m.clampX = fmin(rawOx, maxOx);
    m.clampY = fmin(rawOy, maxOy);

    m.cs = fmax(1.0, _committedScale);
    m.k = m.z / m.cs;
    m.bx = (rawOx / m.z) * m.cs - _committedOrigin.x;
    m.by = (rawOy / m.z) * m.cs - _committedOrigin.y;
    m.bw = m.vw / m.k;
    m.bh = m.vh / m.k;
    m.outside = (m.bx < -2.0 || m.by < -2.0 || m.bx + m.bw > vpW + 2.0 || m.by + m.bh > vpH + 2.0);
    return m;
}

- (void)applyContentLayerMetrics:(DLStageLayerMetrics)m vpW:(double)vpW vpH:(double)vpH {
    if (!_webView || !_frame || !m.visible) return;
    CALayer *cl = [self resolvedContentLayer];
    if (!cl) return;

    BOOL flipped = _webView.isFlipped || _webView.layer.geometryFlipped;
    CACornerMask corners = 0;
    if (_frame->radius > 0.0) {
        BOOL tl = (m.sx >= -0.5 && m.sy >= -0.5);
        BOOL tr = (m.sx + m.sw <= vpW + 0.5 && m.sy >= -0.5);
        BOOL bl = (m.sx >= -0.5 && m.sy + m.sh <= vpH + 0.5);
        BOOL br = (m.sx + m.sw <= vpW + 0.5 && m.sy + m.sh <= vpH + 0.5);
        if (flipped) {
            if (tl) corners |= kCALayerMinXMinYCorner;
            if (tr) corners |= kCALayerMaxXMinYCorner;
            if (bl) corners |= kCALayerMinXMaxYCorner;
            if (br) corners |= kCALayerMaxXMaxYCorner;
        } else {
            if (tl) corners |= kCALayerMinXMaxYCorner;
            if (tr) corners |= kCALayerMaxXMaxYCorner;
            if (bl) corners |= kCALayerMinXMinYCorner;
            if (br) corners |= kCALayerMaxXMinYCorner;
        }
    }
    CGFloat cr = (corners != 0 && _frame->radius > 0.0) ? (CGFloat)(_frame->radius * m.cs) : 0.0;
    CATransform3D xform = fabs(m.k - 1.0) < 1e-5
        ? CATransform3DIdentity
        : CATransform3DMakeScale((CGFloat)m.k, (CGFloat)m.k, 1.0);
    dlvsNoAnim(^{
        cl.anchorPoint = CGPointZero;
        cl.masksToBounds = YES;
        cl.transform = xform;
        if (flipped) {
            cl.position = CGPointMake((CGFloat)m.vx0, (CGFloat)m.vy0);
            cl.bounds = CGRectMake((CGFloat)m.bx, (CGFloat)m.by, (CGFloat)m.bw, (CGFloat)m.bh);
        } else {
            cl.position = CGPointMake((CGFloat)m.vx0, (CGFloat)(vpH - m.vy1));
            cl.bounds = CGRectMake((CGFloat)m.bx, (CGFloat)(vpH - m.bh - m.by), (CGFloat)m.bw, (CGFloat)m.bh);
        }
        cl.cornerRadius = cr;
        cl.maskedCorners = corners;
        if (@available(macOS 10.15, *)) {
            cl.cornerCurve = (cr > 4.0) ? kCACornerCurveContinuous : kCACornerCurveCircular;
        }
    });
}

- (void)scheduleSettleCommit {
    [self cancelSettleTimer];
    __weak DLVectorStageController *weakSelf = self;
    _settleTimer = [NSTimer scheduledTimerWithTimeInterval:0.055 repeats:NO block:^(__unused NSTimer *t) {
        DLVectorStageController *c = weakSelf;
        if (!c) return;
        c->_settleTimer = nil;
        if (!c->_active || !c->_frameReady || !c->_frame || !c->_webView) return;
        if (c->_suppressedByZoomOut) {
            c->_suppressedByZoomOut = NO;
            if (c->_zoom >= DLVS_REVEAL_ZOOM) {
                [c applyCamera];
            }
            return;
        }
        if (!c->_revealed) return;
        if (c->_reanchoring) { [c scheduleSettleCommit]; return; }
        double vpW = c.activeVpW, vpH = c.activeVpH;
        DLStageLayerMetrics m = [c computeMetricsWithVpW:vpW vpH:vpH];
        if (!m.visible) { [c hideImmediate]; return; }
        if (m.outside && m.z < c->_committedScale * 0.96) {
            [c hideForZoomOut];
            return;
        }
        if (fabs(m.z - c->_committedScale) >= 0.002 || m.outside) {
            [c commitScale:m.z origin:CGPointMake((CGFloat)m.clampX, (CGFloat)m.clampY)];
        }
    }];
}

- (void)commitScale:(double)targetScale origin:(CGPoint)targetOrigin {
    if (!_webView || !_frameReady || _reanchoring) return;
    [self cancelSettleTimer];
    _reanchoring = YES;
    _lastScaleCommitSec = dlNowSec();
    uint64_t rGen = ++_reanchorGen;
    [self applyPageScale:targetScale origin:targetOrigin];

    __weak DLVectorStageController *weakSelf = self;
    dlvsAfterPresentation(_webView, ^{
        DLVectorStageController *c = weakSelf;
        if (!c || !c->_webView || c->_reanchorGen != rGen || !c->_frameReady) return;
        c->_reanchoring = NO;
        c->_committedScale = targetScale;
        c->_committedOrigin = targetOrigin;
        gDlvsSwapCompletes++;
        if (!c->_revealed || !c->_active || !c->_frame || c->_zoom <= DLVS_HIDE_ZOOM) {
            [c hideImmediate];
            return;
        }
        double vpW = c.activeVpW, vpH = c.activeVpH;
        DLStageLayerMetrics m = [c computeMetricsWithVpW:vpW vpH:vpH];
        if (!m.visible) {
            [c hideImmediate];
            return;
        }
        if (m.outside && m.z < c->_committedScale * 0.96) {
            [c hideForZoomOut];
            return;
        }
        [c applyContentLayerMetrics:m vpW:vpW vpH:vpH];
        double ratio = m.z / fmax(1.0, c->_committedScale);
        if (ratio >= DLVS_ZOOM_IN_BAND_RATIO) {
            [c commitScale:m.z origin:CGPointMake((CGFloat)m.clampX, (CGFloat)m.clampY)];
        } else if (fabs(m.z - c->_committedScale) >= 0.002 || m.outside) {
            [c scheduleSettleCommit];
        }
    });
}

- (void)applyCamera {
    if (!_hasCamera || !_active || !_frame || !_webView || !_frameReady) {
        if (_revealed || _revealing || _suppressedByZoomOut) [self hideImmediate];
        return;
    }
    [self syncBoundsIfNeeded];
    double vpW = self.activeVpW, vpH = self.activeVpH;
    if (vpW < 16.0 || vpH < 16.0) return;

    BOOL shouldShow = (_revealed || _revealing) ? (_zoom > DLVS_HIDE_ZOOM) : (_zoom >= DLVS_REVEAL_ZOOM);
    if (!shouldShow) {
        if (_revealed || _revealing || _suppressedByZoomOut) [self hideImmediate];
        return;
    }

    // While suppressed during zoom-out, stay hidden until zoom stops (55ms settle) or reverses IN
    if (_suppressedByZoomOut) {
        if (_prevZoom > 0.0 && _zoom > _prevZoom + 1e-4) {
            _suppressedByZoomOut = NO;
            [self cancelSettleTimer];
        } else {
            [self scheduleSettleCommit];
            return;
        }
    }

    if (_revealed) {
        DLStageLayerMetrics m = [self computeMetricsWithVpW:vpW vpH:vpH];
        if (!m.visible) {
            [self hideImmediate];
            return;
        }
        // Zero-flash zoom-out: immediately yield to crisp Metal 2x Retina backdrop if ANY outer
        // unrasterized border would appear while zooming out.
        if (m.outside && m.z < _committedScale * 0.96) {
            [self hideForZoomOut];
            return;
        }
        // Scale-mismatch pop fix: NEVER mutate the live visible layer's scale while `_reanchoring`
        // is pending; presentation callback will apply committed scale + transform atomically.
        if (_reanchoring) {
            [self syncPauseState];
            return;
        }

        [self applyContentLayerMetrics:m vpW:vpW vpH:vpH];

        BOOL scaleSame = fabs(m.z - _committedScale) < 0.002;
        if (scaleSame) {
            // Pure pan at committed scale: move WebKit origin directly (0 new tile scale buckets).
            CGPoint nextOrigin = CGPointMake((CGFloat)m.clampX, (CGFloat)m.clampY);
            if (fabs(nextOrigin.x - _committedOrigin.x) >= 0.25 || fabs(nextOrigin.y - _committedOrigin.y) >= 0.25) {
                _committedOrigin = nextOrigin;
                [self applyPageScale:_committedScale origin:_committedOrigin];
                DLStageLayerMetrics updated = [self computeMetricsWithVpW:vpW vpH:vpH];
                if (updated.visible) [self applyContentLayerMetrics:updated vpW:vpW vpH:vpH];
            }
        } else {
            double now = dlNowSec();
            BOOL discreteJump = (now - _lastZoomChangeSec) > 0.090;
            _lastZoomChangeSec = now;
            double ratio = m.z / fmax(1.0, _committedScale);
            BOOL zoomInBand = (ratio >= DLVS_ZOOM_IN_BAND_RATIO);
            if (zoomInBand || (discreteJump && m.z >= _committedScale * 0.96)) {
                [self commitScale:m.z origin:CGPointMake((CGFloat)m.clampX, (CGFloat)m.clampY)];
            } else {
                [self scheduleSettleCommit];
            }
        }
        [self syncPauseState];
        return;
    }

    if (_revealing) return;

    // Ready-gated initial reveal: commit exact target scale+origin and keep opacity 0.001
    // until WebKit presents the exact crisp frame (0 blank flash, 0 stale-scale pop).
    double z = fmin(DLVS_MAX_ZOOM, fmax(1.0, _zoom));
    double sx = _panX + _frame->rect.origin.x * z;
    double sy = _panY + _frame->rect.origin.y * z;
    double sw = _frame->rect.size.width * z;
    double sh = _frame->rect.size.height * z;
    double vw = fmin(vpW, sx + sw) - fmax(0.0, sx);
    double vh = fmin(vpH, sy + sh) - fmax(0.0, sy);
    if (vw < 1.0 || vh < 1.0) return;

    double clampX = fmin(fmax(0.0, -sx), fmax(0.0, sw - vpW));
    double clampY = fmin(fmax(0.0, -sy), fmax(0.0, sh - vpH));
    _committedScale = z;
    _committedOrigin = CGPointMake((CGFloat)clampX, (CGFloat)clampY);
    _lastScaleCommitSec = dlNowSec();
    _lastZoomChangeSec = _lastScaleCommitSec;
    [self applyPageScale:_committedScale origin:_committedOrigin];
    DLStageLayerMetrics initM = [self computeMetricsWithVpW:vpW vpH:vpH];
    if (initM.visible) [self applyContentLayerMetrics:initM vpW:vpW vpH:vpH];

    _revealing = YES;
    uint64_t rGen = ++_revealGen;
    dlvsNoAnim(^{
        if (self->_viewHidden) {
            self->_viewHidden = NO;
            self->_webView.hidden = NO;
        }
        self->_webView.layer.opacity = 0.001f;
    });

    __weak DLVectorStageController *weakSelf = self;
    dlvsAfterPresentation(_webView, ^{
        DLVectorStageController *c = weakSelf;
        if (!c || !c->_webView || c->_revealGen != rGen || !c->_frameReady) return;
        c->_revealing = NO;
        if (!c->_active || c->_zoom <= DLVS_HIDE_ZOOM || !c->_frame) {
            [c hideImmediate];
            return;
        }
        double liveVpW = c.activeVpW, liveVpH = c.activeVpH;
        DLStageLayerMetrics lm = [c computeMetricsWithVpW:liveVpW vpH:liveVpH];
        if (!lm.visible) {
            [c hideImmediate];
            return;
        }
        if (lm.outside && lm.z < c->_committedScale * 0.96) {
            [c hideForZoomOut];
            return;
        }
        // If zoom moved significantly (>= 1.35x or <= 1/1.35x) while reveal was in flight,
        // re-commit immediately at the live zoom instead of revealing at a stale scale.
        double revealRatio = lm.z / fmax(1.0, c->_committedScale);
        if (revealRatio >= DLVS_REVEAL_STALE_RATIO || revealRatio <= (1.0 / DLVS_REVEAL_STALE_RATIO)) {
            [c applyCamera];
            return;
        }

        [c applyContentLayerMetrics:lm vpW:liveVpW vpH:liveVpH];
        c->_revealed = YES;
        gDlvsSwapCompletes++;
        dlvsNoAnim(^{
            if (c->_viewHidden) {
                c->_viewHidden = NO;
                c->_webView.hidden = NO;
            }
            c->_webView.layer.opacity = 1.0f;
        });
        [c hideUnderlyingWebViewForFrameId:c->_frame->frameId];
        if (fabs(lm.z - c->_committedScale) >= 0.002 || lm.outside) {
            [c scheduleSettleCommit];
        }
        [c syncPauseState];
    });
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    (void)navigation;
    if (webView != _webView || !_frame) return;
    [self applyFixedLayoutForCurrentFrameForce:YES];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    if (webView != _webView || !_frame) return;
    uint64_t gen = _loadGen;
    [self applyFixedLayoutForCurrentFrameForce:NO];

    _appliedPaused = NO;
    NSString *setupJs = [self metaJsForSpec:_frame includePause:NO paused:NO];
    NSString *readyJs = [NSString stringWithFormat:
        @"%@ " DL_JS_WAIT_RENDER_READY " return await __dlWaitReady(document, 240);", setupJs];

    __weak DLVectorStageController *weakSelf = self;
    [webView callAsyncJavaScript:readyJs arguments:nil inFrame:nil inContentWorld:WKContentWorld.pageWorld
               completionHandler:^(__unused id value, __unused NSError *err) {
        DLVectorStageController *c = weakSelf;
        if (!c || c->_loadGen != gen || !c->_webView || !c->_frame) return;
        [c applyFixedLayoutForCurrentFrameForce:NO];
        c->_frameReady = YES;
        [c applyCamera];
        [c syncPauseState];
    }];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)navigation; (void)error;
    if (webView != _webView) return;
    _frameReady = NO;
    [self hideImmediate];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)navigation; (void)error;
    if (webView != _webView) return;
    _frameReady = NO;
    [self hideImmediate];
}

- (void)syncFramesJson:(NSString *)framesJson {
    NSData *data = [framesJson dataUsingEncoding:NSUTF8StringEncoding];
    id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    DLStageFrameSpec *next = nil;
    if ([parsed isKindOfClass:NSArray.class] && ((NSArray *)parsed).count > 0) {
        id item = ((NSArray *)parsed).firstObject;
        if ([item isKindOfClass:NSDictionary.class]) {
            NSDictionary *d = (NSDictionary *)item;
            NSString *fid = [d[@"id"] isKindOfClass:NSString.class] ? d[@"id"] : nil;
            NSString *url = [d[@"url"] isKindOfClass:NSString.class] ? d[@"url"] : nil;
            if (fid.length > 0 && url.length > 0) {
                next = [DLStageFrameSpec new];
                next->frameId = [fid copy];
                next->url = [url copy];
                next->theme = [d[@"theme"] isKindOfClass:NSString.class] ? [d[@"theme"] copy] : @"";
                next->rect = CGRectMake([d[@"worldX"] doubleValue], [d[@"worldY"] doubleValue],
                                        [d[@"width"] doubleValue], [d[@"height"] doubleValue]);
                next->radius = [d[@"radius"] doubleValue];
                NSMutableArray<NSString *> *sels = [NSMutableArray array];
                if ([d[@"selectedSelectors"] isKindOfClass:NSArray.class]) {
                    for (id s in (NSArray *)d[@"selectedSelectors"]) {
                        if ([s isKindOfClass:NSString.class] && ((NSString *)s).length > 0) [sels addObject:s];
                    }
                } else if ([d[@"selectedSelector"] isKindOfClass:NSString.class] && ((NSString *)d[@"selectedSelector"]).length > 0) {
                    [sels addObject:d[@"selectedSelector"]];
                }
                next->selectedSelectors = sels;
                next->selKey = [sels componentsJoinedByString:@"\x1f"];
            }
        }
    }

    if (!next) {
        [self parkWebView];
        return;
    }

    DLStageFrameSpec *prev = _frame;
    BOOL urlChanged = (!_loadedUrl || ![_loadedUrl isEqualToString:next->url]);
    BOOL sizeChanged = (!prev || fabs(prev->rect.size.width - next->rect.size.width) >= 0.5 ||
                        fabs(prev->rect.size.height - next->rect.size.height) >= 0.5);
    BOOL metaChanged = (!prev || ![prev->theme isEqualToString:next->theme] || ![prev->selKey isEqualToString:next->selKey]);
    if (!prev || ![prev->frameId isEqualToString:next->frameId]) {
        _missingUnderlyingId = nil;
    }
    _frame = next;

    [self ensureWebView];
    if (!_webView) return;

    if (urlChanged) {
        [self hideImmediate];
        _frameReady = NO;
        _layoutApplied = NO;
        _committedScale = 1.0;
        _committedOrigin = CGPointZero;
        _loadedUrl = [next->url copy];
        _loadGen++;
        [self installViewportSizeShimForSpec:next];
        [self applyPageScale:1.0 origin:CGPointZero];
        NSURL *reqUrl = [NSURL URLWithString:next->url];
        if (reqUrl) [_webView loadRequest:[NSURLRequest requestWithURL:reqUrl]];
        return;
    }

    if (sizeChanged && _frameReady) [self applyFixedLayoutForCurrentFrameForce:NO];
    if (metaChanged && _frameReady) [self applyMetaToLoadedFrame];
    [self applyCamera];
}

- (void)updateCameraPanX:(double)panX panY:(double)panY zoom:(double)zoom vpW:(double)vpW vpH:(double)vpH active:(BOOL)active {
    double clampedZ = fmin(DLVS_MAX_ZOOM, zoom);
    _prevZoom = _hasCamera ? _zoom : clampedZ;
    _panX = panX;
    _panY = panY;
    _zoom = clampedZ;
    _vpW = vpW;
    _vpH = vpH;
    _active = active;
    _hasCamera = YES;
    gDlvsCamCalls++;
    gDlvsLastZoom = _zoom;
    [self applyCamera];
}

- (void)evalInFrame:(NSString *)frameId script:(NSString *)script {
    if (!script.length) return;
    if ([script containsString:@"__laneSetCanvasPaused"]) {
        if ([script containsString:@"(true)"]) { _externalPaused = YES; [self syncPauseState]; return; }
        if ([script containsString:@"(false)"]) { _externalPaused = NO; [self syncPauseState]; return; }
    }
    if (!_webView || !_frameReady || !_frame) return;
    if (frameId.length > 0 && ![_frame->frameId isEqualToString:frameId]) return;
    [_webView evaluateJavaScript:script completionHandler:nil];
}

- (void)teardown {
    _frame = nil;
    [_underlyingCache removeAllObjects];
    [self destroyWebView];
    _hostView = nil;
}

@end

static NSMutableDictionary<NSString *, DLVectorStageController *> *gDlvsControllers = nil;
static inline void dlvsRunOnMain(void (^block)(void)) {
    if (NSThread.isMainThread) block(); else dispatch_async(dispatch_get_main_queue(), block);
}

void dl_vector_stage_sync(const char *stageHostTestID, const char *originUrl, const char *framesJson) {
    (void)originUrl;
    if (!stageHostTestID || !framesJson) return;
    NSString *stageId = @(stageHostTestID), *json = @(framesJson);
    dlvsRunOnMain(^{
        if (!gDlvsControllers) gDlvsControllers = [NSMutableDictionary dictionary];
        DLVectorStageController *ctrl = gDlvsControllers[stageId];
        NSView *host = ctrl.hostView;
        if (!host || !host.window || ![host.accessibilityIdentifier isEqualToString:stageId]) {
            host = dlFindViewInAppWindows(stageId, NO);
        }
        if (!host) return;
        if (!ctrl) {
            ctrl = [[DLVectorStageController alloc] initWithHostView:host];
            gDlvsControllers[stageId] = ctrl;
        }
        [ctrl ensureAttachedToHost:host];
        [ctrl syncFramesJson:json];
    });
}

void dl_vector_stage_set_camera(const char *stageHostTestID, double panX, double panY, double zoom, double vpW, double vpH, bool active) {
    if (!stageHostTestID) return;
    NSString *stageId = @(stageHostTestID);
    dlvsRunOnMain(^{
        [gDlvsControllers[stageId] updateCameraPanX:panX panY:panY zoom:zoom vpW:vpW vpH:vpH active:(active ? YES : NO)];
    });
}

void dl_vector_stage_eval(const char *stageHostTestID, const char *frameId, const char *script) {
    if (!stageHostTestID || !script) return;
    if (frameId && strcmp(frameId, "__DL_PREWARM__") == 0) {
        NSString *stageId = @(stageHostTestID);
        dlvsRunOnMain(^{
            if (!gDlvsControllers) gDlvsControllers = [NSMutableDictionary dictionary];
            DLVectorStageController *ctrl = gDlvsControllers[stageId];
            NSView *host = ctrl.hostView;
            if (!host || !host.window || ![host.accessibilityIdentifier isEqualToString:stageId]) {
                host = dlFindViewInAppWindows(stageId, NO);
            }
            if (!host) return;
            if (!ctrl) {
                ctrl = [[DLVectorStageController alloc] initWithHostView:host];
                gDlvsControllers[stageId] = ctrl;
            }
            [ctrl ensureAttachedToHost:host];
            [ctrl ensureWebView];
        });
        return;
    }
    if (frameId && strcmp(frameId, "__DL_DESTROY_IDLE__") == 0) {
        NSString *stageId = @(stageHostTestID);
        dlvsRunOnMain(^{
            DLVectorStageController *ctrl = gDlvsControllers[stageId];
            if (ctrl) {
                [ctrl destroyWebView];
            }
        });
        return;
    }
    if (frameId && strcmp(frameId, "__DL_UNLOCK_120HZ__") == 0) {
        NSString *stageId = @(stageHostTestID);
        dlvsRunOnMain(^{
            [gDlvsControllers[stageId] unlockKnownWebViews];
        });
        return;
    }
    if (frameId && strcmp(frameId, "__DL_FOCUS_WEBVIEW__") == 0) {
        NSString *targetId = @(script);
        dlvsRunOnMain(^{
            NSView *host = dlFindViewInAppWindows(targetId, NO);
            WKWebView *wk = dlFindFirstWebView(host);
            if (wk && wk.hidden) dlvsNoAnim(^{ wk.hidden = NO; });
            if (wk && wk.window) [wk.window makeFirstResponder:wk];
            else if (host && host.window) [host.window makeFirstResponder:host];
        });
        return;
    }
    if (frameId && strcmp(frameId, "__DL_PERF_START__") == 0) {
        const char *reportDir = getenv("LANE_PERF_REPORT_DIR");
        if (reportDir && reportDir[0]) {
            NSString *cmd = @(script);
            dlvsRunOnMain(^{ dlPerfStartFromJson(cmd); });
        }
        return;
    }
    NSString *stageId = @(stageHostTestID), *fid = frameId ? @(frameId) : @"", *js = @(script);
    dlvsRunOnMain(^{ [gDlvsControllers[stageId] evalInFrame:fid script:js]; });
}

void dl_vector_stage_destroy(const char *stageHostTestID) {
    if (!stageHostTestID) return;
    NSString *stageId = @(stageHostTestID);
    dlvsRunOnMain(^{
        DLVectorStageController *ctrl = gDlvsControllers[stageId];
        if (ctrl) {
            [ctrl teardown];
            [gDlvsControllers removeObjectForKey:stageId];
        }
    });
}
