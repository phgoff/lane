#pragma once
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <mach/mach_time.h>

#define JS_WAIT_RENDER_READY \
    "function __waitRenderReady(doc,ms){return new Promise(r=>{const t=setTimeout(()=>r(true),ms);" \
    "(doc&&doc.fonts?doc.fonts.ready:Promise.resolve()).then(()=>requestAnimationFrame(()=>" \
    "requestAnimationFrame(()=>{clearTimeout(t);r(true);}))).catch(()=>{clearTimeout(t);r(true);});});}"

extern int64_t gVsCamCalls;
extern int64_t gVsSwapCompletes;
extern double gVsLastZoom;
extern void perfStartFromJson(NSString *cmd);

static inline double nowSec(void) {
    static mach_timebase_info_data_t tb;
    if (tb.denom == 0) mach_timebase_info(&tb);
    return (double)mach_absolute_time() * (double)tb.numer / (double)tb.denom / 1e9;
}

static inline NSView *findViewByIdentifier(NSView *root, NSString *target) {
    if (!root) return nil;
    if ([root.accessibilityIdentifier isEqualToString:target]) return root;
    for (NSView *child in root.subviews) {
        NSView *found = findViewByIdentifier(child, target);
        if (found) return found;
    }
    return nil;
}

static inline WKWebView *findFirstWebView(NSView *root) {
    if (!root) return nil;
    if ([root isKindOfClass:WKWebView.class]) return (WKWebView *)root;
    for (NSView *child in root.subviews) {
        WKWebView *found = findFirstWebView(child);
        if (found) return found;
    }
    return nil;
}

static inline NSView *findViewInAppWindows(NSString *target, BOOL visibleOnly) {
    Class offscreenCls = NSClassFromString(@"OffscreenWindow");
    int passes = visibleOnly ? 1 : 2;
    for (int pass = 0; pass < passes; pass++) {
        for (NSWindow *w in NSApp.windows) {
            if ((offscreenCls && [w isKindOfClass:offscreenCls]) || w.alphaValue <= 0.01) continue;
            if ((pass == 0) != w.isVisible) continue;
            NSView *found = findViewByIdentifier(w.contentView, target);
            if (found) return found;
        }
    }
    return nil;
}

static inline void unregisterDraggedTypesRecursive(NSView *root) {
    if (!root) return;
    if (root.registeredDraggedTypes.count > 0) {
        [root unregisterDraggedTypes];
    }
    for (NSView *child in root.subviews) {
        unregisterDraggedTypesRecursive(child);
    }
}

static inline void unregisterCanvasWebViewDrags(NSView *root) {
    if (!root) return;
    if ([root isKindOfClass:WKWebView.class]) {
        unregisterDraggedTypesRecursive(root);
        return;
    }
    for (NSView *child in root.subviews) {
        unregisterCanvasWebViewDrags(child);
    }
}
