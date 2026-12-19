// Copyright 2026 Aux Authors.
#import "AuxWebKit.h"
#import "AuxWKDownload.h"
#import "AuxWKExtensions.h"
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

static BOOL IsWebURL(NSURL *url) {
    return url.host.length && ([url.scheme.lowercaseString isEqual:@"https"] ||
                                [url.scheme.lowercaseString isEqual:@"http"]);
}

// The last private tab releases the session synchronously. WebKit may keep
// an old page alive for teardown, so testing the store's retain count or
// relying on a weak cache would leak its session into a newly opened tab.
@interface AuxWKSession : NSObject
@property(nonatomic) WKWebsiteDataStore *store;
@property(nonatomic) NSUInteger clients;
@end
@implementation AuxWKSession
@end

static NSMutableDictionary<NSUUID *, AuxWKSession *> *privateSessions;

// Let the network process finish persisting the profile at app shutdown.
// Releasing the last named data store at tab close can tear down its session
// while WebKit still holds cookie changes. Never export or copy cookies.
static NSMutableDictionary<NSUUID *, WKWebsiteDataStore *> *profiles;

// Local storage is written by the network process. A metadata query from
// the UI process alone can overtake a page's final writes. Let the old
// document detach first, while WebKit still owns a live connection.
static dispatch_group_t closingPages;

@interface AuxWKPageClose : NSObject <WKNavigationDelegate>
@property(nonatomic) WKWebView *view;
@property(nonatomic) WKNavigation *navigation;
@end

@implementation AuxWKPageClose
- (void)finish {
    if (!_view) return;
    _view.navigationDelegate = nil;
    _navigation = nil;
    _view = nil;
    dispatch_group_leave(closingPages);
}

+ (void)detach:(WKWebView *)view {
    if (!view.URL || !view.configuration.websiteDataStore.isPersistent) return;
    if (!closingPages) closingPages = dispatch_group_create();
    dispatch_group_enter(closingPages);
    AuxWKPageClose *close = [[self alloc] init];
    close.view = view;
    view.navigationDelegate = close;
    // The host, observers and UI delegate are already detached. The empty
    // replacement has no network resources and no visible history entry.
    close.navigation = [view loadHTMLString:@"" baseURL:nil];
    if (!close.navigation) return [close finish];
    // WKNavigationDelegate is weak. Retain the close operation until this
    // deadline, releasing its view as soon as WebKit answers.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC),
                   dispatch_get_main_queue(), ^{ [close finish]; });
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
        decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    BOOL blank = [action.request.URL.absoluteString isEqual:@"about:blank"];
    decide(blank ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    if (navigation == _navigation) [self finish];
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (navigation == _navigation) [self finish];
}

- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (navigation == _navigation) [self finish];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    [self finish];
}
@end

static void PrepareShutdown(void *context, void (*done)(void *)) {
    if (!closingPages) closingPages = dispatch_group_create();
    // Match this shutdown's keep-alive exactly once, even if a WebKit
    // process is wedged or replies after its deadline.
    __block BOOL completed = NO;
    dispatch_block_t finish = ^{
        if (completed) return;
        completed = YES;
        done(context);
    };
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), finish);
    dispatch_group_notify(closingPages, dispatch_get_main_queue(), ^{
        dispatch_group_t group = dispatch_group_create();
        for (WKWebsiteDataStore *store in profiles.allValues) {
            dispatch_group_enter(group);
            [store fetchDataRecordsOfTypes:[NSSet setWithObject:WKWebsiteDataTypeLocalStorage]
                         completionHandler:^(NSArray<WKWebsiteDataRecord *> *records) {
                dispatch_group_leave(group);
            }];
        }
        dispatch_group_notify(group, dispatch_get_main_queue(), finish);
    });
}

@interface AuxWKPane : NSObject <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, NSWindowDelegate>
@property(nonatomic) WKWebView *view;
@property(nonatomic) id<AuxWKExtensions> extensions;
@property(nonatomic) NSUUID *privateID;
@property(nonatomic) void *owner;
@property(nonatomic) AuxWKNotify notify;
@property(nonatomic) NSURL *committed;
@property(nonatomic) BOOL muted;
@property(nonatomic) NSMutableArray<WKScriptMessage *> *players;
@property(nonatomic) BOOL processTerminated;
@property(nonatomic) NSMutableSet<NSWindow *> *popups;
@end

@implementation AuxWKPane
// Dispatch notifications after WebKit's delegate stack unwinds. The host may
// tear down a pane in response to any event, including a failed first load.
- (void)emit:(AuxWKEvent)event value:(NSString *)value {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.notify) self.notify(self.owner, event, value.UTF8String ?: "");
    });
}

- (void)attach:(NSView *)host {
    if (_view.superview == host) return;
    [_view removeFromSuperview];
    if (host) {
        _view.frame = host.bounds;
        [host addSubview:_view positioned:NSWindowAbove relativeTo:nil];
    }
}

- (void)close {
    _notify = NULL;
    [_extensions detach];
    [_players removeAllObjects];
    _owner = NULL;
    for (NSWindow *popup in _popups.allObjects) [popup close];
    for (NSString *key in @[@"URL", @"title", @"loading", @"hasOnlySecureContent", @"serverTrust"])
        [_view removeObserver:self forKeyPath:key];
    _view.navigationDelegate = nil;
    _view.UIDelegate = nil;
    [_view.configuration.userContentController removeScriptMessageHandlerForName:@"media"
                                                                    contentWorld:WKContentWorld.defaultClientWorld];
    [_view stopLoading];
    [_view closeAllMediaPresentationsWithCompletionHandler:nil];
    [_view removeFromSuperview];
    if (!_privateID && !_processTerminated) [AuxWKPageClose detach:_view];
    _view = nil;
    if (_privateID) {
        AuxWKSession *session = privateSessions[_privateID];
        session.clients -= 1;
        if (!session.clients) [privateSessions removeObjectForKey:_privateID];
    }
}

- (void)reportURL {
    if (!_view.URL || [_committed isEqual:_view.URL]) return;
    _committed = _view.URL;
    [_extensions didCommit];
    [self emit:AUX_WK_COMMIT value:_committed.absoluteString];
}

- (void)observeValueForKeyPath:(NSString *)key ofObject:(id)object
                        change:(NSDictionary *)change context:(void *)context {
    if (object != _view) return;
    if ([key isEqual:@"loading"]) {
        [_extensions didChangeLoading];
        [self emit:AUX_WK_LOADING value:_view.loading ? @"1" : @"0"];
    } else if ([key isEqual:@"hasOnlySecureContent"] || [key isEqual:@"serverTrust"]) {
        [self emit:AUX_WK_SECURITY value:_committed.absoluteString];
    } else if ([key isEqual:@"title"]) {
        [_extensions didChangeTitle];
        [self emit:AUX_WK_TITLE value:_view.title];
    } else if (!_view.loading && _committed &&
               [_view.URL.scheme isEqual:_committed.scheme] &&
               [_view.URL.host isEqual:_committed.host] &&
               (_view.URL.port == _committed.port || [_view.URL.port isEqual:_committed.port])) {
        // pushState, replaceState and fragment navigation do not commit a
        // new document. Suppress both provisional URLs and origin changes.
        [self reportURL];
    }
}

- (void)webView:(WKWebView *)view didCommitNavigation:(WKNavigation *)navigation {
    if (view != _view) {
        view.window.title = view.URL.host ?: view.URL.absoluteString ?: @"Aux";
        return;
    }
    _processTerminated = NO;
    _committed = nil;
    [self reportURL];
    if (_players.count) {
        [_players removeAllObjects];
        [self emit:AUX_WK_AUDIO value:@"0"];
    }
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    if (view != _view) return;
    [self reportURL];
    [self emit:AUX_WK_TITLE value:view.title];
    [self emit:AUX_WK_READY value:view.URL.absoluteString];
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if ([error.domain isEqual:NSURLErrorDomain] && error.code == NSURLErrorCancelled) return;
    if (view == _view) [self emit:AUX_WK_FAILURE value:error.localizedDescription];
    else if (view.window) [[NSAlert alertWithError:error] beginSheetModalForWindow:view.window completionHandler:nil];
}

- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self webView:view didFailProvisionalNavigation:navigation withError:error];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    if (view == _view) {
        _processTerminated = YES;
        [self emit:AUX_WK_CRASH value:@"WebKit stopped. Reload the page to continue."];
    } else {
        view.navigationDelegate = nil;
        [view.window close];
    }
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
        decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    if (action.shouldPerformDownload) return decide(WKNavigationActionPolicyDownload);
    // Only link activations can be re-routed. Keep transactions, redirects,
    // history, script navigation, opener chains and nested frames in WebKit.
    if (view == _view && action.navigationType == WKNavigationTypeLinkActivated &&
        [action.request.HTTPMethod isEqual:@"GET"] && IsWebURL(action.request.URL)) {
        const char *url = action.request.URL.absoluteString.UTF8String;
        if (!action.targetFrame || (action.modifierFlags & NSEventModifierFlagCommand) ||
            action.buttonNumber == 2) {
            [self emit:AUX_WK_NEW_TAB value:action.request.URL.absoluteString];
            return decide(WKNavigationActionPolicyCancel);
        }
        if (action.targetFrame.mainFrame && action.sourceFrame.mainFrame &&
            _notify && _notify(_owner, AUX_WK_LINK, url))
            return decide(WKNavigationActionPolicyCancel);
    }
    decide(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response
        decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    NSString *disposition = nil;
    if ([response.response isKindOfClass:NSHTTPURLResponse.class]) {
        NSHTTPURLResponse *http = (NSHTTPURLResponse *)response.response;
        disposition = [http valueForHTTPHeaderField:@"Content-Disposition"];
    }
    NSString *kind = [[disposition componentsSeparatedByString:@";"].firstObject
        stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    BOOL download = !response.canShowMIMEType || [kind.lowercaseString isEqual:@"attachment"];
    decide(download ? WKNavigationResponsePolicyDownload : WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)view navigationAction:(WKNavigationAction *)action
        didBecomeDownload:(WKDownload *)download {
    AuxWKHandleDownload(download);
}

- (void)webView:(WKWebView *)view navigationResponse:(WKNavigationResponse *)response
        didBecomeDownload:(WKDownload *)download {
    AuxWKHandleDownload(download);
}

// A script-created window may be an OAuth popup, about:blank composed by
// its opener, or a POST target. Returning a view with WebKit's configuration
// preserves that transaction and window.opener without replaying the request.
- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
        forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    if (!view.window) return nil;
    NSScreen *screen = view.window.screen ?: NSScreen.mainScreen;
    NSRect frame = screen.visibleFrame;
    NSSize size = NSMakeSize(features.width ? features.width.doubleValue : view.bounds.size.width,
                             features.height ? features.height.doubleValue : view.bounds.size.height);
    size.width = MIN(frame.size.width, MAX(size.width, 1));
    size.height = MIN(frame.size.height, MAX(size.height, 1));
    NSRect bounds = NSMakeRect(NSMidX(frame) - size.width / 2, NSMidY(frame) - size.height / 2,
                               size.width, size.height);
    NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
    NSWindow *popup = [[NSWindow alloc] initWithContentRect:bounds styleMask:style
                                                  backing:NSBackingStoreBuffered defer:NO];
    popup.releasedWhenClosed = NO;
    popup.delegate = self;
    popup.title = view.URL.host ?: @"Aux";
    WKWebView *child = [[WKWebView alloc] initWithFrame:popup.contentView.bounds configuration:configuration];
    child.UIDelegate = self;
    child.navigationDelegate = self;
    child.allowsBackForwardNavigationGestures = YES;
    popup.contentView = child;
    if (!_popups) _popups = [NSMutableSet set];
    [_popups addObject:popup];
    [popup makeKeyAndOrderFront:nil];
    return child;
}

- (void)webViewDidClose:(WKWebView *)view {
    if ([_popups containsObject:view.window]) [view.window close];
}

- (void)windowWillClose:(NSNotification *)notification {
    NSWindow *popup = notification.object;
    WKWebView *view = (WKWebView *)popup.contentView;
    BOOL live = view.navigationDelegate == self;
    view.UIDelegate = nil;
    view.navigationDelegate = nil;
    if (live && !_privateID) [AuxWKPageClose detach:view];
    [_popups removeObject:popup];
}

- (void)webView:(WKWebView *)view runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
        initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))complete {
    if (!view.window) return complete(nil);
    NSOpenPanel *panel = NSOpenPanel.openPanel;
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.canChooseFiles = !parameters.allowsDirectories;
    [panel beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse result) {
        complete(result == NSModalResponseOK ? panel.URLs : nil);
    }];
}

static NSAlert *Dialog(WKFrameInfo *frame, NSString *message, BOOL cancel) {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = frame.securityOrigin.host.length ? frame.securityOrigin.host : @"Web page";
    alert.informativeText = message;
    [alert addButtonWithTitle:@"OK"];
    if (cancel) [alert addButtonWithTitle:@"Cancel"];
    return alert;
}

- (void)webView:(WKWebView *)view runJavaScriptAlertPanelWithMessage:(NSString *)message
        initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))complete {
    if (!view.window) return complete();
    [Dialog(frame, message, NO) beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse result) {
        complete();
    }];
}

- (void)webView:(WKWebView *)view runJavaScriptConfirmPanelWithMessage:(NSString *)message
        initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))complete {
    if (!view.window) return complete(NO);
    [Dialog(frame, message, YES) beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse result) {
        complete(result == NSAlertFirstButtonReturn);
    }];
}

- (void)webView:(WKWebView *)view runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
        defaultText:(NSString *)text initiatedByFrame:(WKFrameInfo *)frame
        completionHandler:(void (^)(NSString *))complete {
    if (!view.window) return complete(nil);
    NSAlert *alert = Dialog(frame, prompt, YES);
    NSTextField *input = [NSTextField textFieldWithString:text ?: @""];
    input.frame = NSMakeRect(0, 0, 280, input.fittingSize.height);
    alert.accessoryView = input;
    alert.window.initialFirstResponder = input;
    [alert beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse result) {
        complete(result == NSAlertFirstButtonReturn ? input.stringValue : nil);
    }];
}

- (WKScriptMessage *)currentPlayer {
    for (WKScriptMessage *player in _players.reverseObjectEnumerator) {
        if ([player.body[@"playing"] boolValue]) return player;
    }
    return _players.lastObject;
}

- (void)send:(NSString *)action to:(WKScriptMessage *)player {
    if (!player) return;
    [_view callAsyncJavaScript:@"auxMediaCommand(documentId, action)"
                     arguments:@{@"documentId":player.body[@"id"], @"action":action}
                       inFrame:player.frameInfo inContentWorld:WKContentWorld.defaultClientWorld
             completionHandler:nil];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (!_view || message.webView != _view) return;
    NSDictionary *state = message.body;
    if ([state[@"muted"] boolValue] != _muted)
        [self send:_muted ? @"mute" : @"unmute" to:message];
    NSUInteger index = [_players indexOfObjectPassingTest:^BOOL(WKScriptMessage *player, NSUInteger i, BOOL *stop) {
        return [player.body[@"id"] isEqual:state[@"id"]];
    }];
    BOOL active = [state[@"active"] boolValue];
    if (index == NSNotFound && !active) return;
    if (index != NSNotFound) [_players removeObjectAtIndex:index];
    if (active) [_players addObject:message];
    [self emit:AUX_WK_AUDIO value:[self.currentPlayer.body[@"playing"] boolValue] ? @"1" : @"0"];
}
@end

// WKWebView on macOS identifies only the rendering engine. Sites such as
// Spotify serve a mobile app launcher unless the browser tokens are present.
// Keep WebKit's own platform / engine string and identify Aux as well.
static NSString *DesktopBrowserName(void) {
    static NSString *name;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSBundle *safari = [NSBundle bundleWithPath:@"/Applications/Safari.app"];
        NSString *version = [safari objectForInfoDictionaryKey:@"CFBundleShortVersionString"];
        if (!version.length) {
            // macOS 15 shipped Safari 18. From 26 on their versions align.
            NSOperatingSystemVersion os = NSProcessInfo.processInfo.operatingSystemVersion;
            version = os.majorVersion < 26 ? @"18.0" :
                [NSString stringWithFormat:@"%ld.%ld", os.majorVersion, os.minorVersion];
        }
        name = [NSString stringWithFormat:@"Version/%@ Safari/605.1.15 Aux", version];
    });
    return name;
}

static void *Create(void *parent, const char *storage, void *owner, AuxWKNotify notify) {
    if (!NSThread.isMainThread || !parent || !storage || !notify) return NULL;
    NSString *key = [NSString stringWithUTF8String:storage];
    BOOL ephemeral = [key hasPrefix:@"private:"];
    NSString *uuid = ephemeral ? [key substringFromIndex:@"private:".length] : key;
    NSUUID *identifier = [[NSUUID alloc] initWithUUIDString:uuid];
    if (!identifier || [identifier.UUIDString isEqual:@"00000000-0000-0000-0000-000000000000"])
        return NULL;

    AuxWKPane *pane = [[AuxWKPane alloc] init];
    pane.owner = owner;
    pane.notify = notify;
    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    if (ephemeral) {
        if (!privateSessions) privateSessions = [NSMutableDictionary dictionary];
        AuxWKSession *session = privateSessions[identifier];
        if (!session) {
            session = [[AuxWKSession alloc] init];
            session.store = WKWebsiteDataStore.nonPersistentDataStore;
            privateSessions[identifier] = session;
        }
        session.clients += 1;
        pane.privateID = identifier;
        configuration.websiteDataStore = session.store;
    } else {
        if (!profiles) profiles = [NSMutableDictionary dictionary];
        if (!profiles[identifier])
            profiles[identifier] = [WKWebsiteDataStore dataStoreForIdentifier:identifier];
        configuration.websiteDataStore = profiles[identifier];
    }
    pane.extensions = AuxConfigureExtensions(configuration, identifier);
    configuration.applicationNameForUserAgent = DesktopBrowserName();
    configuration.defaultWebpagePreferences.preferredContentMode = WKContentModeDesktop;
    configuration.preferences.elementFullscreenEnabled = YES;
    pane.players = [NSMutableArray array];
    WKContentWorld *world = WKContentWorld.defaultClientWorld;
    WKUserContentController *controller = configuration.userContentController;
    [controller addScriptMessageHandler:pane contentWorld:world name:@"media"];
    static const unsigned char relay[] = {
#embed "MediaRelay.js"
    };
    static const unsigned char media[] = {
#embed "Media.js"
    };
    [controller addUserScript:[[WKUserScript alloc]
        initWithSource:[[NSString alloc] initWithBytes:relay length:sizeof(relay) encoding:NSUTF8StringEncoding]
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO inContentWorld:world]];
    [controller addUserScript:[[WKUserScript alloc]
        initWithSource:[[NSString alloc] initWithBytes:media length:sizeof(media) encoding:NSUTF8StringEncoding]
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO inContentWorld:WKContentWorld.pageWorld]];
    WKWebView *view = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:configuration];
    pane.view = view;
    [pane.extensions attach:view];
    view.hidden = YES;
    view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    view.allowsBackForwardNavigationGestures = YES;
    view.allowsMagnification = YES;
    view.navigationDelegate = pane;
    view.UIDelegate = pane;
    for (NSString *key in @[@"URL", @"title", @"loading", @"hasOnlySecureContent", @"serverTrust"])
        [view addObserver:pane forKeyPath:key options:0 context:NULL];
    [pane attach:(__bridge NSView *)parent];
    return (__bridge_retained void *)pane;
}

static AuxWKPane *Pane(void *pane) { return (__bridge AuxWKPane *)pane; }
static void Destroy(void *pane) { [(__bridge_transfer AuxWKPane *)pane close]; }
static void Navigate(void *pane, void (^action)(WKWebView *)) {
    __weak WKWebView *view = Pane(pane).view;
    dispatch_block_t navigation = ^{ action(view); };
    if (![Pane(pane).extensions deferNavigation:navigation]) navigation();
}
static void Load(void *pane, const char *url) {
    NSURL *address = url ? [NSURL URLWithString:[NSString stringWithUTF8String:url]] : nil;
    if (!IsWebURL(address)) {
        [Pane(pane) emit:AUX_WK_FAILURE value:@"WebKit requires an HTTP or HTTPS address."];
        return;
    }
    Navigate(pane, ^(WKWebView *view) { [view loadRequest:[NSURLRequest requestWithURL:address]]; });
}
static void Show(void *pane, int visible) {
    Pane(pane).view.hidden = !visible;
    if (visible) [Pane(pane).extensions focus];
}
static void Focus(void *pane) {
    WKWebView *view = Pane(pane).view;
    if (!view.hidden) {
        [Pane(pane).extensions focus];
        [view.window makeFirstResponder:view];
    }
}
static void Reload(void *pane) {
    Navigate(pane, ^(WKWebView *view) { [view reload]; });
}
static void Stop(void *pane) {
    [Pane(pane).extensions cancelNavigation];
    [Pane(pane).view stopLoading];
}
static int CanGo(void *pane, int direction) {
    WKWebView *view = Pane(pane).view;
    return direction < 0 ? view.canGoBack : view.canGoForward;
}
static void Go(void *pane, int direction) {
    Navigate(pane, ^(WKWebView *view) {
        if (direction < 0) [view goBack];
        else [view goForward];
    });
}
static void Zoom(void *pane, double factor) {
    if (factor > 0 && isfinite(factor)) Pane(pane).view.pageZoom = factor;
}
static void Reparent(void *pane, void *parent) { [Pane(pane) attach:(__bridge NSView *)parent]; }

static const void *CopyServerTrust(void *pane, const char *url, int *secure) {
    AuxWKPane *page = Pane(pane);
    WKWebView *view = page.view;
    *secure = 0;
    if (![page.committed.scheme.lowercaseString isEqual:@"https"] ||
        ![page.committed.absoluteString isEqual:[NSString stringWithUTF8String:url]] ||
        ![view.URL isEqual:page.committed]) return NULL;
    SecTrustRef trust = view.serverTrust;
    if (!trust) return NULL;
    *secure = view.hasOnlySecureContent;
    return CFRetain(trust);
}

static AuxWKMediaState MediaState(void *pane) {
    NSDictionary *state = Pane(pane).currentPlayer.body;
    return (AuxWKMediaState){[state[@"active"] boolValue], [state[@"playing"] boolValue],
        [state[@"previous"] boolValue], [state[@"next"] boolValue], [state[@"pip"] boolValue],
        [state[@"title"] UTF8String]};
}

static void MediaCommand(void *pane, AuxWKMediaCommand command) {
    AuxWKPane *page = Pane(pane);
    switch (command) {
        case AUX_WK_MUTE:
        case AUX_WK_UNMUTE:
            page.muted = command == AUX_WK_MUTE;
            for (WKScriptMessage *player in page.players)
                [page send:page.muted ? @"mute" : @"unmute" to:player];
            break;
        case AUX_WK_PAUSE:
            for (WKScriptMessage *player in page.players)
                if ([player.body[@"playing"] boolValue]) [page send:@"pause" to:player];
            break;
        case AUX_WK_PLAY: [page send:@"play" to:page.currentPlayer]; break;
        case AUX_WK_PREVIOUS: [page send:@"previoustrack" to:page.currentPlayer]; break;
        case AUX_WK_NEXT: [page send:@"nexttrack" to:page.currentPlayer]; break;
        case AUX_WK_TOGGLE_PIP: [page send:@"pip" to:page.currentPlayer]; break;
    }
}

static void SetExtensions(void *pane, const void *catalog) {
    [Pane(pane).extensions updateCatalog:(__bridge NSDictionary *)catalog];
}
static int ExtensionAction(void *pane, const char *identifier) {
    return identifier && [Pane(pane).extensions performAction:[NSString stringWithUTF8String:identifier]];
}

const AuxWKAPI *AuxWebKitV1(void) {
    static const AuxWKAPI api = {AUX_WK_API_VERSION, Create, Destroy, Load, Show, Focus, Reload, Stop, CanGo, Go, Zoom, Reparent, PrepareShutdown, CopyServerTrust, MediaState, MediaCommand, SetExtensions, ExtensionAction};
    return &api;
}
