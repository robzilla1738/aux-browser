// Copyright 2026 Aux Authors.
#import "AuxWKExtensions.h"
#import <AppKit/AppKit.h>

@class AuxExtensionProfile;

API_AVAILABLE(macos(15.4))
@interface AuxExtensionTab : NSObject <AuxWKExtensions, WKWebExtensionTab>
@property(nonatomic) AuxExtensionProfile *profile;
@property(nonatomic, weak) WKWebView *view;
@property(nonatomic, copy) dispatch_block_t navigation;
@end

// One native controller and one logical window per website data store.
// Chromium tabs and other profiles are never exposed through this window.
API_AVAILABLE(macos(15.4))
@interface AuxExtensionProfile : NSObject <WKWebExtensionControllerDelegate, WKWebExtensionWindow>
@property(nonatomic) WKWebExtensionController *controller;
@property(nonatomic) NSMutableArray<AuxExtensionTab *> *tabs;
@property(nonatomic, weak) AuxExtensionTab *active;
@property(nonatomic) BOOL ephemeral;
@property(nonatomic) NSMutableDictionary<NSString *, NSDictionary *> *privateInstalls;
@property(nonatomic) NSDictionary<NSString *, NSDictionary *> *catalog;
@property(nonatomic) NSMutableDictionary<NSString *, WKWebExtensionContext *> *contexts;
@property(nonatomic) NSMutableDictionary<NSString *, NSObject *> *pending;
@property(nonatomic) WKWebExtensionAction *popup;
@property(nonatomic) BOOL awaitingPresentation;
- (void)update:(NSDictionary *)catalog;
- (void)activate:(AuxExtensionTab *)tab;
@end

@implementation AuxExtensionTab
- (void)attach:(WKWebView *)view {
    _view = view;
    [_profile.tabs addObject:self];
    if (_profile.tabs.count == 1) {
        _profile.active = self;
        [_profile.controller didOpenWindow:_profile];
        [_profile.controller didFocusWindow:_profile];
    } else {
        [_profile.controller didOpenTab:self];
    }
}

- (void)detach {
    _navigation = nil;
    if (_profile.active == self) {
        [_profile.popup closePopup];
        _profile.popup = nil;
    }
    if (_profile.tabs.count == 1) {
        [_profile.controller didCloseWindow:_profile];
        [_profile.tabs removeObject:self];
        [_profile update:@{}];
    } else {
        [_profile.tabs removeObject:self];
        if (_profile.active == self) [_profile activate:_profile.tabs.lastObject];
        [_profile.controller didCloseTab:self windowIsClosing:NO];
    }
    _view = nil;
    _profile = nil;
}

- (void)focus {
    [_profile activate:self];
}

- (void)didCommit {
    [_profile.controller didChangeTabProperties:WKWebExtensionTabChangedPropertiesURL forTab:self];
}

- (void)didChangeTitle {
    [_profile.controller didChangeTabProperties:WKWebExtensionTabChangedPropertiesTitle forTab:self];
}

- (void)didChangeLoading {
    [_profile.controller didChangeTabProperties:WKWebExtensionTabChangedPropertiesLoading forTab:self];
}

- (void)updateCatalog:(NSDictionary *)catalog {
    [_profile update:catalog];
}

- (BOOL)deferNavigation:(dispatch_block_t)navigation {
    // Never navigate before document_start scripts are registered. A second
    // load replaces the first one and Stop or teardown cancels it outright.
    _navigation = _profile.pending.count ? navigation : nil;
    return _navigation != nil;
}

- (void)cancelNavigation {
    _navigation = nil;
}

- (WKWebView *)webViewForWebExtensionContext:(WKWebExtensionContext *)context {
    return _view;
}

- (id<WKWebExtensionWindow>)windowForWebExtensionContext:(WKWebExtensionContext *)context {
    return _profile;
}

- (NSUInteger)indexInWindowForWebExtensionContext:(WKWebExtensionContext *)context {
    return [_profile.tabs indexOfObject:self];
}

- (BOOL)shouldGrantPermissionsOnUserGestureForWebExtensionContext:(WKWebExtensionContext *)context {
    NSURL *url = _view.URL;
    if (![url.scheme isEqual:@"http"] && ![url.scheme isEqual:@"https"]) return NO;
    for (WKWebExtensionMatchPattern *denied in context.deniedPermissionMatchPatterns)
        if ([denied matchesURL:url]) return NO;
    return YES;
}

- (BOOL)performAction:(NSString *)identifier {
    WKWebExtensionContext *context = _profile.contexts[identifier];
    NSDictionary *manifest = context.webExtension.manifest;
    // Keep native-messaging integrations and Chromium side panels on their
    // existing path. Do not redirect an action synthesized by Chromium.
    if ((!manifest[@"action"] && !manifest[@"browser_action"] && !manifest[@"page_action"]) ||
        manifest[@"side_panel"] || [_profile.catalog[identifier][@"permissions"] containsObject:@"nativeMessaging"])
        return NO;
    WKWebExtensionAction *action = [context actionForTab:self];
    if (!action.enabled) return NO;
    [self focus];
    [_profile.popup closePopup];
    _profile.popup = action.presentsPopup ? action : nil;
    _profile.awaitingPresentation = action.presentsPopup;
    [context performActionForTab:self];
    return YES;
}
@end

@implementation AuxExtensionProfile
- (instancetype)initWithStore:(WKWebsiteDataStore *)store identifier:(NSUUID *)identifier {
    if (!(self = [super init])) return nil;
    _ephemeral = !store.persistent;
    if (_ephemeral) _privateInstalls = [NSMutableDictionary dictionary];
    WKWebExtensionControllerConfiguration *config = _ephemeral
        ? WKWebExtensionControllerConfiguration.nonPersistentConfiguration
        : [WKWebExtensionControllerConfiguration configurationWithIdentifier:identifier];
    config.defaultWebsiteDataStore = store;
    _controller = [[WKWebExtensionController alloc] initWithConfiguration:config];
    _controller.delegate = self;
    _tabs = [NSMutableArray array];
    _contexts = [NSMutableDictionary dictionary];
    _pending = [NSMutableDictionary dictionary];
    _catalog = @{};
    return self;
}

- (void)activate:(AuxExtensionTab *)tab {
    if (_active == tab) return;
    AuxExtensionTab *previous = _active;
    [_popup closePopup];
    _popup = nil;
    _active = tab;
    [_controller didActivateTab:tab previousActiveTab:previous];
}

- (NSArray<id<WKWebExtensionWindow>> *)webExtensionController:(WKWebExtensionController *)controller
                             openWindowsForExtensionContext:(WKWebExtensionContext *)context {
    return _tabs.count ? @[self] : @[];
}

- (id<WKWebExtensionWindow>)webExtensionController:(WKWebExtensionController *)controller
               focusedWindowForExtensionContext:(WKWebExtensionContext *)context {
    return _tabs.count ? self : nil;
}

- (NSArray<id<WKWebExtensionTab>> *)tabsForWebExtensionContext:(WKWebExtensionContext *)context {
    return [_tabs copy];
}

- (id<WKWebExtensionTab>)activeTabForWebExtensionContext:(WKWebExtensionContext *)context {
    return _active;
}

- (BOOL)isPrivateForWebExtensionContext:(WKWebExtensionContext *)context {
    return _ephemeral;
}

- (void)webExtensionController:(WKWebExtensionController *)controller
         presentPopupForAction:(WKWebExtensionAction *)action
           forExtensionContext:(WKWebExtensionContext *)context
             completionHandler:(void (^)(NSError *))completion {
    WKWebView *view = _active.view;
    if (!_awaitingPresentation || action != _popup || !view.window || view.hidden || !action.popupPopover) {
        completion([NSError errorWithDomain:NSCocoaErrorDomain code:NSUserCancelledError userInfo:nil]);
        return;
    }
    _awaitingPresentation = NO;
    NSPopover *popup = action.popupPopover;
    popup.behavior = NSPopoverBehaviorTransient;
    NSRect bounds = view.bounds;
    NSRect anchor = NSMakeRect(NSMaxX(bounds) - 24, view.flipped ? NSMinY(bounds) : NSMaxY(bounds), 1, 1);
    [popup showRelativeToRect:anchor ofView:view preferredEdge:NSRectEdgeMinY];
    completion(nil);
}

- (BOOL)setPermissions:(NSDictionary *)descriptor forContext:(WKWebExtensionContext *)context {
    WKWebExtension *extension = context.webExtension;
    for (AuxExtensionTab *tab in _tabs) [context clearUserGestureInTab:tab];
    // The package declares what it wants. Chromium decides what it has.
    NSMutableDictionary *grants = [NSMutableDictionary dictionary];
    for (NSString *name in descriptor[@"permissions"]) {
        if ([extension.requestedPermissions containsObject:name] ||
            [extension.optionalPermissions containsObject:name])
            grants[name] = NSDate.distantFuture;
    }
    [grants removeObjectForKey:WKWebExtensionPermissionNativeMessaging];
    context.grantedPermissions = grants;
    NSMutableDictionary *allowed = [NSMutableDictionary dictionary];
    NSMutableDictionary *denied = [NSMutableDictionary dictionary];
    for (NSString *value in descriptor[@"allowed"]) {
        WKWebExtensionMatchPattern *pattern = [WKWebExtensionMatchPattern matchPatternWithString:value];
        if (pattern) allowed[pattern] = NSDate.distantFuture;
    }
    for (NSString *value in descriptor[@"denied"]) {
        WKWebExtensionMatchPattern *pattern = [WKWebExtensionMatchPattern matchPatternWithString:value];
        if (!pattern) return NO;  // Never silently drop a Chromium restriction.
        denied[pattern] = NSDate.distantFuture;
        [allowed removeObjectForKey:pattern];
    }
    context.grantedPermissionMatchPatterns = allowed;
    context.deniedPermissionMatchPatterns = denied;
    return YES;
}

// WebKit storage.local is keyed by runtime.id, even when the resource URL
// changes. Keep that public identifier stable for messaging. Give a reinstall
// a new, opaque resource origin and clear only its prior WebKit record.
- (void)registerExtension:(WKWebExtension *)extension identifier:(NSString *)identifier token:(NSObject *)token {
    NSDictionary *descriptor = _catalog[identifier];
    NSString *key = [NSString stringWithFormat:@"AuxWebKit.Install.%@.%@",
                     _controller.configuration.identifier.UUIDString, identifier];
    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    NSDictionary *old = _ephemeral ? _privateInstalls[identifier] : [defaults dictionaryForKey:key];
    BOOL same = [old[@"epoch"] isEqual:descriptor[@"installation"]];
    NSDictionary *install = same ? old : @{@"epoch":descriptor[@"installation"],
                                           @"origin":NSUUID.UUID.UUIDString.lowercaseString};
    WKWebExtensionContext *context = [WKWebExtensionContext contextForExtension:extension];
    context.uniqueIdentifier = identifier;
    context.baseURL = [NSURL URLWithString:[NSString stringWithFormat:@"webkit-extension://%@/", install[@"origin"]]];
    context.hasAccessToPrivateData = _ephemeral;
    context.unsupportedAPIs = [NSSet setWithObjects:@"browser.runtime.connectNative",
                               @"browser.runtime.sendNativeMessage", nil];
    __weak AuxExtensionProfile *weakProfile = self;
    void (^complete)(NSError *) = ^(NSError *error) {
        AuxExtensionProfile *profile = weakProfile;
        if (profile.pending[identifier] != token) return;
        // An extension with a broken worker may still supply CSS and scripts.
        // Release its pending navigation on success and failure alike.
        [profile.pending removeObjectForKey:identifier];
        [profile resumeNavigations];
    };
    void (^finish)(BOOL) = ^(BOOL ready) {
        if (self.pending[identifier] != token) return;
        if (ready && [self setPermissions:descriptor forContext:context]) {
            if (self.ephemeral) self.privateInstalls[identifier] = install;
            else if (!same) [defaults setObject:install forKey:key];
            if ([self.controller loadExtensionContext:context error:nil]) {
                self.contexts[identifier] = context;
                // On a cold store, registering the context does not mean the
                // background listener for a document_start message exists yet.
                // Start workers concurrently with the other registrations.
                if (extension.hasBackgroundContent && extension.manifest[@"content_scripts"]) {
                    [context loadBackgroundContentWithCompletionHandler:complete];
                    // A worker with stalled top-level initialization must not
                    // hold this profile's pages indefinitely. Only release the
                    // navigation wait. The registered context stays live, and
                    // the token makes a late callback or reinstall harmless.
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC),
                                   dispatch_get_main_queue(), ^{ complete(nil); });
                    return;
                }
            }
        }
        complete(nil);
    };
    if (!old || same) return finish(YES);
    // Session storage dies with the old context and cannot be queried
    // once the context is unloaded.
    NSSet *types = [NSSet setWithObjects:WKWebExtensionDataTypeLocal, WKWebExtensionDataTypeSynchronized, nil];
    [_controller fetchDataRecordOfTypes:types forExtensionContext:context completionHandler:^(WKWebExtensionDataRecord *record) {
        if (self.pending[identifier] != token) return;
        if (!record) return finish(YES);
        if (record.errors.count) return finish(NO);
        [self.controller removeDataOfTypes:types fromDataRecords:@[record] completionHandler:^{
            finish(!record.errors.count);
        }];
    }];
}

- (void)resumeNavigations {
    if (_pending.count) return;
    for (AuxExtensionTab *tab in [_tabs copy]) {
        dispatch_block_t navigation = tab.navigation;
        tab.navigation = nil;
        if (navigation) navigation();
    }
}

- (void)update:(NSDictionary *)catalog {
    if ([_catalog isEqual:catalog]) return;
    NSDictionary *previous = _catalog;
    _catalog = [catalog copy];
    for (NSString *identifier in previous) {
        if ([previous[identifier] isEqual:catalog[identifier]]) continue;
        WKWebExtensionContext *context = _contexts[identifier];
        if (!context) {
            [_pending removeObjectForKey:identifier];
            continue;
        }
        if (_popup.webExtensionContext == context) {
            [_popup closePopup];
            _popup = nil;
        }
        // Changing site access must not restart an extension or drop private
        // in-memory storage. Package replacement still gets a fresh context.
        NSDictionary *old = previous[identifier], *next = catalog[identifier];
        if ([old[@"path"] isEqual:next[@"path"]] &&
            [old[@"version"] isEqual:next[@"version"]] &&
            [old[@"installation"] isEqual:next[@"installation"]] &&
            [self setPermissions:next forContext:context]) continue;
        // Preserve an in-flight worker when only the granted sites change.
        // Invalidate it before unloading or replacing the extension.
        [_pending removeObjectForKey:identifier];
        [_controller unloadExtensionContext:context error:nil];
        [_contexts removeObjectForKey:identifier];
    }
    for (NSString *identifier in catalog) {
        if (_contexts[identifier] || [previous[identifier] isEqual:catalog[identifier]]) continue;
        // Use an identity token, since disable + re-enable can result in an
        // identical descriptor before the earlier disk read completes.
        NSObject *token = [NSObject new];
        _pending[identifier] = token;
        NSURL *folder = [NSURL fileURLWithPath:catalog[identifier][@"path"] isDirectory:YES];
        __weak AuxExtensionProfile *weakSelf = self;
        [WKWebExtension extensionWithResourceBaseURL:folder completionHandler:^(WKWebExtension *item, NSError *error) {
            AuxExtensionProfile *profile = weakSelf;
            if (profile.pending[identifier] != token) return;
            if (item) {
                [profile registerExtension:item identifier:identifier token:token];
                return;
            }
            [profile.pending removeObjectForKey:identifier];
            [profile resumeNavigations];
        }];
    }
    [self resumeNavigations];
}
@end

id<AuxWKExtensions> AuxConfigureExtensions(WKWebViewConfiguration *configuration, NSUUID *identifier) {
    if (@available(macOS 15.4, *)) {
        static NSMapTable<WKWebsiteDataStore *, AuxExtensionProfile *> *profiles;
        if (!profiles) profiles = [NSMapTable weakToWeakObjectsMapTable];
        WKWebsiteDataStore *store = configuration.websiteDataStore;
        AuxExtensionProfile *profile = [profiles objectForKey:store];
        if (!profile) {
            profile = [[AuxExtensionProfile alloc] initWithStore:store identifier:identifier];
            [profiles setObject:profile forKey:store];
        }
        configuration.webExtensionController = profile.controller;
        AuxExtensionTab *tab = [AuxExtensionTab new];
        tab.profile = profile;
        return tab;
    }
    return nil;
}
