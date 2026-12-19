// Copyright 2026 Aux Authors.
// SPDX-License-Identifier: Apache-2.0
// Headless synthetic host. A regular NSApplication exit exercises WebKit's
// normal shutdown path, with no timer between script completion and exit.
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#include <dlfcn.h>
#import "AuxWebKitLoader.h"

// Give WebKit a renderable document without ordering a window onto the desktop.
@interface TestMediaWindow : NSWindow
@end
@implementation TestMediaWindow
- (BOOL)isVisible { return YES; }
- (NSWindowOcclusionState)occlusionState { return NSWindowOcclusionStateVisible; }
@end

static const AuxWKAPI *api;
static void *pane;
static NSView *host;
static NSWindow *player;
static NSString *mode;
static NSString *storeID;
static NSString *origin;
static NSString *address;
static int stage;
static int Notify(void *owner, AuxWKEvent event, const char *value);

static void Require(BOOL condition, NSString *message) {
    if (condition) return;
    fprintf(stderr, "%s\n", message.UTF8String);
    exit(1);
}

static void Terminate(void *context) {
    Require(context == &pane && NSThread.isMainThread, @"Wrong shutdown context");
    [NSApp terminate:nil];
}

static void Finish(void) {
    api->destroy(pane);
    pane = NULL;
    Require(!host.subviews.count, @"WebKit left an attached view");
    api->prepare_shutdown(&pane, Terminate);
}

static WKWebView *View(void) { return (WKWebView *)host.subviews.firstObject; }

static void CheckPrivateSessions(void) {
    NSView *other = [[NSView alloc] initWithFrame:host.frame];
    NSString *key = [@"private:" stringByAppendingString:NSUUID.UUID.UUIDString];
    NSString *distinct = [@"private:" stringByAppendingString:NSUUID.UUID.UUIDString];
    void *first = api->create((__bridge void *)host, key.UTF8String, &pane, Notify);
    WKWebViewConfiguration *configuration = View().configuration;
    WKWebsiteDataStore *session = configuration.websiteDataStore;
    Require(session && !session.persistent, @"Private store must be ephemeral");
    void *second = api->create((__bridge void *)other, key.UTF8String, &pane, Notify);
    Require(((WKWebView *)other.subviews.firstObject).configuration.websiteDataStore == session,
            @"Matching sessions must share data");
    if (@available(macOS 15.4, *)) {
        WKWebView *sibling = (WKWebView *)other.subviews.firstObject;
        Require(configuration.webExtensionController &&
                sibling.configuration.webExtensionController == configuration.webExtensionController,
                @"Same private session did not share a WebExtension controller");
    }
    api->destroy(first);
    void *third = api->create((__bridge void *)host, distinct.UTF8String, &pane, Notify);
    Require(View().configuration.websiteDataStore != session, @"Private sessions crossed profiles");
    if (@available(macOS 15.4, *)) {
        Require(View().configuration.webExtensionController != configuration.webExtensionController,
                @"WebExtension controller crossed profile boundary");
    }
    api->destroy(third);
    api->destroy(second);
    void *next = api->create((__bridge void *)host, key.UTF8String, &pane, Notify);
    Require(View().configuration.websiteDataStore != session, @"Private state survived last close");
    if (@available(macOS 15.4, *)) {
        Require(View().configuration.webExtensionController != configuration.webExtensionController,
                @"Private extension context survived last close");
    }
    api->destroy(next);
}

static void CheckView(void) {
    WKWebView *view = View();
    Require(view.configuration.preferences.elementFullscreenEnabled, @"Fullscreen API disabled");
    Require(view.configuration.defaultWebpagePreferences.preferredContentMode == WKContentModeDesktop,
            @"WebKit must request desktop content");
    Require(view.configuration.websiteDataStore.persistent, @"Expected a persistent store");
    api->reparent(pane, NULL);
    Require(!host.subviews.count && !view.superview, @"Could not detach");
    host = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 571, 401)];
    api->reparent(pane, (__bridge void *)host);
    Require(View() == view && NSEqualRects(view.frame, host.bounds), @"Reattach changed page or bounds");
    [host setFrameSize:NSMakeSize(644, 415)];
    Require(NSEqualRects(view.frame, host.bounds), @"Child did not resize");
    api->zoom(pane, 1.35);
    Require(fabs(view.pageZoom - 1.35) < 0.001, @"Zoom did not apply");
}

static void Exercise(NSString *url) {
    Require([address isEqual:url], @"Host did not see the page's committed URL");
    switch (stage++) {
        case 0:
            CheckView();
            [View() evaluateJavaScript:@"document.fullscreenEnabled && !window.webkit?.messageHandlers?.media"
                                        " && window.agentMatchesRequest"
                    completionHandler:^(NSNumber *supported, NSError *error) {
                Require(supported.boolValue, error.localizedDescription ?: @"Fullscreen, script isolation or desktop browser identity failed");
                api->load(pane, [origin stringByAppendingString:@"second"].UTF8String);
            }];
            break;
        case 1:
            Require([url hasSuffix:@"/second"] && api->can_go(pane, -1), @"Cannot go back");
            api->go(pane, -1);
            break;
        case 2:
            Require([url hasSuffix:@"/workflow"] && api->can_go(pane, 1), @"Cannot go forward");
            api->go(pane, 1);
            break;
        case 3:
            Require([url hasSuffix:@"/second"], @"Forward landed on another URL");
            api->reload(pane);
            break;
        case 4:
            [View() evaluateJavaScript:@"history.replaceState({}, '', '#review')" completionHandler:nil];
            break;
        case 5:
            Require([url hasSuffix:@"/posted"], @"POST did not reach the redirect target");
            // An unavailable destination must preserve the active page.
            api->load(pane, [origin stringByAppendingString:@"offline"].UTF8String);
            break;
        default:
            Require(NO, @"Unexpected navigation");
    }
}

// Poll the fixture in its own script world. A page title is presentation
// state and WebKit may suppress or coalesce title notifications.
static void ReadPlayback(void) {
    [View() evaluateJavaScript:@"JSON.stringify(window.playbackResult ?? {stage,paused:video.paused,seconds:video.currentTime,ready:video.readyState,visibility:document.visibilityState,width:video.videoWidth})"
        completionHandler:^(NSString *value, NSError *error) {
            Require(value && !error, error.localizedDescription ?: @"No FairPlay state");
            NSDictionary *state = [NSJSONSerialization JSONObjectWithData:
                [value dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
            if (state[@"error"] || [state[@"stage"] isEqual:@"played"]) {
                puts(value.UTF8String);
                fflush(stdout);
                Finish();
                return;
            }
            NSLog(@"Playback check %@", value);
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC),
                           dispatch_get_main_queue(), ^{ ReadPlayback(); });
        }];
}

static int mediaEvents;

static void ExerciseMedia(void) {
    AuxWKMediaState state = api->media_state(pane);
    NSString *title = state.title ? @(state.title) : @"";
    NSString *script = nil;
    switch (stage) {
        case 0:
            Require(!state.active && !View().configuration.websiteDataStore.persistent,
                    @"Metadata alone must not create a session");
            script = @"void track.play()";
            break;
        case 1:
            if (!state.playing) break;
            Require(state.active && [title isEqual:@"First — Fixture"] && !state.next_track &&
                    !state.previous_track && !state.picture_in_picture && mediaEvents,
                    @"Wrong detached audio state");
            api->show(pane, NO);
            api->media_command(pane, AUX_WK_PAUSE);
            ++stage;
            break;
        case 2:
            if (state.playing) break;
            Require(state.active, @"Paused player disappeared");
            api->media_command(pane, AUX_WK_MUTE);
            ++stage;
            break;
        case 3:
            script = @"if (!track.muted) throw Error('paused mute failed')";
            api->media_command(pane, AUX_WK_PLAY);
            break;
        case 4:
            if (!state.playing) break;
            script = @"controls()";
            break;
        case 5:
            if (!state.next_track) break;
            api->media_command(pane, AUX_WK_NEXT);
            script = @"if(!track.muted) throw Error('mute failed')";
            break;
        case 6:
            if (![title isEqual:@"Second — Fixture"]) break;
            Require(state.previous_track && !state.next_track, @"Actions were stale after next track");
            api->media_command(pane, AUX_WK_PREVIOUS);
            ++stage;
            break;
        case 7:
            if (![title isEqual:@"First — Fixture"]) break;
            api->media_command(pane, AUX_WK_UNMUTE);
            api->media_command(pane, AUX_WK_PAUSE);
            ++stage;
            break;
        case 8:
            if (state.playing) break;
            api->media_command(pane, AUX_WK_PLAY);
            ++stage;
            break;
        case 9:
            if (!state.playing) break;
            script = @"if(track.muted || track.paused || track.isConnected || called.join() !== 'pause,play' || "
                       "window.webkit?.messageHandlers?.media) throw Error('handler, unmute or isolation failure');"
                       "track.pause();track.removeAttribute('src');track.load()";
            break;
        case 10:
            if (state.active) break;
            script = @"embeddedPlayer()";
            break;
        case 11:
            if (!state.playing || ![title isEqual:@"Embedded"]) break;
            api->media_command(pane, AUX_WK_PAUSE);
            ++stage;
            break;
        case 12:
            if (state.playing) break;
            Require(state.active, @"Embedded Media Session lost during pause");
            api->media_command(pane, AUX_WK_PLAY);
            ++stage;
            break;
        case 13:
            if (!state.playing) break;
            script = @"document.querySelector('iframe').remove()";
            break;
        case 14:
            if (state.active) break;
            puts("media");
            Finish();
            return;
    }
    if (script) {
        [View() evaluateJavaScript:script completionHandler:^(id __unused result, NSError *error) {
            Require(!error, error.localizedDescription);
        }];
        ++stage;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 80 * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{ ExerciseMedia(); });
}

static NSString *const ExtensionID = @"abcdefghijklmnopabcdefghijklmnop";

static void SetCatalog(NSArray *allowed, NSArray *denied) {
    NSDictionary *extension = @{
        @"path":NSProcessInfo.processInfo.environment[@"AUX_FIXTURE_EXTENSION"],
        @"version":@"1", @"installation":stage > 7 ? @"2" : @"1",
        @"permissions":@[@"storage", @"activeTab"], @"allowed":allowed, @"denied":denied
    };
    NSMutableDictionary *incompatible = [extension mutableCopy];
    incompatible[@"path"] = [extension[@"path"] stringByAppendingPathComponent:@"_locales"];
    NSDictionary *catalog = @{ExtensionID:extension, @"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb":incompatible};
    api->set_extensions(pane, (__bridge const void *)catalog);
}

static void CheckExtension(void) {
    if (@available(macOS 15.4, *)) {
        WKWebExtensionController *controller = View().configuration.webExtensionController;
        WKWebExtensionContext *context = controller.extensionContexts.anyObject;
        BOOL disabled = stage == 4 || stage == 5;
        Require(controller && controller.extensionContexts.count == (disabled ? 0 : 1),
                [NSString stringWithFormat:@"Wrong number of active extensions at step %d", stage]);
        if (context) {
            Require([context hasAccessToURL:[NSURL URLWithString:origin]] == (stage != 1 && stage != 2),
                    @"Runtime URL access diverged from the host grant");
            Require([context.uniqueIdentifier isEqual:ExtensionID], @"Unexpected runtime identifier");
            Require(context.hasAccessToPrivateData == [storeID hasPrefix:@"private:"], @"Wrong private permission");
            Require([context hasPermission:@"storage"] && ![context hasPermission:@"tabs"],
                    @"Incorrect API permissions");
        }
        BOOL injected = stage == 0 || stage == 3 || stage == 6 || stage == 8;
        if (stage == 0) {
            Require(api->extension_action(pane, ExtensionID.UTF8String), @"Extension action not routed");
            Require(!api->extension_action(pane, "missing"), @"Missing extension intercepted an action");
        }
        [View() callAsyncJavaScript:@"const data = document.documentElement.dataset;"
                                     "if (data.extension) {"
                                     "  for (let i = 0; i < 120 && (!data.storage || !data.worker || (click && !data.action)); ++i)"
                                     "    await new Promise(resolve => setTimeout(resolve, 20));"
                                     "}"
                                     "return [data.extension || '', data.count || '0', data.storage || '', data.worker || '', data.action || '', "
                                     "document.getElementById('link').offsetHeight];"
                         arguments:@{@"click":@(stage == 0)} inFrame:nil
                    inContentWorld:[NSClassFromString(@"WKContentWorld") pageWorld]
                  completionHandler:^(NSArray *values, NSError *error) {
            // The site sets 32px. Only manifest CSS can make the link 71px.
            // The bare page has a CSS-only declaration and never runs JS.
            NSArray *expected = injected ? @[ExtensionID, @"1", (stage == 0 || stage == 8) ? @"fresh" : @"saved",
                                             @"ready", stage == 0 ? @"clicked" : @"", @71]
                                         : @[@"", @"0", @"", @"", @"", stage == 9 ? @71 : @32];
            Require(!error && [values isEqual:expected],
                    [NSString stringWithFormat:@"Extension injection step %d: %@ %@", stage, values, error]);
            NSArray *allow = @[@"http://127.0.0.1/*"];
            NSString *next = @"extensions";
            switch (stage++) {
                case 0:
                    SetCatalog(@[], @[]);
                    break;
                case 1:
                    SetCatalog(@[@"http://*/*"], allow);
                    break;
                case 2:
                    SetCatalog(allow, @[]);
                    break;
                case 3:
                    api->set_extensions(pane, (__bridge const void *)@{});
                    Require(!api->extension_action(pane, ExtensionID.UTF8String), @"Disabled action was routed");
                    break;
                case 4:
                    SetCatalog(allow, @[]);
                    api->set_extensions(pane, (__bridge const void *)@{});
                    break;
                case 5:
                    SetCatalog(allow, @[]);
                    SetCatalog(allow, @[]);
                    break;
                case 6:
                    next = @"excluded";
                    break;
                case 7:
                    SetCatalog(allow, @[]);
                    break;
                case 8:
                    next = @"bare";
                    break;
                case 9:
                    puts("extensions");
                    Finish();
                    return;
            }
            api->load(pane, [origin stringByAppendingString:next].UTF8String);
        }];
    } else {
        puts("unavailable");
        Finish();
    }
}

static int Notify(void *owner, AuxWKEvent event, const char *value) {
    Require(owner == &pane && pane && NSThread.isMainThread, @"Invalid or late callback");
    if (event == AUX_WK_FAILURE && [mode isEqual:@"workflow"] && stage == 6) {
        Require([address hasSuffix:@"/posted"], @"A failed provisional load replaced the address");
        puts("workflow");
        Finish();
        return 0;
    }
    if (event == AUX_WK_FAILURE || event == AUX_WK_CRASH)
        Require(NO, @(value));
    if (event == AUX_WK_COMMIT) address = @(value);
    if ([mode isEqual:@"media"]) {
        if (event == AUX_WK_AUDIO) ++mediaEvents;
        if (event == AUX_WK_READY) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC),
                           dispatch_get_main_queue(), ^{
                Require(NO, [NSString stringWithFormat:@"Media stalled at stage %d (%d updates)", stage, mediaEvents]);
            });
            ExerciseMedia();
        }
        return 0;
    }
    if ([mode isEqual:@"fairplay"]) {
        if (event == AUX_WK_READY) ReadPlayback();
        return 0;
    }
    if ([mode isEqual:@"workflow"]) {
        if (event == AUX_WK_READY) Exercise(@(value));
        if (event == AUX_WK_COMMIT && [address hasSuffix:@"#review"])
            [View() evaluateJavaScript:@"document.getElementById('link').click()" completionHandler:nil];
        if (event == AUX_WK_LINK) {
            Require([@(value) hasSuffix:@"/link"], @"Unexpected routed link");
            dispatch_async(dispatch_get_main_queue(), ^{
                [View() evaluateJavaScript:@"document.getElementById('tab').click()" completionHandler:nil];
            });
            return 1;
        }
        if (event == AUX_WK_NEW_TAB) {
            Require([@(value) hasSuffix:@"/tab"], @"Wrong target=blank URL");
            [View() evaluateJavaScript:@"document.forms[0].submit()" completionHandler:nil];
        }
        return 0;
    }
    if (event != AUX_WK_READY) return 0;
    if ([mode isEqual:@"extensions"]) {
        CheckExtension();
        return 0;
    }
    WKWebView *view = View();
    [view evaluateJavaScript:@"document.title" completionHandler:^(NSString *title, NSError *error) {
        Require(!error && title.length == 3, error.localizedDescription ?: @"No marker report");
        printf("%s\n", title.UTF8String);
        fflush(stdout);
        Finish();
    }];
    return 0;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        Require(argc == 4, @"Probe <storage> <origin> <mode>");
        [NSApplication sharedApplication];
        mode = @(argv[3]);
        BOOL playback = [mode isEqual:@"fairplay"];
        [NSApp setActivationPolicy:playback ? NSApplicationActivationPolicyAccessory
                                            : NSApplicationActivationPolicyProhibited];
        NSURL *module = [NSBundle.mainBundle.privateFrameworksURL URLByAppendingPathComponent:@"AuxWebKit.dylib"];
        Require(!dlopen(module.fileSystemRepresentation, RTLD_NOLOAD | RTLD_NOW), @"Module loaded before opt-in");
        storeID = @(argv[1]);
        origin = @(argv[2]);
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            const AuxWKAPI *loaded = AuxLoadBundledWebKit();
            dispatch_async(dispatch_get_main_queue(), ^{
                if ([mode isEqual:@"reject"]) {
                    Require(!loaded, @"Expected an invalid bridge to fail closed");
                    Require(!dlopen(module.fileSystemRepresentation, RTLD_NOLOAD | RTLD_NOW), @"Invalid bridge was loaded");
                    [NSApp terminate:nil];
                    return;
                }
                Require(loaded != NULL, @"Bundled module failed verification");
                api = loaded;
                host = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 800, 640)];
                if ([mode isEqual:@"media"] || [mode isEqual:@"extensions"]) {
                    player = [[TestMediaWindow alloc] initWithContentRect:host.frame
                        styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
                    player.contentView = host;
                }
                if (playback) {
                    // WebKit suspends media in a view without a visible window.
                    player = [[NSWindow alloc] initWithContentRect:NSMakeRect(30, 40, 640, 400)
                        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
                    player.title = @"Aux · Public FairPlay playback check";
                    player.contentView = host;
                    // Keep only the probe visible without activating it or
                    // changing which app receives keyboard input.
                    [player orderFrontRegardless];
                }
                if ([mode isEqual:@"workflow"]) CheckPrivateSessions();
                pane = api->create((__bridge void *)host, storeID.UTF8String, &pane, Notify);
                Require(pane && host.subviews.firstObject.hidden, @"Expected a hidden WebKit pane");
                api->show(pane, YES);
                if ([mode isEqual:@"extensions"]) {
                    SetCatalog(@[@"http://127.0.0.1/*"], @[@"*://*.chromewebstore.google.com/*"]);
                    api->load(pane, [origin stringByAppendingString:@"canceled"].UTF8String);
                    api->stop(pane);
                }
                api->load(pane, [origin stringByAppendingString:mode].UTF8String);
            });
        });
        [NSApp run];
    }
    return 0;
}
