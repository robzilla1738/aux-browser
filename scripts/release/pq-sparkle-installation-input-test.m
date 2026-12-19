#import <Foundation/Foundation.h>
#import "SPUInstallationInputData.h"
#import "SUSignatures.h"
#import "SULog.h"

void SULog(SULogLevel level, NSString *format, ...) {
    (void)level;
    (void)format;
}

static BOOL roundTrip(NSString *selectedURL) {
    SUSignatures *signatures = [[SUSignatures alloc] initWithEd:nil];
    SPUInstallationInputData *input = [[SPUInstallationInputData alloc]
        initWithRelaunchPath:@"/Applications/Aux.app" hostBundlePath:@"/Applications/Aux.app"
        updateURLBookmarkData:[@"synthetic" dataUsingEncoding:NSUTF8StringEncoding]
        installationType:@"application" signatures:signatures decryptionPassword:nil
        expectedVersion:@"760" expectedContentLength:42];
    input.auxPqSelectedVersion = @"1.0.0";
    input.auxPqArtifactName = @"Aux-760.zip";
    input.auxPqSelectedURL = selectedURL;
    NSError *error = nil;
    NSData *encoded = [NSKeyedArchiver archivedDataWithRootObject:input
        requiringSecureCoding:YES error:&error];
    if (encoded == nil || error != nil) return NO;
    SPUInstallationInputData *decoded = [NSKeyedUnarchiver
        unarchivedObjectOfClass:SPUInstallationInputData.class fromData:encoded error:&error];
    return decoded != nil && error == nil &&
        [decoded.auxPqSelectedVersion isEqualToString:@"1.0.0"] &&
        [decoded.auxPqArtifactName isEqualToString:@"Aux-760.zip"] &&
        ((selectedURL == nil && decoded.auxPqSelectedURL == nil) ||
         [decoded.auxPqSelectedURL isEqualToString:selectedURL]);
}

int main(void) {
    @autoreleasepool {
        if (!roundTrip(nil)) return 1;
        if (!roundTrip(@"https://withaux.com/downloads/Aux-760.zip")) return 2;
    }
    return 0;
}
