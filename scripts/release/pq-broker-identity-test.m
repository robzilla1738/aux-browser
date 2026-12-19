#import "pq-broker-identity.h"

#import <Security/Security.h>

static BOOL validCode(NSString *path, SecRequirementRef requirement) {
    SecStaticCodeRef code = NULL;
    OSStatus status = SecStaticCodeCreateWithPath((__bridge CFURLRef)[NSURL fileURLWithPath:path],
        kSecCSDefaultFlags, &code);
    if (status != errSecSuccess || code == NULL) return NO;
    status = SecStaticCodeCheckValidity(code, kSecCSCheckAllArchitectures, requirement);
    CFRelease(code);
    return status == errSecSuccess;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 4) return 2;
        SecRequirementRef installer = NULL;
        SecRequirementRef broker = NULL;
        if (SecRequirementCreateWithString((__bridge CFStringRef)AuxPqAutoupdateRequirement,
                kSecCSDefaultFlags, &installer) != errSecSuccess ||
            SecRequirementCreateWithString((__bridge CFStringRef)AuxPqFloorBrokerRequirement,
                kSecCSDefaultFlags, &broker) != errSecSuccess) return 2;
        CFRelease(broker);
        BOOL result = validCode(@(argv[1]), NULL) && validCode(@(argv[2]), NULL) &&
            validCode(@(argv[3]), NULL) && validCode(@(argv[1]), installer) &&
            !validCode(@(argv[2]), installer) && !validCode(@(argv[3]), installer);
        CFRelease(installer);
        return result ? 0 : 1;
    }
}
