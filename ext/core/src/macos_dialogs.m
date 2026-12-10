#import <AppKit/AppKit.h>
#import <dispatch/dispatch.h>
#import <objc/runtime.h>
#import <stdint.h>
#import "native_common.h"

typedef void (*DialogCallback)(void *ctx, const uint8_t *bytes, size_t len);

static void webViewIgnoreRegisterForDraggedTypes(id self, SEL _cmd, NSArray<NSPasteboardType> *types) {
    (void)self;
    (void)_cmd;
    (void)types;
    // Lane WebViews are read-only design previews; never hijack OS file drops from NshView.
}

static IMP gOrigWebViewDidMoveToWindow = NULL;
static void webViewDidMoveToWindow(id self, SEL _cmd) {
    if (gOrigWebViewDidMoveToWindow) {
        ((void (*)(id, SEL))gOrigWebViewDidMoveToWindow)(self, _cmd);
    }
    if ([self isKindOfClass:NSView.class]) {
        unregisterDraggedTypesRecursive((NSView *)self);
    }
}

static void installWebViewDragGuard(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        Class wkClass = WKWebView.class;
        if (!wkClass) return;

        SEL regSel = @selector(registerForDraggedTypes:);
        Method regMethod = class_getInstanceMethod(wkClass, regSel);
        if (regMethod) {
            const char *types = method_getTypeEncoding(regMethod);
            if (!class_addMethod(wkClass, regSel, (IMP)webViewIgnoreRegisterForDraggedTypes, types)) {
                method_setImplementation(regMethod, (IMP)webViewIgnoreRegisterForDraggedTypes);
            }
        }

        SEL moveSel = @selector(viewDidMoveToWindow);
        Method moveMethod = class_getInstanceMethod(wkClass, moveSel);
        if (moveMethod) {
            const char *types = method_getTypeEncoding(moveMethod);
            gOrigWebViewDidMoveToWindow = method_getImplementation(moveMethod);
            if (!class_addMethod(wkClass, moveSel, (IMP)webViewDidMoveToWindow, types)) {
                gOrigWebViewDidMoveToWindow = method_setImplementation(moveMethod, (IMP)webViewDidMoveToWindow);
            }
        }
    });
}

static void collectDragSubtreeAudit(NSView *view, NSView *allowedRoot, NSMutableArray<NSDictionary *> *out) {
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
        collectDragSubtreeAudit(child, allowedRoot, out);
    }
}

static NSView *findDeepestDragDestinationAtWindowPoint(NSView *view, NSPoint windowPt) {
    if (!view || view.isHidden) return nil;
    NSPoint local = [view convertPoint:windowPt fromView:nil];
    if (!NSPointInRect(local, view.bounds)) return nil;
    for (NSView *sub in [view.subviews reverseObjectEnumerator]) {
        NSView *found = findDeepestDragDestinationAtWindowPoint(sub, windowPt);
        if (found) return found;
    }
    if (view.registeredDraggedTypes.count > 0) {
        return view;
    }
    return nil;
}

static NSView *findVisibleViewInAppWindows(NSString *target);

static NSDictionary *buildCanvasDragAudit(void) {
    if (!NSApp) return @{@"viewportFound": @NO, @"rootHasFileDrop": @NO, @"hijackingViews": @[]};
    NSView *viewport = findVisibleViewInAppWindows(@"canvas-viewport");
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
            collectDragSubtreeAudit(viewport.window.contentView, fileDropRoot, hijacking);
            NSRect b = viewport.bounds;
            NSPoint centerInWin = [viewport convertPoint:NSMakePoint(NSMidX(b), NSMidY(b)) toView:nil];
            NSView *winner = findDeepestDragDestinationAtWindowPoint(viewport.window.contentView, centerInWin);
            if (winner) winnerClass = NSStringFromClass(winner.class) ?: @"";
            NSPoint bottomLeftInWin = [viewport convertPoint:NSMakePoint(b.origin.x + MIN(48.0, b.size.width * 0.25), NSMaxY(b) - MIN(48.0, b.size.height * 0.25)) toView:nil];
            NSView *bottomWinner = findDeepestDragDestinationAtWindowPoint(viewport.window.contentView, bottomLeftInWin);
            if (bottomWinner) bottomWinnerClass = NSStringFromClass(bottomWinner.class) ?: @"";
        } else {
            collectDragSubtreeAudit(viewport, fileDropRoot, hijacking);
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

static void maybeWriteDragAudit(void) {
    const char *path = getenv("LANE_DRAG_AUDIT_PATH");
    if (!path || !path[0]) return;
    NSData *json = [NSJSONSerialization dataWithJSONObject:buildCanvasDragAudit() options:0 error:nil];
    if (json.length > 0) {
        [json writeToFile:[NSString stringWithUTF8String:path] atomically:YES];
    }
}

static void runCanvasWebViewDragCleanup(void) {
    if (!NSApp) return;
    installWebViewDragGuard();
    Class offscreenCls = NSClassFromString(@"OffscreenWindow");
    for (NSWindow *w in NSApp.windows) {
        if ((offscreenCls && [w isKindOfClass:offscreenCls]) || w.alphaValue <= 0.01) continue;
        if (w.contentView) {
            unregisterCanvasWebViewDrags(w.contentView);
        }
    }
    maybeWriteDragAudit();
}

static uint64_t gDragCleanupGen = 0;

void prepare_canvas_file_drops(void) {
    void (^run)(void) = ^{
        uint64_t gen = ++gDragCleanupGen;
        runCanvasWebViewDragCleanup();
        // NSH mounts WKWebView asynchronously on a later frame (`start_later`); coalesce follow-up sweeps.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(60 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            if (gDragCleanupGen == gen) runCanvasWebViewDragCleanup();
        });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(250 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            if (gDragCleanupGen == gen) runCanvasWebViewDragCleanup();
        });
    };
    if (NSThread.isMainThread) run();
    else dispatch_async(dispatch_get_main_queue(), run);
}

void audit_canvas_drag_targets(void *ctx, DialogCallback callback) {
    if (!callback) return;
    __block NSData *json = nil;
    void (^collect)(void) = ^{
        json = [NSJSONSerialization dataWithJSONObject:buildCanvasDragAudit() options:0 error:nil];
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

void pick_open_files(
    const char *prompt_utf8,
    const char *default_dir_utf8,
    void *ctx,
    DialogCallback callback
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

void lane_pick_save_path(
    const char *default_name_utf8,
    const char *default_dir_utf8,
    void *ctx,
    DialogCallback callback
) {
    if (!callback || NSThread.isMainThread) return;
    NSString *defaultName = (default_name_utf8 && default_name_utf8[0])
        ? [NSString stringWithUTF8String:default_name_utf8]
        : nil;
    NSString *dirText = (default_dir_utf8 && default_dir_utf8[0])
        ? [NSString stringWithUTF8String:default_dir_utf8]
        : nil;

    __block NSData *resultUtf8 = nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);

    void (^present)(void) = ^{
        if (!NSApp) {
            dispatch_semaphore_signal(sem);
            return;
        }
        NSSavePanel *panel = [NSSavePanel savePanel];
        panel.canCreateDirectories = YES;
        panel.showsTagField = NO;
        panel.prompt = @"Choose";
        if (defaultName.length > 0) {
            panel.nameFieldStringValue = defaultName;
        }
        if (dirText.length > 0) {
            BOOL isDir = NO;
            if ([NSFileManager.defaultManager fileExistsAtPath:dirText isDirectory:&isDir] && isDir) {
                panel.directoryURL = [NSURL fileURLWithPath:dirText isDirectory:YES];
            }
        }
        void (^finish)(NSModalResponse) = ^(NSModalResponse response) {
            if (response == NSModalResponseOK) {
                NSURL *url = panel.URL;
                if (url.isFileURL && url.path.length > 0) {
                    resultUtf8 = [url.path dataUsingEncoding:NSUTF8StringEncoding];
                }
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

    dispatch_async(dispatch_get_main_queue(), present);
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

    if (resultUtf8.length > 0) {
        callback(ctx, (const uint8_t *)resultUtf8.bytes, (size_t)resultUtf8.length);
    }
}

static char kComposerAccentKey;
static char kComposerBaseKey;
static NSMapTable<NSTextStorage *, NSTextView *> *gComposerStorageMap = nil;
static BOOL gApplyingComposerColors = NO;

static NSView *findVisibleViewByIdentifier(NSView *root, NSString *target) {
    if (!root || root.isHidden) return nil;
    if ([root.accessibilityIdentifier isEqualToString:target]) return root;
    for (NSView *child in root.subviews) {
        NSView *found = findVisibleViewByIdentifier(child, target);
        if (found) return found;
    }
    return nil;
}

static NSView *findVisibleViewInAppWindows(NSString *target) {
    Class offscreenCls = NSClassFromString(@"OffscreenWindow");
    for (NSWindow *w in NSApp.windows) {
        if (!w.isVisible || (offscreenCls && [w isKindOfClass:offscreenCls]) || w.alphaValue <= 0.01) continue;
        NSView *found = findVisibleViewByIdentifier(w.contentView, target);
        if (found) return found;
    }
    return findViewInAppWindows(target, NO);
}

static NSTextView *findFirstTextView(NSView *root) {
    if (!root) return nil;
    if ([root isKindOfClass:NSTextView.class]) return (NSTextView *)root;
    for (NSView *child in root.subviews) {
        NSTextView *found = findFirstTextView(child);
        if (found) return found;
    }
    return nil;
}

static NSColor *colorFromHexString(NSString *hex, NSColor *fallback) {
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

static NSRegularExpression *composerSkillTokenRegex(void) {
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

static void syncComposerTypingColor(NSTextView *textView, NSColor *base) {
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

static BOOL rangeHasExactColor(NSTextStorage *storage, NSRange target, NSColor *expected) {
    if (!storage || !expected || target.length == 0 || NSMaxRange(target) > storage.length) return YES;
    NSUInteger cursor = target.location;
    NSUInteger end = NSMaxRange(target);
    while (cursor < end) {
        NSRange effective = NSMakeRange(0, 0);
        id value = [storage attribute:NSForegroundColorAttributeName
                              atIndex:cursor
                longestEffectiveRange:&effective
                              inRange:NSMakeRange(cursor, end - cursor)];
        NSColor *color = [value isKindOfClass:NSColor.class] ? (NSColor *)value : nil;
        if (!color || ![color isEqual:expected]) return NO;
        if (effective.length == 0) return NO;
        cursor = NSMaxRange(effective);
    }
    return YES;
}

static void applyComposerSkillHighlight(NSTextView *textView, NSColor *accent, NSColor *base) {
    if (!textView || !accent || gApplyingComposerColors) return;
    NSTextStorage *storage = textView.textStorage;
    if (!storage) return;
    NSColor *resolvedBase = base ?: NSColor.labelColor;
    NSUInteger len = storage.length;
    NSString *text = storage.string ?: @"";
    NSArray<NSTextCheckingResult *> *matches = len > 0
        ? [composerSkillTokenRegex() matchesInString:text options:0 range:NSMakeRange(0, len)]
        : @[];

    // Check whether any foreground color actually needs to change before touching NSTextStorage.
    BOOL needsUpdate = NO;
    if (len > 0) {
        NSUInteger pos = 0;
        for (NSTextCheckingResult *m in matches) {
            NSRange r = [m rangeAtIndex:1];
            if (r.location == NSNotFound || r.length == 0 || NSMaxRange(r) > len) continue;
            if (r.location > pos && !rangeHasExactColor(storage, NSMakeRange(pos, r.location - pos), resolvedBase)) {
                needsUpdate = YES;
                break;
            }
            if (!rangeHasExactColor(storage, r, accent)) {
                needsUpdate = YES;
                break;
            }
            pos = NSMaxRange(r);
        }
        if (!needsUpdate && pos < len && !rangeHasExactColor(storage, NSMakeRange(pos, len - pos), resolvedBase)) {
            needsUpdate = YES;
        }
    }

    gApplyingComposerColors = YES;
    if (needsUpdate && len > 0) {
        NSArray<NSValue *> *savedSelection = [textView.selectedRanges copy];
        NSUndoManager *undo = textView.undoManager;
        if (undo) [undo disableUndoRegistration];
        [storage beginEditing];
        [storage addAttribute:NSForegroundColorAttributeName value:resolvedBase range:NSMakeRange(0, len)];
        for (NSTextCheckingResult *m in matches) {
            NSRange r = [m rangeAtIndex:1];
            if (r.location == NSNotFound || r.length == 0 || NSMaxRange(r) > len) continue;
            [storage addAttribute:NSForegroundColorAttributeName value:accent range:r];
        }
        [storage endEditing];
        if (undo) [undo enableUndoRegistration];
        if (savedSelection.count > 0 && ![textView.selectedRanges isEqualToArray:savedSelection]) {
            NSMutableArray<NSValue *> *clamped = [NSMutableArray arrayWithCapacity:savedSelection.count];
            for (NSValue *val in savedSelection) {
                NSRange r = val.rangeValue;
                if (r.location > len) r.location = len;
                if (NSMaxRange(r) > len) r.length = len - r.location;
                [clamped addObject:[NSValue valueWithRange:r]];
            }
            [textView setSelectedRanges:clamped];
        }
    }
    syncComposerTypingColor(textView, resolvedBase);
    gApplyingComposerColors = NO;
}

@interface ComposerHighlightObserver : NSObject
@end

@implementation ComposerHighlightObserver
- (void)handleTextStorageDidProcessEditing:(NSNotification *)note {
    if (gApplyingComposerColors) return;
    NSTextStorage *storage = [note.object isKindOfClass:NSTextStorage.class] ? (NSTextStorage *)note.object : nil;
    if (!storage || !gComposerStorageMap) return;
    if ((storage.editedMask & (NSTextStorageEditedCharacters | NSTextStorageEditedAttributes)) == 0) return;
    NSTextView *tv = [gComposerStorageMap objectForKey:storage];
    if (!tv) return;
    NSColor *accent = objc_getAssociatedObject(tv, &kComposerAccentKey);
    NSColor *base = objc_getAssociatedObject(tv, &kComposerBaseKey);
    if (accent) {
        applyComposerSkillHighlight(tv, accent, base);
    }
}

- (void)handleTextDidChange:(NSNotification *)note {
    NSTextView *tv = [note.object isKindOfClass:NSTextView.class] ? (NSTextView *)note.object : nil;
    if (!tv) return;
    NSColor *accent = objc_getAssociatedObject(tv, &kComposerAccentKey);
    NSColor *base = objc_getAssociatedObject(tv, &kComposerBaseKey);
    if (accent) {
        syncComposerTypingColor(tv, base ?: NSColor.labelColor);
    }
}
@end

static void ensureComposerHighlightObserver(void) {
    static ComposerHighlightObserver *observer = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        // Pointer-identity keys are mandatory: NSTextStorage inherits content-based -hash/-isEqual:
        // from NSAttributedString, so object-personality map lookups miss immediately after any edit.
        gComposerStorageMap = [NSMapTable
            mapTableWithKeyOptions:(NSPointerFunctionsWeakMemory | NSPointerFunctionsObjectPointerPersonality)
                      valueOptions:(NSPointerFunctionsWeakMemory | NSPointerFunctionsObjectPointerPersonality)];
        observer = [[ComposerHighlightObserver alloc] init];
        [NSNotificationCenter.defaultCenter addObserver:observer
                                               selector:@selector(handleTextStorageDidProcessEditing:)
                                                   name:NSTextStorageDidProcessEditingNotification
                                                 object:nil];
        [NSNotificationCenter.defaultCenter addObserver:observer
                                               selector:@selector(handleTextDidChange:)
                                                   name:NSTextDidChangeNotification
                                                 object:nil];
    });
}

static __weak NSTextView *gCachedComposerTextView = nil;
static NSString *gCachedComposerViewId = nil;

static BOOL attachAndStyleComposer(NSString *viewId, NSColor *accent, NSColor *base) {
    if (!NSApp) return NO;
    ensureComposerHighlightObserver();
    NSTextView *tv = nil;
    if (gCachedComposerTextView
        && gCachedComposerViewId
        && [gCachedComposerViewId isEqualToString:viewId]
        && gCachedComposerTextView.window != nil
        && gCachedComposerTextView.window.isVisible) {
        tv = gCachedComposerTextView;
    } else {
        NSView *host = findVisibleViewInAppWindows(viewId);
        tv = findFirstTextView(host);
        if (!tv) return NO;
        gCachedComposerTextView = tv;
        gCachedComposerViewId = [viewId copy];
    }
    NSColor *prevAccent = objc_getAssociatedObject(tv, &kComposerAccentKey);
    NSColor *prevBase = objc_getAssociatedObject(tv, &kComposerBaseKey);
    NSColor *resolvedBase = base ?: prevBase ?: tv.textColor ?: NSColor.labelColor;
    BOOL alreadyBound = (tv.textStorage && gComposerStorageMap && [gComposerStorageMap objectForKey:tv.textStorage] == tv);
    BOOL colorsSame = prevAccent && prevBase && [prevAccent isEqual:accent] && [prevBase isEqual:resolvedBase];
    if (alreadyBound && colorsSame) {
        return YES;
    }
    objc_setAssociatedObject(tv, &kComposerAccentKey, accent, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    objc_setAssociatedObject(tv, &kComposerBaseKey, resolvedBase, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    if (tv.textStorage && gComposerStorageMap) {
        [gComposerStorageMap setObject:tv forKey:tv.textStorage];
    }
    applyComposerSkillHighlight(tv, accent, resolvedBase);
    return YES;
}

void style_composer_tokens(const char *view_id_utf8, const char *accent_hex_utf8) {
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
        NSColor *accent = colorFromHexString(accentHex, NSColor.controlAccentColor);
        NSColor *base = baseHex.length >= 6 ? colorFromHexString(baseHex, NSColor.labelColor) : nil;
        if (!attachAndStyleComposer(viewId, accent, base)) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(60 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                attachAndStyleComposer(viewId, accent, base);
            });
        }
    };
    if (NSThread.isMainThread) apply();
    else dispatch_async(dispatch_get_main_queue(), apply);
}

__attribute__((constructor, used))
static void laneDisableMacOSAutoFillHeuristics(void) {
    @autoreleasepool {
        // macOS 26/27 AppKit AutoFill heuristics spin up SafariPlatformSupport's
        // SPRoundedWindow (level 101, 312x237) on first NSTextField focus and dismiss
        // it one frame later, causing a visible white card flash over text inputs.
        [NSUserDefaults.standardUserDefaults registerDefaults:@{
            @"NSAutoFillHeuristicControllerEnabled": @NO,
            @"NSAutoFillHeuristicsEnabled": @NO,
        }];
    }
}

bool lane_autofill_heuristics_disabled(void) {
    @autoreleasepool {
        NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
        id controller = [defaults objectForKey:@"NSAutoFillHeuristicControllerEnabled"];
        id heuristics = [defaults objectForKey:@"NSAutoFillHeuristicsEnabled"];
        return controller != nil && ![defaults boolForKey:@"NSAutoFillHeuristicControllerEnabled"]
            && heuristics != nil && ![defaults boolForKey:@"NSAutoFillHeuristicsEnabled"];
    }
}
