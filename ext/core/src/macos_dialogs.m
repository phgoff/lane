#import <AppKit/AppKit.h>
#import <dispatch/dispatch.h>
#import <objc/runtime.h>
#import <stdint.h>
#import "dl_native_common.h"

typedef void (*DLDialogCallback)(void *ctx, const uint8_t *bytes, size_t len);

static void dlWebViewIgnoreRegisterForDraggedTypes(id self, SEL _cmd, NSArray<NSPasteboardType> *types) {
    (void)self;
    (void)_cmd;
    (void)types;
    // Lane WebViews are read-only design previews; never hijack OS file drops from NshView.
}

static IMP gDLOrigWebViewDidMoveToWindow = NULL;
static void dlWebViewDidMoveToWindow(id self, SEL _cmd) {
    if (gDLOrigWebViewDidMoveToWindow) {
        ((void (*)(id, SEL))gDLOrigWebViewDidMoveToWindow)(self, _cmd);
    }
    if ([self isKindOfClass:NSView.class]) {
        dlUnregisterDraggedTypesRecursive((NSView *)self);
    }
}

static void dlInstallWebViewDragGuard(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        Class wkClass = WKWebView.class;
        if (!wkClass) return;

        SEL regSel = @selector(registerForDraggedTypes:);
        Method regMethod = class_getInstanceMethod(wkClass, regSel);
        if (regMethod) {
            const char *types = method_getTypeEncoding(regMethod);
            if (!class_addMethod(wkClass, regSel, (IMP)dlWebViewIgnoreRegisterForDraggedTypes, types)) {
                method_setImplementation(regMethod, (IMP)dlWebViewIgnoreRegisterForDraggedTypes);
            }
        }

        SEL moveSel = @selector(viewDidMoveToWindow);
        Method moveMethod = class_getInstanceMethod(wkClass, moveSel);
        if (moveMethod) {
            const char *types = method_getTypeEncoding(moveMethod);
            gDLOrigWebViewDidMoveToWindow = method_getImplementation(moveMethod);
            if (!class_addMethod(wkClass, moveSel, (IMP)dlWebViewDidMoveToWindow, types)) {
                gDLOrigWebViewDidMoveToWindow = method_setImplementation(moveMethod, (IMP)dlWebViewDidMoveToWindow);
            }
        }
    });
}

static void dlCollectDragSubtreeAudit(NSView *view, NSView *allowedRoot, NSMutableArray<NSDictionary *> *out) {
    if (!view) return;
    NSArray<NSPasteboardType> *types = view.registeredDraggedTypes;
    if (types.count > 0 && view != allowedRoot && ![view isKindOfClass:NSTextView.class] && ![view isKindOfClass:NSTextField.class]) {
        [out addObject:@{
            @"className": NSStringFromClass(view.class) ?: @"",
            @"identifier": view.accessibilityIdentifier ?: @"",
            @"hidden": @(view.isHidden),
            @"typesCount": @(types.count),
        }];
    }
    for (NSView *child in view.subviews) {
        dlCollectDragSubtreeAudit(child, allowedRoot, out);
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

static NSView *dlFindVisibleViewInAppWindows(NSString *target);

static NSDictionary *dlBuildCanvasDragAudit(void) {
    if (!NSApp) return @{@"viewportFound": @NO, @"rootHasFileDrop": @NO, @"hijackingViews": @[]};
    NSView *viewport = dlFindVisibleViewInAppWindows(@"canvas-viewport");
    BOOL rootHasFileDrop = NO;
    NSView *fileDropRoot = nil;
    NSString *winnerClass = @"";
    NSString *bottomWinnerClass = @"";
    NSMutableArray<NSDictionary *> *hijacking = [NSMutableArray array];
    if (viewport) {
        NSView *cursor = viewport.superview;
        while (cursor) {
            for (NSPasteboardType t in cursor.registeredDraggedTypes) {
                if ([t isEqualToString:@"public.file-url"]) {
                    rootHasFileDrop = YES;
                    fileDropRoot = cursor;
                    break;
                }
            }
            if (rootHasFileDrop) break;
            cursor = cursor.superview;
        }
        if (viewport.window.contentView) {
            dlCollectDragSubtreeAudit(viewport.window.contentView, fileDropRoot, hijacking);
            NSRect b = viewport.bounds;
            NSPoint centerInWin = [viewport convertPoint:NSMakePoint(NSMidX(b), NSMidY(b)) toView:nil];
            NSView *winner = dlFindDeepestDragDestinationAtWindowPoint(viewport.window.contentView, centerInWin);
            if (winner) winnerClass = NSStringFromClass(winner.class) ?: @"";
            NSPoint bottomLeftInWin = [viewport convertPoint:NSMakePoint(b.origin.x + MIN(48.0, b.size.width * 0.25), NSMaxY(b) - MIN(48.0, b.size.height * 0.25)) toView:nil];
            NSView *bottomWinner = dlFindDeepestDragDestinationAtWindowPoint(viewport.window.contentView, bottomLeftInWin);
            if (bottomWinner) bottomWinnerClass = NSStringFromClass(bottomWinner.class) ?: @"";
        } else {
            dlCollectDragSubtreeAudit(viewport, fileDropRoot, hijacking);
        }
    }
    return @{
        @"viewportFound": @(viewport != nil),
        @"rootHasFileDrop": @(rootHasFileDrop),
        @"winnerClass": winnerClass,
        @"bottomWinnerClass": bottomWinnerClass,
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
    dlInstallWebViewDragGuard();
    Class offscreenCls = NSClassFromString(@"DLOffscreenWindow");
    for (NSWindow *w in NSApp.windows) {
        if ((offscreenCls && [w isKindOfClass:offscreenCls]) || w.alphaValue <= 0.01) continue;
        if (w.contentView) {
            dlUnregisterCanvasWebViewDrags(w.contentView);
        }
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
static char kDLComposerBaseKey;
static NSMapTable<NSTextStorage *, NSTextView *> *gDLComposerStorageMap = nil;
static BOOL gDLApplyingComposerColors = NO;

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

static NSColor *dlColorFromHexString(NSString *hex, NSColor *fallback) {
    if (hex.length < 6) return fallback;
    NSString *clean = [hex hasPrefix:@"#"] ? [hex substringFromIndex:1] : hex;
    if (clean.length < 6) return fallback;
    unsigned int rgb = 0;
    if (![[NSScanner scannerWithString:[clean substringToIndex:6]] scanHexInt:&rgb]) {
        return fallback;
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

static void dlSyncComposerTypingColor(NSTextView *textView, NSColor *base) {
    if (!textView || !base) return;
    NSDictionary<NSAttributedStringKey, id> *typing = textView.typingAttributes;
    NSColor *current = [typing[NSForegroundColorAttributeName] isKindOfClass:NSColor.class]
        ? (NSColor *)typing[NSForegroundColorAttributeName]
        : nil;
    if (current && [current isEqual:base]) return;
    NSMutableDictionary<NSAttributedStringKey, id> *next = typing ? [typing mutableCopy] : [NSMutableDictionary dictionary];
    next[NSForegroundColorAttributeName] = base;
    textView.typingAttributes = next;
}

static void dlApplyComposerSkillHighlight(NSTextView *textView, NSColor *accent, NSColor *base, BOOL insideProcessEditing) {
    if (!textView || !accent || gDLApplyingComposerColors) return;
    NSTextStorage *storage = textView.textStorage;
    if (!storage) return;
    NSColor *resolvedBase = base ?: NSColor.labelColor;
    NSUInteger len = storage.length;
    NSString *text = storage.string ?: @"";
    NSArray<NSTextCheckingResult *> *matches = len > 0
        ? [dlComposerSkillTokenRegex() matchesInString:text options:0 range:NSMakeRange(0, len)]
        : @[];

    gDLApplyingComposerColors = YES;
    if (len > 0) {
        if (!insideProcessEditing) {
            [storage beginEditing];
        }
        [storage addAttribute:NSForegroundColorAttributeName value:resolvedBase range:NSMakeRange(0, len)];
        for (NSTextCheckingResult *m in matches) {
            NSRange r = [m rangeAtIndex:1];
            if (r.location == NSNotFound || r.length == 0 || NSMaxRange(r) > len) continue;
            [storage addAttribute:NSForegroundColorAttributeName value:accent range:r];
        }
        if (!insideProcessEditing) {
            [storage endEditing];
        }
    }
    dlSyncComposerTypingColor(textView, resolvedBase);
    gDLApplyingComposerColors = NO;
}

@interface DLComposerHighlightObserver : NSObject
@end

@implementation DLComposerHighlightObserver
- (void)handleTextStorageWillProcessEditing:(NSNotification *)note {
    if (gDLApplyingComposerColors) return;
    NSTextStorage *storage = [note.object isKindOfClass:NSTextStorage.class] ? (NSTextStorage *)note.object : nil;
    if (!storage || !gDLComposerStorageMap) return;
    if ((storage.editedMask & (NSTextStorageEditedCharacters | NSTextStorageEditedAttributes)) == 0) return;
    NSTextView *tv = [gDLComposerStorageMap objectForKey:storage];
    if (!tv) return;
    NSColor *accent = objc_getAssociatedObject(tv, &kDLComposerAccentKey);
    NSColor *base = objc_getAssociatedObject(tv, &kDLComposerBaseKey);
    if (accent) {
        dlApplyComposerSkillHighlight(tv, accent, base, YES);
    }
}

- (void)handleTextDidChange:(NSNotification *)note {
    NSTextView *tv = [note.object isKindOfClass:NSTextView.class] ? (NSTextView *)note.object : nil;
    if (!tv) return;
    NSColor *accent = objc_getAssociatedObject(tv, &kDLComposerAccentKey);
    NSColor *base = objc_getAssociatedObject(tv, &kDLComposerBaseKey);
    if (accent) {
        dlSyncComposerTypingColor(tv, base ?: NSColor.labelColor);
    }
}
@end

static void dlEnsureComposerHighlightObserver(void) {
    static DLComposerHighlightObserver *observer = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        // Pointer-identity keys are mandatory: NSTextStorage inherits content-based -hash/-isEqual:
        // from NSAttributedString, so object-personality map lookups miss immediately after any edit.
        gDLComposerStorageMap = [NSMapTable
            mapTableWithKeyOptions:(NSPointerFunctionsWeakMemory | NSPointerFunctionsObjectPointerPersonality)
                      valueOptions:(NSPointerFunctionsWeakMemory | NSPointerFunctionsObjectPointerPersonality)];
        observer = [[DLComposerHighlightObserver alloc] init];
        [NSNotificationCenter.defaultCenter addObserver:observer
                                               selector:@selector(handleTextStorageWillProcessEditing:)
                                                   name:NSTextStorageWillProcessEditingNotification
                                                 object:nil];
        [NSNotificationCenter.defaultCenter addObserver:observer
                                               selector:@selector(handleTextDidChange:)
                                                   name:NSTextDidChangeNotification
                                                 object:nil];
    });
}

static BOOL dlAttachAndStyleComposer(NSString *viewId, NSColor *accent, NSColor *base) {
    if (!NSApp) return NO;
    dlEnsureComposerHighlightObserver();
    NSView *host = dlFindVisibleViewInAppWindows(viewId);
    NSTextView *tv = dlFindFirstTextView(host);
    if (!tv) return NO;
    NSColor *resolvedBase = base ?: objc_getAssociatedObject(tv, &kDLComposerBaseKey) ?: tv.textColor ?: NSColor.labelColor;
    objc_setAssociatedObject(tv, &kDLComposerAccentKey, accent, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    objc_setAssociatedObject(tv, &kDLComposerBaseKey, resolvedBase, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    if (tv.textStorage && gDLComposerStorageMap) {
        [gDLComposerStorageMap setObject:tv forKey:tv.textStorage];
    }
    dlApplyComposerSkillHighlight(tv, accent, resolvedBase, NO);
    return YES;
}

void dl_style_composer_tokens(const char *view_id_utf8, const char *accent_hex_utf8) {
    NSString *viewId = (view_id_utf8 && view_id_utf8[0])
        ? [NSString stringWithUTF8String:view_id_utf8]
        : @"chat-composer-input";
    NSString *rawSpec = (accent_hex_utf8 && accent_hex_utf8[0])
        ? [NSString stringWithUTF8String:accent_hex_utf8]
        : @"#2463eb";
    NSArray<NSString *> *parts = [rawSpec componentsSeparatedByString:@"|"];
    NSString *accentHex = parts.count > 0 ? parts[0] : @"#2463eb";
    NSString *baseHex = parts.count > 1 ? parts[1] : @"";
    void (^apply)(void) = ^{
        NSColor *accent = dlColorFromHexString(accentHex, NSColor.controlAccentColor);
        NSColor *base = baseHex.length >= 6 ? dlColorFromHexString(baseHex, NSColor.labelColor) : nil;
        if (!dlAttachAndStyleComposer(viewId, accent, base)) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(60 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                dlAttachAndStyleComposer(viewId, accent, base);
            });
        }
    };
    if (NSThread.isMainThread) apply();
    else dispatch_async(dispatch_get_main_queue(), apply);
}
