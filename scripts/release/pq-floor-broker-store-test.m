// store add ACCOUNT | list | lease: the broker's floor store as this process sees it. list prints each record's
// account and exits 3 when there are none; any store error exits 1.
#import "pq-floor-broker-environment.h"

#import <Foundation/Foundation.h>

#include <unistd.h>

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        const AuxPqFloorStore store = AuxPqInstalledFloorStore();
        if (argc == 3 && strcmp(argv[1], "add") == 0) {
            NSString *account = @(argv[2]);
            NSDictionary *attributes = @{(__bridge id)kSecAttrAccount: account,
                (__bridge id)kSecValueData: [account dataUsingEncoding:NSUTF8StringEncoding]};
            const OSStatus status = store.add_item((__bridge CFDictionaryRef)attributes, NULL);
            return status == errSecSuccess ? 0 : status == errSecDuplicateItem ? 4 : 1;
        }
        if (argc == 2 && strcmp(argv[1], "list") == 0) {
            CFTypeRef found = NULL;
            const OSStatus status = store.copy_matching((__bridge CFDictionaryRef)@{}, &found);
            if (status == errSecItemNotFound) return 3;
            if (status != errSecSuccess) return 1;
            for (NSDictionary *record in (NSArray *)CFBridgingRelease(found)) {
                printf("%s\n", [record[(__bridge id)kSecAttrAccount] UTF8String]);
            }
            return 0;
        }
        if (argc == 2 && strcmp(argv[1], "lease") == 0) {
            const int directory = AuxPqOpenLeaseContainer();
            if (directory < 0) return 1;
            close(directory);
            return 0;
        }
        return 2;
    }
}
