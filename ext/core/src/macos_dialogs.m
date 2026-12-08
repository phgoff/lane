#import <AppKit/AppKit.h>
#import <dispatch/dispatch.h>
#import <stdint.h>

typedef void (*DLDialogCallback)(void *ctx, const uint8_t *bytes, size_t len);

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
