#import <Foundation/Foundation.h>
#import "SUSignatures.h"
#import "SULog.h"

void SULog(SULogLevel level, NSString *format, ...) {
    (void)level;
    (void)format;
}

static BOOL roundTrip(SUSignatures *source, NSData *expectedBody, NSData *expectedBundle,
                      NSData *expectedArchiveBundle) {
    NSError *error = nil;
    NSData *encoded = [NSKeyedArchiver archivedDataWithRootObject:source requiringSecureCoding:YES error:&error];
    if (encoded == nil || error != nil) return NO;
    SUSignatures *decoded = [NSKeyedUnarchiver unarchivedObjectOfClass:SUSignatures.class fromData:encoded error:&error];
    return decoded != nil && error == nil &&
        ((expectedBody == nil && decoded.auxPqVerifiedFeedBody == nil) ||
         [decoded.auxPqVerifiedFeedBody isEqualToData:expectedBody]) &&
        ((expectedBundle == nil && decoded.auxPqVerifiedFeedBundle == nil) ||
         [decoded.auxPqVerifiedFeedBundle isEqualToData:expectedBundle]) &&
        ((expectedArchiveBundle == nil && decoded.auxPqBundle == nil) ||
         [decoded.auxPqBundle isEqualToData:expectedArchiveBundle]);
}

int main(void) {
    @autoreleasepool {
        SUSignatures *old = [[SUSignatures alloc] initWithEd:nil];
        if (!roundTrip(old, nil, nil, nil)) return 1;

        NSData *body = [@"<rss><item>synthetic</item></rss>" dataUsingEncoding:NSUTF8StringEncoding];
        NSData *bundle = [@"synthetic-signed-feed-bundle" dataUsingEncoding:NSUTF8StringEncoding];
        NSData *archiveBundle = [@"synthetic-signed-archive-bundle" dataUsingEncoding:NSUTF8StringEncoding];
        SUSignatures *selected = [[SUSignatures alloc] initWithEd:nil];
        [selected setAuxPqBundleBase64:[archiveBundle base64EncodedStringWithOptions:0]];
        [selected setAuxPqVerifiedFeedBody:body bundle:bundle];
        if (!roundTrip(selected, body, bundle, archiveBundle)) return 2;
    }
    return 0;
}
