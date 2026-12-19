// Copyright 2026 Aux Authors.
#import <WebKit/WebKit.h>

// A profile's WebExtension controller must be assigned before creating the
// web view. Older systems return nil and keep normal WebKit behavior.
@protocol AuxWKExtensions
- (void)attach:(WKWebView *)view;
- (void)detach;
- (void)focus;
- (void)didCommit;
- (void)didChangeTitle;
- (void)didChangeLoading;
- (void)updateCatalog:(NSDictionary *)catalog;
- (BOOL)performAction:(NSString *)identifier;
- (BOOL)deferNavigation:(dispatch_block_t)navigation;
- (void)cancelNavigation;
@end

id<AuxWKExtensions> AuxConfigureExtensions(WKWebViewConfiguration *configuration, NSUUID *identifier);
