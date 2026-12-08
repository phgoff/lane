#import <AppKit/AppKit.h>
#import <dispatch/dispatch.h>
#import <stdint.h>
#import "dl_native_common.h"

typedef void (*DLDialogCallback)(void *ctx, const uint8_t *bytes, size_t len);

static void dlCollectDragSubtreeAudit(NSView *view, NSMutableArray<NSDictionary *> *out) {
    if (!view) return;
    NSArray<NSPasteboardType> *types = view.registeredDraggedTypes;
    if (types.count > 0 && ![view isKindOfClass:NSTextView.class]) {
        [out addObject:@{
            @"className": NSStringFromClass(view.class) ?: @"",
            @"identifier": view.accessibilityIdentifier ?: @"",
            @"hidden": @(view.isHidden),
            @"typesCount": @(types.count),
        }];
    }
    for (NSView *child in view.subviews) {
        dlCollectDragSubtreeAudit(child, out);
    }
}

static NSView *dlFindDeepestDragDestinationAtWindowPoint(NSView *view, NSPoint windowPt) {
    if (!view || view.isHidden) return nil;
    NSPoint local = [view convertPoint:windowPt fromView:nil];
    if (!NSPointInRect(local, view.bounds)) return nil;
    for (NSView *sub in [view.subviews reverseObjectEnumerator]) {
        NSView *found = dlFindDeepestDragDestinationAtWindowPoint(sub, windowPt);
        if (found) return found;
    }
    if (view.registeredDraggedTypes.count > 0) {
        return view;
    }
    return nil;
}

static NSDictionary *dlBuildCanvasDragAudit(void) {
    if (!NSApp) return @{@"viewportFound": @NO, @"rootHasFileDrop": @NO, @"hijackingViews": @[]};
    NSView *viewport = dlFindViewInAppWindows(@"canvas-viewport", NO);
    BOOL rootHasFileDrop = NO;
    NSString *winnerClass = @"";
    NSMutableArray<NSDictionary *> *hijacking = [NSMutableArray array];
    if (viewport) {
        dlCollectDragSubtreeAudit(viewport, hijacking);
        NSView *cursor = viewport.superview;
        while (cursor) {
            for (NSPasteboardType t in cursor.registeredDraggedTypes) {
                if ([t isEqualToString:@"public.file-url"]) {
                    rootHasFileDrop = YES;
                    break;
                }
            }
            if (rootHasFileDrop) break;
            cursor = cursor.superview;
        }
        if (viewport.window.contentView) {
            NSRect b = viewport.bounds;
            NSPoint centerInWin = [viewport convertPoint:NSMakePoint(NSMidX(b), NSMidY(b)) toView:nil];
            NSView *winner = dlFindDeepestDragDestinationAtWindowPoint(viewport.window.contentView, centerInWin);
            if (winner) winnerClass = NSStringFromClass(winner.class) ?: @"";
        }
    }
    return @{
        @"viewportFound": @(viewport != nil),
        @"rootHasFileDrop": @(rootHasFileDrop),
        @"winnerClass": winnerClass,
        @"hijackingViews": hijacking,
    };
}

static void dlMaybeWriteDragAudit(void) {
    const char *path = getenv("LANE_DRAG_AUDIT_PATH");
    if (!path || !path[0]) return;
    NSData *json = [NSJSONSerialization dataWithJSONObject:dlBuildCanvasDragAudit() options:0 error:nil];
    if (json.length > 0) {
        [json writeToFile:[NSString stringWithUTF8String:path] atomically:YES];
    }
}

static void dlRunCanvasWebViewDragCleanup(void) {
    if (!NSApp) return;
    NSView *viewport = dlFindViewInAppWindows(@"canvas-viewport", NO);
    if (viewport) {
        dlUnregisterCanvasWebViewDrags(viewport);
    }
    dlMaybeWriteDragAudit();
}

void dl_prepare_canvas_file_drops(void) {
    void (^run)(void) = ^{
        dlRunCanvasWebViewDragCleanup();
        // NSH mounts WKWebView asynchronously on a later frame (`start_later`); sweep again once live.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(60 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            dlRunCanvasWebViewDragCleanup();
        });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(250 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            dlRunCanvasWebViewDragCleanup();
        });
    };
    if (NSThread.isMainThread) run();
    else dispatch_async(dispatch_get_main_queue(), run);
}

void dl_audit_canvas_drag_targets(void *ctx, DLDialogCallback callback) {
    if (!callback) return;
    __block NSData *json = nil;
    void (^collect)(void) = ^{
        json = [NSJSONSerialization dataWithJSONObject:dlBuildCanvasDragAudit() options:0 error:nil];
    };
    if (NSThread.isMainThread) {
        collect();
    } else {
        dispatch_sync(dispatch_get_main_queue(), collect);
    }
    if (json.length > 0) {
        callback(ctx, (const uint8_t *)json.bytes, (size_t)json.length);
    }
}

void dl_pick_open_files(
    const char *prompt_utf8,
    const char *default_dir_utf8,
    void *ctx,
    DLDialogCallback callback
) {
    if (!callback) return;
    NSString *promptText = (prompt_utf8 && prompt_utf8[0])
        ? [NSString stringWithUTF8String:prompt_utf8]
        : @"Attach";
    NSString *dirText = (default_dir_utf8 && default_dir_utf8[0])
        ? [NSString stringWithUTF8String:default_dir_utf8]
        : nil;

    __block NSData *resultJson = nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);

    void (^present)(void) = ^{
        if (!NSApp) {
            dispatch_semaphore_signal(sem);
            return;
        }
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.canChooseFiles = YES;
        panel.canChooseDirectories = NO;
        panel.allowsMultipleSelection = YES;
        panel.resolvesAliases = YES;
        panel.prompt = promptText;
        if (dirText.length > 0) {
            BOOL isDir = NO;
            if ([NSFileManager.defaultManager fileExistsAtPath:dirText isDirectory:&isDir] && isDir) {
                panel.directoryURL = [NSURL fileURLWithPath:dirText isDirectory:YES];
            }
        }
        void (^finish)(NSModalResponse) = ^(NSModalResponse response) {
            if (response == NSModalResponseOK) {
                NSMutableArray<NSString *> *paths = [NSMutableArray arrayWithCapacity:panel.URLs.count];
                for (NSURL *url in panel.URLs) {
                    if (url.isFileURL && url.path.length > 0) {
                        [paths addObject:url.path];
                    }
                }
                resultJson = [NSJSONSerialization dataWithJSONObject:paths options:0 error:nil];
            }
            dispatch_semaphore_signal(sem);
        };
        NSWindow *hostWindow = NSApp.keyWindow ?: NSApp.mainWindow;
        if (hostWindow && hostWindow.isVisible && hostWindow.attachedSheet == nil) {
            [panel beginSheetModalForWindow:hostWindow completionHandler:finish];
        } else {
            [panel beginWithCompletionHandler:finish];
        }
    };

    if (NSThread.isMainThread) {
        return;
    }
    dispatch_async(dispatch_get_main_queue(), present);
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

    if (resultJson.length > 0) {
        callback(ctx, (const uint8_t *)resultJson.bytes, (size_t)resultJson.length);
    }
}
