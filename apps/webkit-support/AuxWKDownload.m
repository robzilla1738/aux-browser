// Copyright 2026 Aux Authors.
#import "AuxWKDownload.h"
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

// WebKit holds its delegate weakly. Accepted transfers own their lifetime
// independently of the tab that started them.
@interface AuxWKDownload : NSObject <WKDownloadDelegate>
@property(nonatomic) WKDownload *download;
@property(nonatomic) NSURL *destination;
@property(nonatomic) NSURL *replacement;
@end

static NSMutableSet<AuxWKDownload *> *transfers;

void AuxWKHandleDownload(WKDownload *download) {
    AuxWKDownload *transfer = [[AuxWKDownload alloc] init];
    transfer.download = download;
    download.delegate = transfer;
    if (!transfers) transfers = [NSMutableSet set];
    [transfers addObject:transfer];
}

@implementation AuxWKDownload
- (void)endWithError:(NSError *)error {
    _download.delegate = nil;
    if (error) [NSApp presentError:error];
    [transfers removeObject:self];
}

- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
        suggestedFilename:(NSString *)filename completionHandler:(void (^)(NSURL *))complete {
    NSSavePanel *panel = NSSavePanel.savePanel;
    panel.nameFieldStringValue = filename.lastPathComponent;
    panel.canCreateDirectories = YES;
    panel.directoryURL = [NSFileManager.defaultManager URLsForDirectory:NSDownloadsDirectory
                                                              inDomains:NSUserDomainMask].firstObject;
    void (^selected)(NSModalResponse) = ^(NSModalResponse answer) {
        if (answer != NSModalResponseOK || !panel.URL) {
            complete(nil);
            [self endWithError:nil];
            return;
        }
        self.destination = panel.URL;
        NSFileManager *files = NSFileManager.defaultManager;
        if (![files fileExistsAtPath:panel.URL.path]) {
            complete(panel.URL);
            return;
        }
        // A save panel can confirm replacement, but WKDownload insists on a
        // new path. Preserve the existing file until every byte has arrived.
        NSError *error;
        NSURL *directory = [files URLForDirectory:NSItemReplacementDirectory
            inDomain:NSUserDomainMask appropriateForURL:panel.URL create:YES error:&error];
        if (!directory) {
            complete(nil);
            [self endWithError:error];
            return;
        }
        self.replacement = [directory URLByAppendingPathComponent:panel.URL.lastPathComponent];
        complete(self.replacement);
    };
    NSWindow *window = download.webView.window;
    if (window) [panel beginSheetModalForWindow:window completionHandler:selected];
    else [panel beginWithCompletionHandler:selected];
}

- (void)downloadDidFinish:(WKDownload *)download {
    NSError *error = nil;
    if (_replacement) {
        [NSFileManager.defaultManager replaceItemAtURL:_destination withItemAtURL:_replacement
            backupItemName:nil options:0 resultingItemURL:nil error:&error];
    }
    [self endWithError:error];
}

- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)data {
    [self endWithError:error];
}
@end
