#import <AppKit/AppKit.h>
#import <dispatch/dispatch.h>
#import <objc/runtime.h>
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

static char kDLComposerAccentKey;
static NSMapTable<NSTextStorage *, NSTextView *> *gDLComposerStorageMap = nil;

static NSView *dlFindVisibleViewByIdentifier(NSView *root, NSString *target) {
    if (!root || root.isHidden) return nil;
    if ([root.accessibilityIdentifier isEqualToString:target]) return root;
    for (NSView *child in root.subviews) {
        NSView *found = dlFindVisibleViewByIdentifier(child, target);
        if (found) return found;
    }
    return nil;
}

static NSView *dlFindVisibleViewInAppWindows(NSString *target) {
    Class offscreenCls = NSClassFromString(@"DLOffscreenWindow");
    for (NSWindow *w in NSApp.windows) {
        if (!w.isVisible || (offscreenCls && [w isKindOfClass:offscreenCls]) || w.alphaValue <= 0.01) continue;
        NSView *found = dlFindVisibleViewByIdentifier(w.contentView, target);
        if (found) return found;
    }
    return dlFindViewInAppWindows(target, NO);
}

static NSTextView *dlFindFirstTextView(NSView *root) {
    if (!root) return nil;
    if ([root isKindOfClass:NSTextView.class]) return (NSTextView *)root;
    for (NSView *child in root.subviews) {
        NSTextView *found = dlFindFirstTextView(child);
        if (found) return found;
    }
    return nil;
}

static NSColor *dlColorFromHexString(NSString *hex) {
    if (hex.length < 6) return NSColor.controlAccentColor;
    NSString *clean = [hex hasPrefix:@"#"] ? [hex substringFromIndex:1] : hex;
    if (clean.length < 6) return NSColor.controlAccentColor;
    unsigned int rgb = 0;
    if (![[NSScanner scannerWithString:[clean substringToIndex:6]] scanHexInt:&rgb]) {
        return NSColor.controlAccentColor;
    }
    return [NSColor colorWithSRGBRed:((rgb >> 16) & 0xFF) / 255.0
                               green:((rgb >> 8) & 0xFF) / 255.0
                                blue:(rgb & 0xFF) / 255.0
                               alpha:1.0];
}

static NSRegularExpression *dlComposerSkillTokenRegex(void) {
    static NSRegularExpression *re = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        re = [NSRegularExpression
            regularExpressionWithPattern:@"(?:^|[\\s(])((?:\\$|/skill:)[A-Za-z][A-Za-z0-9._-]*)(?=$|[\\s.,!?;:\\)\\]])"
                                 options:0
                                   error:nil];
    });
    return re;
}

static void dlApplyComposerSkillHighlight(NSTextView *textView, NSColor *accent) {
    if (!textView || !accent) return;
    NSString *text = textView.string ?: @"";
    NSArray<NSTextCheckingResult *> *matches = text.length > 0
        ? [dlComposerSkillTokenRegex() matchesInString:text options:0 range:NSMakeRange(0, text.length)]
        : @[];

    if (@available(macOS 12.0, *)) {
        NSTextLayoutManager *tlm = textView.textLayoutManager;
        NSTextContentStorage *tcs = [textView.textContentStorage isKindOfClass:NSTextContentStorage.class]
            ? (NSTextContentStorage *)textView.textContentStorage
            : nil;
        if (tlm && tcs && tcs.documentRange) {
            [tlm removeRenderingAttribute:NSForegroundColorAttributeName forTextRange:tcs.documentRange];
            id<NSTextLocation> docStart = tcs.documentRange.location;
            NSUInteger storageLen = tcs.attributedString.length;
            for (NSTextCheckingResult *m in matches) {
                NSRange r = [m rangeAtIndex:1];
                if (r.location == NSNotFound || r.length == 0 || NSMaxRange(r) > storageLen) continue;
                id<NSTextLocation> startLoc = [tcs locationFromLocation:docStart withOffset:(NSInteger)r.location];
                id<NSTextLocation> endLoc = startLoc ? [tcs locationFromLocation:startLoc withOffset:(NSInteger)r.length] : nil;
                NSTextRange *tr = (startLoc && endLoc) ? [[NSTextRange alloc] initWithLocation:startLoc endLocation:endLoc] : nil;
                if (tr) {
                    [tlm addRenderingAttribute:NSForegroundColorAttributeName value:accent forTextRange:tr];
                }
            }
            if (tlm.textViewportLayoutController) {
                [tlm.textViewportLayoutController layoutViewport];
            }
            [textView setNeedsDisplay:YES];
            return;
        }
    }

    NSLayoutManager *lm = textView.layoutManager;
    if (lm) {
        if (text.length > 0) {
            [lm removeTemporaryAttribute:NSForegroundColorAttributeName forCharacterRange:NSMakeRange(0, text.length)];
        }
        for (NSTextCheckingResult *m in matches) {
            NSRange r = [m rangeAtIndex:1];
            if (r.location == NSNotFound || r.length == 0) continue;
            [lm addTemporaryAttributes:@{ NSForegroundColorAttributeName: accent } forCharacterRange:r];
        }
        [textView setNeedsDisplay:YES];
    }
}

static void dlScheduleComposerHighlight(NSTextView *tv) {
    if (!tv) return;
    __weak NSTextView *weakTv = tv;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSTextView *liveTv = weakTv;
        if (!liveTv) return;
        NSColor *latest = objc_getAssociatedObject(liveTv, &kDLComposerAccentKey);
        if (latest) dlApplyComposerSkillHighlight(liveTv, latest);
    });
}

@interface DLComposerHighlightObserver : NSObject
@end

@implementation DLComposerHighlightObserver
- (void)handleTextDidChange:(NSNotification *)note {
    NSTextView *tv = [note.object isKindOfClass:NSTextView.class] ? (NSTextView *)note.object : nil;
    if (!tv) return;
    NSColor *accent = objc_getAssociatedObject(tv, &kDLComposerAccentKey);
    if (accent) {
        dlApplyComposerSkillHighlight(tv, accent);
        dlScheduleComposerHighlight(tv);
    }
}

- (void)handleTextStorageDidProcessEditing:(NSNotification *)note {
    NSTextStorage *storage = [note.object isKindOfClass:NSTextStorage.class] ? (NSTextStorage *)note.object : nil;
    if (!storage || !gDLComposerStorageMap) return;
    NSTextView *tv = [gDLComposerStorageMap objectForKey:storage];
    if (!tv) return;
    NSColor *accent = objc_getAssociatedObject(tv, &kDLComposerAccentKey);
    if (accent) {
        dlScheduleComposerHighlight(tv);
    }
}
@end

static void dlEnsureComposerHighlightObserver(void) {
    static DLComposerHighlightObserver *observer = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        gDLComposerStorageMap = [NSMapTable weakToWeakObjectsMapTable];
        observer = [[DLComposerHighlightObserver alloc] init];
        [NSNotificationCenter.defaultCenter addObserver:observer
                                               selector:@selector(handleTextDidChange:)
                                                   name:NSTextDidChangeNotification
                                                 object:nil];
        [NSNotificationCenter.defaultCenter addObserver:observer
                                               selector:@selector(handleTextStorageDidProcessEditing:)
                                                   name:NSTextStorageDidProcessEditingNotification
                                                 object:nil];
    });
}

void dl_style_composer_tokens(const char *view_id_utf8, const char *accent_hex_utf8) {
    NSString *viewId = (view_id_utf8 && view_id_utf8[0])
        ? [NSString stringWithUTF8String:view_id_utf8]
        : @"chat-composer-input";
    NSString *hex = (accent_hex_utf8 && accent_hex_utf8[0])
        ? [NSString stringWithUTF8String:accent_hex_utf8]
        : @"#2463eb";
    void (^apply)(void) = ^{
        if (!NSApp) return;
        dlEnsureComposerHighlightObserver();
        NSView *host = dlFindVisibleViewInAppWindows(viewId);
        NSTextView *tv = dlFindFirstTextView(host);
        if (!tv) return;
        NSColor *accent = dlColorFromHexString(hex);
        objc_setAssociatedObject(tv, &kDLComposerAccentKey, accent, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        if (tv.textStorage && gDLComposerStorageMap) {
            [gDLComposerStorageMap setObject:tv forKey:tv.textStorage];
        }
        dlApplyComposerSkillHighlight(tv, accent);
        dlScheduleComposerHighlight(tv);
        __weak NSTextView *weakTv = tv;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(30 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            NSTextView *liveTv = weakTv;
            if (!liveTv) return;
            NSColor *latest = objc_getAssociatedObject(liveTv, &kDLComposerAccentKey);
            if (latest) dlApplyComposerSkillHighlight(liveTv, latest);
        });
    };
    if (NSThread.isMainThread) apply();
    else dispatch_async(dispatch_get_main_queue(), apply);
}
