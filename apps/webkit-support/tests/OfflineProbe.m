#import "AuxWebKitLoader.h"
#import <WebKit/WebKit.h>

static void require(BOOL passed, const char *what) {
    if (!passed) {
        fprintf(stderr, "Failed %s\n", what);
        exit(1);
    }
}

@interface Event : NSObject
@property BOOL canShowMIMEType;
@property BOOL shouldPerformDownload;
@property NSHTTPURLResponse *response;
@property(weak) id delegate;
@property NSDictionary *body;
@property id webView;
@end
@implementation Event
@end

@protocol Pane
@property id view;
@property NSMutableArray *players;
- (void)webView:(id)view decidePolicyForNavigationResponse:(id)response
    decisionHandler:(void (^)(WKNavigationResponsePolicy))decide;
- (void)webView:(id)view decidePolicyForNavigationAction:(id)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide;
- (void)webView:(id)view navigationAction:(id)action didBecomeDownload:(id)download;
- (void)webView:(id)view navigationResponse:(id)response didBecomeDownload:(id)download;
- (void)userContentController:(id)controller didReceiveScriptMessage:(id)message;
@end

static void checkDownloads(id<Pane> pane) {
    NSURL *url = [NSURL URLWithString:@"https://example.invalid/sample"];
    for (int test = 0; test < 4; ++test) {
        Event *event = [Event new];
        event.canShowMIMEType = test != 3;
        NSDictionary *headers = test == 0 ? @{} : @{@"Content-Disposition":
            test == 1 ? @"inline" : test == 2 ? @" AtTaChMeNt ; filename=file.txt" : @"inline"};
        event.response = [[NSHTTPURLResponse alloc] initWithURL:url statusCode:200
            HTTPVersion:@"HTTP/1.1" headerFields:headers];
        __block NSInteger result = -1;
        [pane webView:nil decidePolicyForNavigationResponse:event
            decisionHandler:^(WKNavigationResponsePolicy policy) { result = policy; }];
        require(result == (test < 2 ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyDownload),
                "response routing");
    }
    Event *action = [Event new];
    action.shouldPerformDownload = YES;
    __block NSInteger result = -1;
    [pane webView:nil decidePolicyForNavigationAction:action
        decisionHandler:^(WKNavigationActionPolicy policy) { result = policy; }];
    require(result == WKNavigationActionPolicyDownload, "download action");
    for (int test = 0; test < 2; ++test) {
        Event *file = [Event new];
        if (test == 0) [pane webView:nil navigationAction:action didBecomeDownload:file];
        else [pane webView:nil navigationResponse:[Event new] didBecomeDownload:file];
        require([file.delegate isKindOfClass:NSClassFromString(@"AuxWKDownload")], "download retained");
        [file.delegate downloadDidFinish:(WKDownload *)file];
        require(!file.delegate, "download released");
    }
    puts("Downloads passed four response policies, one action and two delegate lifecycles");
}

static void checkMedia(const AuxWKAPI *api, id<Pane> pane) {
    void *token = (__bridge void *)pane;
    pane.players = [NSMutableArray array];
    pane.view = [NSObject new];
    void (^send)(NSString *, BOOL, BOOL, BOOL) = ^(NSString *doc, BOOL valid, BOOL active, BOOL playing) {
        Event *event = [Event new];
        event.webView = valid ? pane.view : [NSObject new];
        event.body = @{@"id": doc, @"title": doc, @"playing": @(playing), @"active": @(active),
            @"next": @YES, @"previous": @NO, @"pip": @YES};
        [pane userContentController:nil didReceiveScriptMessage:event];
    };
    send(@"ignored", NO, YES, YES);
    require(!api->media_state(token).active, "ignore unrelated messages");
    send(@"one", YES, YES, YES);
    send(@"two", YES, YES, NO);
    AuxWKMediaState state = api->media_state(token);
    require(state.active && state.playing && state.next_track && !state.previous_track &&
            state.picture_in_picture && !strcmp(state.title,"one"), "playing takes priority");
    send(@"two", YES, YES, YES);
    require(!strcmp(api->media_state(token).title, "two"), "newest playing wins");
    send(@"two", YES, NO, NO);
    require(!strcmp(api->media_state(token).title, "one"), "other frame remains");
    send(@"one", YES, NO, NO);
    require(!api->media_state(token).active && !pane.players.count, "clear final player");
    pane.view = nil;
    puts("Media passed document, player, metadata and teardown checks");
}

static int calls;

static void completed(void *context) {
    require(context == &calls && NSThread.isMainThread, "shutdown callback");
    calls++;
}

static int notify(void *owner, AuxWKEvent event, const char *value) {
    require(NO, "unexpected callback");
    return 0;
}

static void checkAPI(const AuxWKAPI *api) {
    require(api && api->version == AUX_WK_API_VERSION && api->version == 3, "API revision");
    require(api->create && api->destroy && api->load && api->show && api->focus && api->reload &&
        api->stop && api->can_go && api->go && api->zoom && api->reparent && api->prepare_shutdown &&
        api->copy_server_trust && api->media_state && api->media_command && api->set_extensions &&
        api->extension_action, "complete function table");
    int token = 0;
    require(!api->create(NULL, "invalid", NULL, notify), "missing parent");
    require(!api->create(&token, NULL, NULL, notify), "missing identifier");
    require(!api->create(&token, "invalid", NULL, notify), "invalid identifier");
    require(!api->create(&token, "private:00000000-0000-0000-0000-000000000000", NULL, notify), "zero identifier");
    require(!api->create(&token, "invalid", NULL, NULL), "missing callback");
    puts("Revision 3 returned 17 operations and rejected five invalid creation calls");
    id<Pane> pane = [NSClassFromString(@"AuxWKPane") new];
    require(pane != nil, "pane class");
    checkDownloads(pane);
    checkMedia(api,pane);
    int secure = 1;
    require(!api->copy_server_trust((__bridge void *)pane,"https://example.invalid/", &secure)
        && secure == 0, "no trust on uncommitted page");
    require(!api->extension_action((__bridge void *)pane, "uninstalled"), "no extension catalog");
    api->prepare_shutdown(&calls,completed);
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:6.0];
    while ([until timeIntervalSinceNow] > 0) {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, false);
    }
    require(calls == 1,"shutdown exactly once through watchdog");
    puts("Trust, extension fallback and single shutdown callback passed");
}

int main(int argc, char **argv) {
    @autoreleasepool {
        require(argc == 2, "probe arguments");
        NSString *mode = @(argv[1]);
        NSString *path = [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"AuxWebKit.dylib"];
        require(path && !dlopen(path.fileSystemRepresentation,RTLD_NOLOAD|RTLD_NOW), "starts unloaded");
        __block const AuxWKAPI *api = NULL;
        if ([mode isEqual:@"unsigned-abi"]) {
            void *image = dlopen(path.fileSystemRepresentation,RTLD_LOCAL|RTLD_NOW);
            require(image != NULL, "standalone bridge load");
            AuxWKEntryPoint entry = (AuxWKEntryPoint)dlsym(image,"AuxWebKitV1");
            require(entry && entry() == entry(), "stable module table");
            api = entry();
        } else {
            dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
                api = AuxLoadBundledWebKit();
                dispatch_semaphore_signal(semaphore);
            });
            require(dispatch_semaphore_wait(semaphore,dispatch_time(DISPATCH_TIME_NOW,8*NSEC_PER_SEC))==0,
                    "loader completed");
            if ([mode isEqual:@"reject"]) {
                require(!api && !dlopen(path.fileSystemRepresentation,RTLD_NOLOAD|RTLD_NOW), "reject before load");
                puts("Production loader rejected the unsigned image before mapping it");
                return 0;
            }
            require([mode isEqual:@"signed"] && api, "accepted signed module loaded");
            puts("Production loader accepted the release image");
        }
        checkAPI(api);
    }
    return 0;
}
