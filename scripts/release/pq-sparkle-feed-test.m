#import <Foundation/Foundation.h>
#import "SPUExtractSignedFeed.h"

int main(void) {
  @autoreleasepool {
    NSData *body = [@"<rss/>" dataUsingEncoding:NSUTF8StringEncoding];
    NSData *signedFeed = [@"<rss/><!-- sparkle-signatures:\nauxPqBundle:AQID\n-->" dataUsingEncoding:NSUTF8StringEncoding];
    NSData *duplicate = [@"<rss/><!-- sparkle-signatures:\nauxPqBundle:AQID\nauxPqBundle:AQID\n-->" dataUsingEncoding:NSUTF8StringEncoding];
    NSData *expected = [NSData dataWithBytes:(uint8_t[]){1, 2, 3} length:3];
    if (![SPUExtractAppcastContent(signedFeed, NULL, NULL) isEqualToData:body] ||
        ![SPUExtractAuxPqBundle(signedFeed) isEqualToData:expected] ||
        SPUExtractAuxPqBundle(duplicate) != nil || SPUExtractAuxPqBundle(body) != nil) return 1;
  }
  return 0;
}
