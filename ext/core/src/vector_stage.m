#import <QuartzCore/QuartzCore.h>
#import <malloc/malloc.h>
#import <math.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <stdbool.h>
#import "canvas_metal.h"
#import "native_common.h"

// Native macOS 120Hz Multi-Frame Direct Vector Stage (`VectorStage` v6):
// Coordinates up to `VS_MAX_SLOTS = 4` concurrent `VectorStageSlot` WKWebViews directly
// over `MetalCanvasView`'s 2x Retina tile pyramid so zoomed-in multi-screen views (e.g.
// 2-4 mobile screens side by side at 100%-500% zoom) render simultaneously as crisp vector
// DOM/text with atomic single-CATransaction camera fan-out:
// - Zoom-out zero-flash protocol: the instant zooming out exposes any unrasterized outer
//   border (`outside && z < _committedScale * 0.96`), that slot's `_webView` hides in full
//   in 1 atomic CATransaction (`opacity = 0`), exposing the 100%-covered Metal 2x Retina
//   backdrop with 0 shrinking sharp center island, 0 blurry borders, and 0 scale-mismatch pops.
// - Zoom-in re-commit protocol: while `_reanchoring` is pending (`ratio >= 1.65`), never
//   mutates the live visible layer's scale; updates `_committedScale`/`_committedOrigin` +
//   CALayer geometry atomically inside `_doAfterNextPresentationUpdate:` with generation guard.
// - Sticky slot matching + giant-frame guard (`>= 2,500,000 px^2` -> cap to 1 slot) + lazy
//   WebView allocation (`__PREWARM__` prewarms only slot 0).
// - Zero AppKit full-tree NSView DFS: unlocks 120Hz directly on stage/cached WebViews and
//   caches underlying WKWebViews weakly by frameId in a shared NSMapTable.

@interface WKWebView (StagePrivate)
- (void)_doAfterNextPresentationUpdate:(void (^)(void))updateBlock;
- (void)_setLayoutMode:(NSUInteger)mode;
- (void)_setFixedLayoutSize:(CGSize)size;
- (void)_setViewportSizeForCSSViewportUnits:(CGSize)size;
- (void)_setPageScale:(CGFloat)scale withOrigin:(CGPoint)origin;
@end

static const NSUInteger VS_MAX_SLOTS = 4;
static const double VS_GIANT_FRAME_AREA = 2500000.0;
static const double VS_REVEAL_ZOOM = 0.999;
static const double VS_HIDE_ZOOM = 0.995;
static const double VS_MAX_ZOOM = 64.0;
static const double VS_ZOOM_IN_BAND_RATIO = 1.65;
static const double VS_REVEAL_STALE_RATIO = 1.35;
static const NSUInteger VS_LAYOUT_MODE_FIXED = 1;

typedef struct {
    BOOL visible;
    BOOL outside;
    double z;
    double sx, sy, sw, sh;
    double vx0, vy0, vx1, vy1, vw, vh;
    double clampX, clampY;
    double cs, k, bx, by, bw, bh;
} StageLayerMetrics;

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

@interface VectorStageWebView : WKWebView
@end
@implementation VectorStageWebView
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

@interface StageFrameSpec : NSObject {
@public
    NSString *frameId, *url, *theme, *selKey;
    NSArray<NSString *> *selectedSelectors;
    CGRect rect;
    double radius;
}
@end
@implementation StageFrameSpec
@end

@class VectorStageSlot;

@interface VectorStageController : NSObject
@property (nonatomic, weak, readonly) NSView *hostView;
@property (nonatomic, strong, readonly) NSMapTable<NSString *, WKWebView *> *underlyingCache;
@property (nonatomic, readonly) double panX;
@property (nonatomic, readonly) double panY;
@property (nonatomic, readonly) double zoom;
@property (nonatomic, readonly) double prevZoom;
@property (nonatomic, readonly) double activeVpW;
@property (nonatomic, readonly) double activeVpH;
@property (nonatomic, readonly) BOOL active;
@property (nonatomic, readonly) BOOL hasCamera;
@property (nonatomic, readonly) BOOL externalPaused;
- (instancetype)initWithHostView:(NSView *)hostView;
- (void)ensureAttachedToHost:(NSView *)host;
- (void)prewarmPrimarySlot;
- (void)destroyIdleWebViews;
- (void)unlockKnownWebViews;
- (void)syncFramesJson:(NSString *)framesJson;
- (void)updateCameraPanX:(double)panX panY:(double)panY zoom:(double)zoom vpW:(double)vpW vpH:(double)vpH active:(BOOL)active;
- (void)evalInFrame:(NSString *)frameId script:(NSString *)script;
- (void)teardown;
@end

@interface VectorStageSlot : NSObject <WKNavigationDelegate>
@property (nonatomic, strong, readonly) StageFrameSpec *frame;
@property (nonatomic, copy, readonly) NSString *loadedUrl;
@property (nonatomic, readonly) BOOL hasWebView;
@property (nonatomic, readonly) BOOL hasActiveFrame;
- (instancetype)initWithOwner:(VectorStageController *)owner;
- (void)ensureAttachedToHost:(NSView *)host force:(BOOL)force;
- (void)ensureWebView;
- (void)bringWebViewToFrontInHost;
- (void)clearMissingUnderlyingCache;
- (void)unlockKnownWebViews;
- (void)assignFrame:(StageFrameSpec *)next;
- (void)applyCamera;
- (void)syncPauseState;
- (BOOL)matchesFrameIdForEval:(NSString *)frameId;
- (void)evaluateScript:(NSString *)script;
- (void)parkWebView;
- (void)destroyWebView;
- (void)cancelSettleTimer;
@end

@implementation VectorStageSlot {
    __weak VectorStageController *_owner;
    VectorStageWebView *_webView;
    __weak CALayer *_contentLayer;
    __weak WKWebView *_hiddenUnderlyingWebView;
    NSString *_missingUnderlyingId;
    StageFrameSpec *_frame;
    NSString *_loadedUrl;
    WKNavigation *_activeNav;
    CGSize _lastHostSize, _appliedLayoutSize, _appliedViewportUnits;
    double _committedScale, _lastZoomChangeSec, _lastScaleCommitSec;
    CGPoint _committedOrigin;
    NSTimer *_settleTimer;
    BOOL _frameReady, _layoutApplied, _revealed, _revealing, _viewHidden, _reanchoring;
    BOOL _suppressedByZoomOut, _appliedPaused;
    uint64_t _loadGen, _revealGen, _reanchorGen;
}

- (StageFrameSpec *)frame { return _frame; }
- (NSString *)loadedUrl { return _loadedUrl; }
- (BOOL)hasWebView { return _webView != nil; }
- (BOOL)hasActiveFrame { return _frame != nil; }

- (instancetype)initWithOwner:(VectorStageController *)owner {
    if ((self = [super init])) {
        _owner = owner;
        _viewHidden = YES;
        _appliedPaused = NO;
        _committedScale = 1.0;
        _committedOrigin = CGPointZero;
    }
    return self;
}

- (void)dealloc {
    if (_settleTimer) {
        [_settleTimer invalidate];
        _settleTimer = nil;
    }
    if (_webView) {
        _webView.navigationDelegate = nil;
    }
}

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
        unregisterDraggedTypesRecursive(uw);
    }
}

- (void)unlockKnownWebViews {
    dlvsUnlockWebView120Hz(_webView);
    dlvsUnlockWebView120Hz(_hiddenUnderlyingWebView);
    unregisterDraggedTypesRecursive(_webView);
    unregisterDraggedTypesRecursive(_hiddenUnderlyingWebView);
}

// Weak-cached O(1) lookup of underlying live WKWebView (never suppresses Metal canvas).
- (void)hideUnderlyingWebViewForFrameId:(NSString *)frameId {
    VectorStageController *owner = _owner;
    if (!owner) return;
    NSString *targetId = dlvsUnderlyingWebViewId(frameId);
    if (!targetId.length) return;

    NSMapTable<NSString *, WKWebView *> *cache = owner.underlyingCache;
    WKWebView *uw = [cache objectForKey:targetId];
    if (uw && !uw.window) {
        [cache removeObjectForKey:targetId];
        uw = nil;
    }
    if (!uw) {
        if ([_missingUnderlyingId isEqualToString:targetId]) return;
        NSView *host = findViewInAppWindows(targetId, NO);
        uw = findFirstWebView(host);
        if (uw && uw != _webView && ![uw isKindOfClass:VectorStageWebView.class]) {
            [cache setObject:uw forKey:targetId];
            dlvsUnlockWebView120Hz(uw);
            unregisterDraggedTypesRecursive(uw);
            _missingUnderlyingId = nil;
        } else {
            _missingUnderlyingId = [targetId copy];
            return;
        }
    }
    if (!uw || uw == _webView || [uw isKindOfClass:VectorStageWebView.class]) return;
    if (_hiddenUnderlyingWebView && _hiddenUnderlyingWebView != uw) {
        [self restoreUnderlyingWebView];
    }
    _hiddenUnderlyingWebView = uw;
    if (!uw.hidden) {
        dlvsNoAnim(^{ uw.hidden = YES; });
    }
}

- (void)ensureAttachedToHost:(NSView *)host force:(BOOL)force {
    if (!host || !_webView) {
        if (force) _lastHostSize = CGSizeZero;
        return;
    }
    if (!force && _webView.superview == host) return;
    host.wantsLayer = YES;
    host.layer.masksToBounds = YES;
    [_webView removeFromSuperview];
    NSRect b = host.bounds;
    if (b.size.width >= 1.0 && b.size.height >= 1.0) _webView.frame = b;
    [host addSubview:_webView];
    _contentLayer = nil;
    _lastHostSize = CGSizeZero;
}

- (void)ensureWebView {
    VectorStageController *owner = _owner;
    NSView *hostView = owner.hostView;
    if (_webView || !hostView) return;
    hostView.wantsLayer = YES;
    hostView.layer.masksToBounds = YES;

    WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
    static WKWebsiteDataStore *sSharedStageDataStore = nil;
    static dispatch_once_t sStageStoreOnce;
    dispatch_once(&sStageStoreOnce, ^{ sSharedStageDataStore = [WKWebsiteDataStore nonPersistentDataStore]; });
    cfg.websiteDataStore = sSharedStageDataStore;
    dlvsDisable60FpsCap(cfg.preferences);

    NSRect b = hostView.bounds;
    NSRect initFrame = (b.size.width >= 1.0 && b.size.height >= 1.0) ? b : NSMakeRect(0, 0, 1.0, 1.0);
    VectorStageWebView *web = [[VectorStageWebView alloc] initWithFrame:initFrame configuration:cfg];
    dlvsUnlockWebView120Hz(web);
    unregisterDraggedTypesRecursive(web);
    web.autoresizingMask = 0;
    web.allowsMagnification = YES;
    web.hidden = YES;
    web.navigationDelegate = self;
    @try { [web setValue:@NO forKey:@"drawsBackground"]; } @catch (NSException *e) { (void)e; }
    web.wantsLayer = YES;
    web.layer.masksToBounds = YES;
    web.layer.opacity = 0.0f;
    [hostView addSubview:web];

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

- (void)installViewportSizeShimForSpec:(StageFrameSpec *)spec {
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

- (void)bringWebViewToFrontInHost {
    NSView *host = _owner.hostView;
    if (!host || !_webView || _webView.superview != host) return;
    [host addSubview:_webView positioned:NSWindowAbove relativeTo:nil];
}

- (void)clearMissingUnderlyingCache {
    _missingUnderlyingId = nil;
}

- (void)parkWebView {
    [self cancelSettleTimer];
    [self restoreUnderlyingWebView];
    _loadGen++;
    _revealGen++;
    _reanchorGen++;
    _frame = nil;
    _activeNav = nil;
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
    _frame = nil;
    _activeNav = nil;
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
    _lastHostSize = CGSizeZero;
    _viewHidden = YES;
    if (_webView) {
        _webView.navigationDelegate = nil;
        [_webView stopLoading];
        [_webView loadHTMLString:@"" baseURL:nil];
        [_webView removeFromSuperview];
        _webView = nil;
        malloc_zone_pressure_relief(NULL, 0);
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
        [_webView _setLayoutMode:VS_LAYOUT_MODE_FIXED];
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
// and schedules a clean settled reveal if zoom stops >= VS_REVEAL_ZOOM.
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
    VectorStageController *owner = _owner;
    if (owner && owner.zoom >= VS_REVEAL_ZOOM) {
        [self scheduleSettleCommit];
    } else {
        _suppressedByZoomOut = NO;
    }
}

- (void)syncPauseState {
    VectorStageController *owner = _owner;
    if (!owner || !_webView || !_frameReady) return;
    BOOL wantPaused = (!_revealed || !owner.active || owner.externalPaused);
    if (wantPaused == _appliedPaused) return;
    _appliedPaused = wantPaused;
    NSString *js = wantPaused
        ? @"window.__laneSetCanvasPaused&&window.__laneSetCanvasPaused(true);"
        : @"window.__laneSetCanvasPaused&&window.__laneSetCanvasPaused(false);";
    [_webView evaluateJavaScript:js completionHandler:nil];
}

- (NSString *)metaJsForSpec:(StageFrameSpec *)spec includePause:(BOOL)includePause paused:(BOOL)paused {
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
    VectorStageController *owner = _owner;
    if (!owner || !_webView || !_frameReady || !_frame) return;
    BOOL wantPaused = (!_revealed || !owner.active || owner.externalPaused);
    _appliedPaused = wantPaused;
    [_webView evaluateJavaScript:[self metaJsForSpec:_frame includePause:YES paused:wantPaused] completionHandler:nil];
}

- (void)syncBoundsIfNeeded {
    NSView *hostView = _owner.hostView;
    if (!hostView || !_webView) return;
    CGSize sz = hostView.bounds.size;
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
- (StageLayerMetrics)computeMetricsWithVpW:(double)vpW vpH:(double)vpH {
    StageLayerMetrics m = {0};
    VectorStageController *owner = _owner;
    if (!owner || !_webView || !_frame) return m;
    m.z = fmin(VS_MAX_ZOOM, fmax(1.0, owner.zoom));
    m.sx = owner.panX + _frame->rect.origin.x * m.z;
    m.sy = owner.panY + _frame->rect.origin.y * m.z;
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

- (void)applyContentLayerMetrics:(StageLayerMetrics)m vpW:(double)vpW vpH:(double)vpH {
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
    __weak VectorStageSlot *weakSelf = self;
    _settleTimer = [NSTimer scheduledTimerWithTimeInterval:0.055 repeats:NO block:^(__unused NSTimer *t) {
        VectorStageSlot *s = weakSelf;
        if (!s) return;
        s->_settleTimer = nil;
        VectorStageController *owner = s->_owner;
        if (!owner || !owner.active || !s->_frameReady || !s->_frame || !s->_webView) return;
        if (s->_suppressedByZoomOut) {
            s->_suppressedByZoomOut = NO;
            if (owner.zoom >= VS_REVEAL_ZOOM) {
                [s applyCamera];
            }
            return;
        }
        if (!s->_revealed) return;
        if (s->_reanchoring) { [s scheduleSettleCommit]; return; }
        double vpW = owner.activeVpW, vpH = owner.activeVpH;
        StageLayerMetrics m = [s computeMetricsWithVpW:vpW vpH:vpH];
        if (!m.visible) { [s hideImmediate]; return; }
        if (m.outside && m.z < s->_committedScale * 0.96) {
            [s hideForZoomOut];
            return;
        }
        if (fabs(m.z - s->_committedScale) >= 0.002 || m.outside) {
            [s commitScale:m.z origin:CGPointMake((CGFloat)m.clampX, (CGFloat)m.clampY)];
        }
    }];
}

- (void)commitScale:(double)targetScale origin:(CGPoint)targetOrigin {
    if (!_webView || !_frameReady || _reanchoring) return;
    [self cancelSettleTimer];
    _reanchoring = YES;
    _lastScaleCommitSec = nowSec();
    uint64_t rGen = ++_reanchorGen;
    [self applyPageScale:targetScale origin:targetOrigin];

    __weak VectorStageSlot *weakSelf = self;
    dlvsAfterPresentation(_webView, ^{
        VectorStageSlot *s = weakSelf;
        if (!s || !s->_webView || s->_reanchorGen != rGen || !s->_frameReady) return;
        s->_reanchoring = NO;
        s->_committedScale = targetScale;
        s->_committedOrigin = targetOrigin;
        gVsSwapCompletes++;
        VectorStageController *owner = s->_owner;
        if (!owner || !s->_revealed || !owner.active || !s->_frame || owner.zoom <= VS_HIDE_ZOOM) {
            [s hideImmediate];
            return;
        }
        double vpW = owner.activeVpW, vpH = owner.activeVpH;
        StageLayerMetrics m = [s computeMetricsWithVpW:vpW vpH:vpH];
        if (!m.visible) {
            [s hideImmediate];
            return;
        }
        if (m.outside && m.z < s->_committedScale * 0.96) {
            [s hideForZoomOut];
            return;
        }
        [s applyContentLayerMetrics:m vpW:vpW vpH:vpH];
        double ratio = m.z / fmax(1.0, s->_committedScale);
        if (ratio >= VS_ZOOM_IN_BAND_RATIO) {
            [s commitScale:m.z origin:CGPointMake((CGFloat)m.clampX, (CGFloat)m.clampY)];
        } else if (fabs(m.z - s->_committedScale) >= 0.002 || m.outside) {
            [s scheduleSettleCommit];
        }
    });
}

- (void)applyCamera {
    VectorStageController *owner = _owner;
    if (!owner || !owner.hasCamera || !owner.active || !_frame || !_webView || !_frameReady) {
        if (_revealed || _revealing || _suppressedByZoomOut) [self hideImmediate];
        return;
    }
    [self syncBoundsIfNeeded];
    double vpW = owner.activeVpW, vpH = owner.activeVpH;
    if (vpW < 16.0 || vpH < 16.0) return;

    double zoom = owner.zoom;
    double prevZoom = owner.prevZoom;
    BOOL shouldShow = (_revealed || _revealing) ? (zoom > VS_HIDE_ZOOM) : (zoom >= VS_REVEAL_ZOOM);
    if (!shouldShow) {
        if (_revealed || _revealing || _suppressedByZoomOut) [self hideImmediate];
        return;
    }

    // While suppressed during zoom-out, stay hidden until zoom stops (55ms settle) or reverses IN
    if (_suppressedByZoomOut) {
        if (prevZoom > 0.0 && zoom > prevZoom + 1e-4) {
            _suppressedByZoomOut = NO;
            [self cancelSettleTimer];
        } else {
            [self scheduleSettleCommit];
            return;
        }
    }

    if (_revealed) {
        StageLayerMetrics m = [self computeMetricsWithVpW:vpW vpH:vpH];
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
                StageLayerMetrics updated = [self computeMetricsWithVpW:vpW vpH:vpH];
                if (updated.visible) [self applyContentLayerMetrics:updated vpW:vpW vpH:vpH];
            }
        } else {
            double now = nowSec();
            BOOL discreteJump = (now - _lastZoomChangeSec) > 0.090;
            _lastZoomChangeSec = now;
            double ratio = m.z / fmax(1.0, _committedScale);
            BOOL zoomInBand = (ratio >= VS_ZOOM_IN_BAND_RATIO);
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
    double z = fmin(VS_MAX_ZOOM, fmax(1.0, zoom));
    double sx = owner.panX + _frame->rect.origin.x * z;
    double sy = owner.panY + _frame->rect.origin.y * z;
    double sw = _frame->rect.size.width * z;
    double sh = _frame->rect.size.height * z;
    double vw = fmin(vpW, sx + sw) - fmax(0.0, sx);
    double vh = fmin(vpH, sy + sh) - fmax(0.0, sy);
    if (vw < 1.0 || vh < 1.0) return;

    double clampX = fmin(fmax(0.0, -sx), fmax(0.0, sw - vpW));
    double clampY = fmin(fmax(0.0, -sy), fmax(0.0, sh - vpH));
    _committedScale = z;
    _committedOrigin = CGPointMake((CGFloat)clampX, (CGFloat)clampY);
    _lastScaleCommitSec = nowSec();
    _lastZoomChangeSec = _lastScaleCommitSec;
    [self applyPageScale:_committedScale origin:_committedOrigin];
    StageLayerMetrics initM = [self computeMetricsWithVpW:vpW vpH:vpH];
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

    __weak VectorStageSlot *weakSelf = self;
    dlvsAfterPresentation(_webView, ^{
        VectorStageSlot *s = weakSelf;
        if (!s || !s->_webView || s->_revealGen != rGen || !s->_frameReady) return;
        s->_revealing = NO;
        VectorStageController *liveOwner = s->_owner;
        if (!liveOwner || !liveOwner.active || liveOwner.zoom <= VS_HIDE_ZOOM || !s->_frame) {
            [s hideImmediate];
            return;
        }
        double liveVpW = liveOwner.activeVpW, liveVpH = liveOwner.activeVpH;
        StageLayerMetrics lm = [s computeMetricsWithVpW:liveVpW vpH:liveVpH];
        if (!lm.visible) {
            [s hideImmediate];
            return;
        }
        if (lm.outside && lm.z < s->_committedScale * 0.96) {
            [s hideForZoomOut];
            return;
        }
        // If zoom moved significantly (>= 1.35x or <= 1/1.35x) while reveal was in flight,
        // re-commit immediately at the live zoom instead of revealing at a stale scale.
        double revealRatio = lm.z / fmax(1.0, s->_committedScale);
        if (revealRatio >= VS_REVEAL_STALE_RATIO || revealRatio <= (1.0 / VS_REVEAL_STALE_RATIO)) {
            [s applyCamera];
            return;
        }

        [s applyContentLayerMetrics:lm vpW:liveVpW vpH:liveVpH];
        s->_revealed = YES;
        gVsSwapCompletes++;
        dlvsNoAnim(^{
            if (s->_viewHidden) {
                s->_viewHidden = NO;
                s->_webView.hidden = NO;
            }
            s->_webView.layer.opacity = 1.0f;
        });
        [s hideUnderlyingWebViewForFrameId:s->_frame->frameId];
        if (fabs(lm.z - s->_committedScale) >= 0.002 || lm.outside) {
            [s scheduleSettleCommit];
        }
        [s syncPauseState];
    });
}

- (void)assignFrame:(StageFrameSpec *)next {
    if (!next) {
        [self parkWebView];
        return;
    }

    StageFrameSpec *prev = _frame;
    BOOL urlChanged = (!_loadedUrl || ![_loadedUrl isEqualToString:next->url]);
    BOOL frameIdChanged = (!prev || ![prev->frameId isEqualToString:next->frameId]);
    BOOL sizeChanged = (!prev || fabs(prev->rect.size.width - next->rect.size.width) >= 0.5 ||
                        fabs(prev->rect.size.height - next->rect.size.height) >= 0.5);
    BOOL metaChanged = (!prev || ![prev->theme isEqualToString:next->theme] || ![prev->selKey isEqualToString:next->selKey]);
    if (frameIdChanged) {
        if (prev && _hiddenUnderlyingWebView) {
            [self restoreUnderlyingWebView];
        }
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
        _activeNav = nil;
        _loadGen++;
        [self installViewportSizeShimForSpec:next];
        [self applyPageScale:1.0 origin:CGPointZero];
        NSURL *reqUrl = [NSURL URLWithString:next->url];
        if (!reqUrl) {
            NSString *escaped = [next->url stringByAddingPercentEncodingWithAllowedCharacters:NSCharacterSet.URLQueryAllowedCharacterSet];
            if (escaped) reqUrl = [NSURL URLWithString:escaped];
        }
        if (reqUrl) {
            _loadedUrl = [next->url copy];
            _activeNav = [_webView loadRequest:[NSURLRequest requestWithURL:reqUrl]];
        } else {
            _loadedUrl = nil;
        }
        return;
    }

    if (sizeChanged && _frameReady) [self applyFixedLayoutForCurrentFrameForce:NO];
    if (metaChanged && _frameReady) [self applyMetaToLoadedFrame];
    if (frameIdChanged && _revealed) [self hideUnderlyingWebViewForFrameId:next->frameId];
    [self applyCamera];
    [self syncPauseState];
}

- (BOOL)matchesFrameIdForEval:(NSString *)frameId {
    if (!_webView || !_frameReady || !_frame) return NO;
    if (frameId.length > 0 && ![_frame->frameId isEqualToString:frameId]) return NO;
    return YES;
}

- (void)evaluateScript:(NSString *)script {
    if (!_webView || !_frameReady || !_frame || !script.length) return;
    [_webView evaluateJavaScript:script completionHandler:nil];
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    if (webView != _webView || !_frame || !_activeNav || navigation != _activeNav) return;
    [self applyFixedLayoutForCurrentFrameForce:YES];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    if (webView != _webView || !_frame || !_activeNav || navigation != _activeNav) return;
    uint64_t gen = _loadGen;
    [self applyFixedLayoutForCurrentFrameForce:NO];

    _appliedPaused = NO;
    NSString *setupJs = [self metaJsForSpec:_frame includePause:NO paused:NO];
    NSString *readyJs = [NSString stringWithFormat:
        @"%@ " JS_WAIT_RENDER_READY " return await __waitRenderReady(document, 240);", setupJs];
    NSString *appliedTheme = [_frame->theme copy];
    NSString *appliedSelKey = [_frame->selKey copy];

    __weak VectorStageSlot *weakSelf = self;
    [webView callAsyncJavaScript:readyJs arguments:nil inFrame:nil inContentWorld:WKContentWorld.pageWorld
               completionHandler:^(__unused id value, __unused NSError *err) {
        VectorStageSlot *s = weakSelf;
        if (!s || s->_loadGen != gen || !s->_webView || !s->_frame) return;
        [s applyFixedLayoutForCurrentFrameForce:NO];
        s->_frameReady = YES;
        if (![s->_frame->theme isEqualToString:appliedTheme] ||
            ![s->_frame->selKey isEqualToString:appliedSelKey]) {
            [s applyMetaToLoadedFrame];
        }
        [s applyCamera];
        [s syncPauseState];
    }];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)error;
    if (webView != _webView || !_activeNav || navigation != _activeNav) return;
    _activeNav = nil;
    _frameReady = NO;
    [self hideImmediate];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)error;
    if (webView != _webView || !_activeNav || navigation != _activeNav) return;
    _activeNav = nil;
    _frameReady = NO;
    [self hideImmediate];
}

@end

@implementation VectorStageController {
    __weak NSView *_hostView;
    NSMapTable<NSString *, WKWebView *> *_underlyingCache;
    NSMutableArray<VectorStageSlot *> *_slots;
    double _panX, _panY, _zoom, _prevZoom, _vpW, _vpH;
    BOOL _active, _hasCamera, _externalPaused;
}

- (NSView *)hostView { return _hostView; }
- (NSMapTable<NSString *, WKWebView *> *)underlyingCache { return _underlyingCache; }
- (double)panX { return _panX; }
- (double)panY { return _panY; }
- (double)zoom { return _zoom; }
- (double)prevZoom { return _prevZoom; }
- (double)activeVpW { return _hostView ? _hostView.bounds.size.width : _vpW; }
- (double)activeVpH { return _hostView ? _hostView.bounds.size.height : _vpH; }
- (BOOL)active { return _active; }
- (BOOL)hasCamera { return _hasCamera; }
- (BOOL)externalPaused { return _externalPaused; }

- (instancetype)initWithHostView:(NSView *)hostView {
    if ((self = [super init])) {
        _hostView = hostView;
        _underlyingCache = [NSMapTable strongToWeakObjectsMapTable];
        _slots = [NSMutableArray arrayWithCapacity:VS_MAX_SLOTS];
    }
    return self;
}

- (void)dealloc {
    for (VectorStageSlot *slot in _slots) {
        [slot cancelSettleTimer];
    }
}

- (void)ensureAttachedToHost:(NSView *)host {
    if (!host) return;
    if (host.window) {
        maybe_move_window_to_secondary_display((__bridge void *)host.window);
    }
    BOOL hostChanged = (_hostView != host);
    if (hostChanged) {
        _hostView = host;
        host.wantsLayer = YES;
        host.layer.masksToBounds = YES;
    }
    for (VectorStageSlot *slot in _slots) {
        [slot ensureAttachedToHost:host force:hostChanged];
    }
}

- (void)prewarmPrimarySlot {
    if (_slots.count == 0) {
        [_slots addObject:[[VectorStageSlot alloc] initWithOwner:self]];
    }
    [_slots.firstObject ensureWebView];
}

- (void)destroyIdleWebViews {
    for (VectorStageSlot *slot in _slots) {
        [slot destroyWebView];
    }
    [_slots removeAllObjects];
}

- (void)unlockKnownWebViews {
    for (VectorStageSlot *slot in _slots) {
        [slot unlockKnownWebViews];
    }
    for (WKWebView *wv in _underlyingCache.objectEnumerator) {
        dlvsUnlockWebView120Hz(wv);
        unregisterDraggedTypesRecursive(wv);
    }
}

- (void)syncFramesJson:(NSString *)framesJson {
    NSData *data = [framesJson dataUsingEncoding:NSUTF8StringEncoding];
    id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;

    NSMutableArray<StageFrameSpec *> *parsedSpecs = [NSMutableArray array];
    BOOL hasGiantFrame = NO;
    if ([parsed isKindOfClass:NSArray.class]) {
        NSMutableSet<NSString *> *seenIds = [NSMutableSet set];
        for (id item in (NSArray *)parsed) {
            if (![item isKindOfClass:NSDictionary.class]) continue;
            NSDictionary *d = (NSDictionary *)item;
            NSString *fid = [d[@"id"] isKindOfClass:NSString.class] ? d[@"id"] : nil;
            NSString *url = [d[@"url"] isKindOfClass:NSString.class] ? d[@"url"] : nil;
            if (fid.length == 0 || url.length == 0 || [seenIds containsObject:fid]) continue;
            [seenIds addObject:fid];

            StageFrameSpec *spec = [StageFrameSpec new];
            spec->frameId = [fid copy];
            spec->url = [url copy];
            spec->theme = [d[@"theme"] isKindOfClass:NSString.class] ? [d[@"theme"] copy] : @"";
            spec->rect = CGRectMake([d[@"worldX"] doubleValue], [d[@"worldY"] doubleValue],
                                    [d[@"width"] doubleValue], [d[@"height"] doubleValue]);
            spec->radius = [d[@"radius"] doubleValue];
            NSMutableArray<NSString *> *sels = [NSMutableArray array];
            if ([d[@"selectedSelectors"] isKindOfClass:NSArray.class]) {
                for (id s in (NSArray *)d[@"selectedSelectors"]) {
                    if ([s isKindOfClass:NSString.class] && ((NSString *)s).length > 0) [sels addObject:s];
                }
            } else if ([d[@"selectedSelector"] isKindOfClass:NSString.class] && ((NSString *)d[@"selectedSelector"]).length > 0) {
                [sels addObject:d[@"selectedSelector"]];
            }
            spec->selectedSelectors = sels;
            spec->selKey = [sels componentsJoinedByString:@"\x1f"];

            if (spec->rect.size.width * spec->rect.size.height >= VS_GIANT_FRAME_AREA) {
                hasGiantFrame = YES;
            }
            [parsedSpecs addObject:spec];
        }
    }

    if (parsedSpecs.count == 0) {
        for (VectorStageSlot *slot in _slots) {
            [slot parkWebView];
        }
        return;
    }

    NSUInteger maxSpecs = hasGiantFrame ? 1 : VS_MAX_SLOTS;
    NSUInteger targetCount = MIN(parsedSpecs.count, maxSpecs);
    NSArray<StageFrameSpec *> *targetSpecs = (targetCount < parsedSpecs.count)
        ? [parsedSpecs subarrayWithRange:NSMakeRange(0, targetCount)]
        : parsedSpecs;

    uint32_t specMatchedMask = 0;
    NSMutableSet<VectorStageSlot *> *matchedSlots = [NSMutableSet setWithCapacity:targetCount];
    NSMutableArray<VectorStageSlot *> *assignSlots = [NSMutableArray arrayWithCapacity:targetCount];
    NSMutableArray<StageFrameSpec *> *assignSpecs = [NSMutableArray arrayWithCapacity:targetCount];

    // Pass 1a: Sticky match by exact frameId (zero reload when neighbors enter/leave).
    for (NSUInteger i = 0; i < targetCount; i++) {
        StageFrameSpec *spec = targetSpecs[i];
        for (VectorStageSlot *slot in _slots) {
            if ([matchedSlots containsObject:slot]) continue;
            StageFrameSpec *cur = slot.frame;
            if (cur && [cur->frameId isEqualToString:spec->frameId]) {
                specMatchedMask |= (1u << i);
                [matchedSlots addObject:slot];
                [assignSlots addObject:slot];
                [assignSpecs addObject:spec];
                break;
            }
        }
    }

    // Pass 1b: Sticky match remaining specs by already-loaded URL (avoids unnecessary reload).
    for (NSUInteger i = 0; i < targetCount; i++) {
        if (specMatchedMask & (1u << i)) continue;
        StageFrameSpec *spec = targetSpecs[i];
        for (VectorStageSlot *slot in _slots) {
            if ([matchedSlots containsObject:slot]) continue;
            NSString *loadedUrl = slot.loadedUrl;
            if (loadedUrl.length > 0 && [loadedUrl isEqualToString:spec->url]) {
                specMatchedMask |= (1u << i);
                [matchedSlots addObject:slot];
                [assignSlots addObject:slot];
                [assignSpecs addObject:spec];
                break;
            }
        }
    }

    // Pass 2: Assign remaining specs to unassigned existing slots (preferring a slot with a
    // live WebView already created), lazily allocating a new slot only up to VS_MAX_SLOTS.
    for (NSUInteger i = 0; i < targetCount; i++) {
        if (specMatchedMask & (1u << i)) continue;
        StageFrameSpec *spec = targetSpecs[i];
        VectorStageSlot *chosen = nil;

        for (VectorStageSlot *slot in _slots) {
            if (![matchedSlots containsObject:slot] && !slot.hasActiveFrame && slot.hasWebView) {
                chosen = slot;
                break;
            }
        }
        if (!chosen) {
            for (VectorStageSlot *slot in _slots) {
                if (![matchedSlots containsObject:slot] && slot.hasWebView) {
                    chosen = slot;
                    break;
                }
            }
        }
        if (!chosen) {
            for (VectorStageSlot *slot in _slots) {
                if (![matchedSlots containsObject:slot]) {
                    chosen = slot;
                    break;
                }
            }
        }
        if (!chosen && _slots.count < VS_MAX_SLOTS) {
            chosen = [[VectorStageSlot alloc] initWithOwner:self];
            [_slots addObject:chosen];
        }
        if (chosen) {
            specMatchedMask |= (1u << i);
            [matchedSlots addObject:chosen];
            [assignSlots addObject:chosen];
            [assignSpecs addObject:spec];
        }
    }

    // Pass 3: Park any remaining slots not matched in this sync.
    for (VectorStageSlot *slot in _slots) {
        if (![matchedSlots containsObject:slot]) {
            [slot parkWebView];
        }
    }

    // Assign specs and sync camera + pause state across matched slots atomically.
    dlvsNoAnim(^{
        for (NSUInteger i = 0; i < assignSlots.count; i++) {
            [assignSlots[i] clearMissingUnderlyingCache];
            [assignSlots[i] assignFrame:assignSpecs[i]];
        }
        // Keep subview z-order aligned with targetSpecs paint order when multiple slots are active.
        if (targetCount > 1) {
            for (NSUInteger ti = 0; ti < targetCount; ti++) {
                StageFrameSpec *spec = targetSpecs[ti];
                for (NSUInteger ai = 0; ai < assignSlots.count; ai++) {
                    if (assignSpecs[ai] == spec) {
                        [assignSlots[ai] bringWebViewToFrontInHost];
                        break;
                    }
                }
            }
        }
    });
}

- (void)updateCameraPanX:(double)panX panY:(double)panY zoom:(double)zoom vpW:(double)vpW vpH:(double)vpH active:(BOOL)active {
    if (!isfinite(panX) || !isfinite(panY) || !isfinite(zoom) || zoom <= 0.0) return;
    double clampedZ = fmin(VS_MAX_ZOOM, zoom);
    _prevZoom = _hasCamera ? _zoom : clampedZ;
    _panX = panX;
    _panY = panY;
    _zoom = clampedZ;
    _vpW = vpW;
    _vpH = vpH;
    _active = active;
    _hasCamera = YES;
    gVsCamCalls++;
    gVsLastZoom = _zoom;
    if (_slots.count == 0) return;
    dlvsNoAnim(^{
        for (VectorStageSlot *slot in self->_slots) {
            if (slot.hasActiveFrame) {
                [slot applyCamera];
            }
        }
    });
}

- (void)evalInFrame:(NSString *)frameId script:(NSString *)script {
    if (!script.length) return;
    if ([script containsString:@"__laneSetCanvasPaused"]) {
        if ([script containsString:@"(true)"]) {
            _externalPaused = YES;
            for (VectorStageSlot *slot in _slots) {
                [slot syncPauseState];
            }
            return;
        }
        if ([script containsString:@"(false)"]) {
            _externalPaused = NO;
            for (VectorStageSlot *slot in _slots) {
                [slot syncPauseState];
            }
            return;
        }
    }
    for (VectorStageSlot *slot in _slots) {
        if ([slot matchesFrameIdForEval:frameId]) {
            [slot evaluateScript:script];
            if (frameId.length > 0) return;
        }
    }
}

- (void)teardown {
    for (VectorStageSlot *slot in _slots) {
        [slot destroyWebView];
    }
    [_slots removeAllObjects];
    [_underlyingCache removeAllObjects];
    _hostView = nil;
}

@end

static NSMutableDictionary<NSString *, VectorStageController *> *gVsControllers = nil;
static inline void dlvsRunOnMain(void (^block)(void)) {
    if (NSThread.isMainThread) block(); else dispatch_async(dispatch_get_main_queue(), block);
}

void vector_stage_sync(const char *stageHostTestID, const char *originUrl, const char *framesJson) {
    (void)originUrl;
    if (!stageHostTestID || !framesJson) return;
    NSString *stageId = @(stageHostTestID), *json = @(framesJson);
    dlvsRunOnMain(^{
        if (!gVsControllers) gVsControllers = [NSMutableDictionary dictionary];
        VectorStageController *ctrl = gVsControllers[stageId];
        NSView *host = ctrl.hostView;
        if (!host || !host.window || ![host.accessibilityIdentifier isEqualToString:stageId]) {
            host = findViewInAppWindows(stageId, NO);
        }
        if (!host) return;
        if (!ctrl) {
            ctrl = [[VectorStageController alloc] initWithHostView:host];
            gVsControllers[stageId] = ctrl;
        }
        [ctrl ensureAttachedToHost:host];
        [ctrl syncFramesJson:json];
    });
}

void vector_stage_set_camera(const char *stageHostTestID, double panX, double panY, double zoom, double vpW, double vpH, bool active) {
    if (!stageHostTestID) return;
    NSString *stageId = @(stageHostTestID);
    dlvsRunOnMain(^{
        [gVsControllers[stageId] updateCameraPanX:panX panY:panY zoom:zoom vpW:vpW vpH:vpH active:(active ? YES : NO)];
    });
}

void vector_stage_eval(const char *stageHostTestID, const char *frameId, const char *script) {
    if (!stageHostTestID || !script) return;
    if (frameId && strcmp(frameId, "__PREWARM__") == 0) {
        NSString *stageId = @(stageHostTestID);
        dlvsRunOnMain(^{
            if (!gVsControllers) gVsControllers = [NSMutableDictionary dictionary];
            VectorStageController *ctrl = gVsControllers[stageId];
            NSView *host = ctrl.hostView;
            if (!host || !host.window || ![host.accessibilityIdentifier isEqualToString:stageId]) {
                host = findViewInAppWindows(stageId, NO);
            }
            if (!host) return;
            if (!ctrl) {
                ctrl = [[VectorStageController alloc] initWithHostView:host];
                gVsControllers[stageId] = ctrl;
            }
            [ctrl ensureAttachedToHost:host];
            [ctrl prewarmPrimarySlot];
        });
        return;
    }
    if (frameId && strcmp(frameId, "__DESTROY_IDLE__") == 0) {
        NSString *stageId = @(stageHostTestID);
        dlvsRunOnMain(^{
            VectorStageController *ctrl = gVsControllers[stageId];
            if (ctrl) {
                [ctrl destroyIdleWebViews];
            }
        });
        return;
    }
    if (frameId && strcmp(frameId, "__UNLOCK_120HZ__") == 0) {
        NSString *stageId = @(stageHostTestID);
        dlvsRunOnMain(^{
            [gVsControllers[stageId] unlockKnownWebViews];
        });
        return;
    }
    if (frameId && strcmp(frameId, "__FOCUS_WEBVIEW__") == 0) {
        NSString *targetId = @(script);
        dlvsRunOnMain(^{
            NSView *host = findViewInAppWindows(targetId, NO);
            WKWebView *wk = findFirstWebView(host);
            if (wk && wk.hidden) dlvsNoAnim(^{ wk.hidden = NO; });
            if (wk && wk.window) [wk.window makeFirstResponder:wk];
            else if (host && host.window) [host.window makeFirstResponder:host];
        });
        return;
    }
    if (frameId && strcmp(frameId, "__PERF_START__") == 0) {
        const char *reportDir = getenv("LANE_PERF_REPORT_DIR");
        if (reportDir && reportDir[0]) {
            NSString *cmd = @(script);
            dlvsRunOnMain(^{ perfStartFromJson(cmd); });
        }
        return;
    }
    NSString *stageId = @(stageHostTestID), *fid = frameId ? @(frameId) : @"", *js = @(script);
    dlvsRunOnMain(^{ [gVsControllers[stageId] evalInFrame:fid script:js]; });
}

void vector_stage_destroy(const char *stageHostTestID) {
    if (!stageHostTestID) return;
    NSString *stageId = @(stageHostTestID);
    dlvsRunOnMain(^{
        VectorStageController *ctrl = gVsControllers[stageId];
        if (ctrl) {
            [ctrl teardown];
            [gVsControllers removeObjectForKey:stageId];
        }
    });
}
