#import "pq-broker-transaction.h"
#import "pq-broker-lease.h"

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <unistd.h>

static NSMutableArray<NSDictionary *> *records;
static BOOL denyAccess;

static OSStatus copyMatching(CFDictionaryRef query, CFTypeRef *result) {
    NSDictionary *fields = (__bridge NSDictionary *)query;
    if (![fields[(__bridge id)kSecAttrService] isEqual:(__bridge id)CFSTR("com.example.aux.pq-fixture")] ||
        ![fields[(__bridge id)kSecAttrAccessGroup] isEqual:(__bridge id)CFSTR("TESTTEAM.com.example.aux.pq-fixture")] ||
        ![fields[(__bridge id)kSecUseDataProtectionKeychain] isEqual:@YES]) return errSecParam;
    if (denyAccess) return errSecInteractionNotAllowed;
    if (records.count == 0) return errSecItemNotFound;
    *result = CFBridgingRetain([records copy]);
    return errSecSuccess;
}

static OSStatus addItem(CFDictionaryRef attributes, CFTypeRef *) {
    NSDictionary *fields = (__bridge NSDictionary *)attributes;
    if (denyAccess || ![fields[(__bridge id)kSecAttrService]
            isEqual:(__bridge id)CFSTR("com.example.aux.pq-fixture")] ||
        ![fields[(__bridge id)kSecAttrAccessGroup]
            isEqual:(__bridge id)CFSTR("TESTTEAM.com.example.aux.pq-fixture")] ||
        ![fields[(__bridge id)kSecUseDataProtectionKeychain] isEqual:@YES]) return errSecInteractionNotAllowed;
    NSString *account = fields[(__bridge id)kSecAttrAccount];
    NSData *data = fields[(__bridge id)kSecValueData];
    if (account == nil || ![data isEqualToData:[account dataUsingEncoding:NSUTF8StringEncoding]]) return errSecParam;
    for (NSDictionary *record in records) {
        if ([record[(__bridge id)kSecAttrAccount] isEqualToString:account]) return errSecDuplicateItem;
    }
    [records addObject:@{(__bridge id)kSecAttrAccount: account, (__bridge id)kSecValueData: data}];
    return errSecSuccess;
}

static void addRecord(NSString *account, NSData *data) {
    [records addObject:@{(__bridge id)kSecAttrAccount: account, (__bridge id)kSecValueData: data}];
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 9) return 2;
        records = [NSMutableArray array];
        NSString *mode = @(argv[7]);
        if ([mode isEqualToString:@"denied"]) denyAccess = YES;
        if ([mode isEqualToString:@"rollback"]) {
            NSString *account = @"aux-pq-floor-v1.mac.stable.761.761.1";
            addRecord(account, [account dataUsingEncoding:NSUTF8StringEncoding]);
        }
        if ([mode isEqualToString:@"malformed"]) {
            addRecord(@"invalid", [@"invalid" dataUsingEncoding:NSUTF8StringEncoding]);
        }
        NSData *root = [NSData dataWithContentsOfFile:@(argv[1])];
        NSData *feedBundle = [NSData dataWithContentsOfFile:@(argv[2])];
        NSData *feed = [NSData dataWithContentsOfFile:@(argv[3])];
        NSData *archiveBundle = [NSData dataWithContentsOfFile:@(argv[4])];
        if (root == nil || feedBundle == nil || feed == nil || archiveBundle == nil) return 2;
        int fd = open(argv[5], O_RDONLY | O_NOFOLLOW);
        if (fd < 0) return 2;
        int containerFD = open(argv[8], O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
        if (containerFD < 0) return 2;
        AuxPqBrokerLease *lease = AuxPqBrokerLeaseAcquire(containerFD, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        close(containerFD);
        if (lease == nullptr) return 2;
        AuxPqReleaseRoot releaseRoot = {static_cast<const uint8_t *>(root.bytes), root.length,
            "fixture-root", 1, 760, 0};
        AuxPqReleaseTrust trust = {1, 1, &releaseRoot, 1, "stable", 760, 760, 1,
            nullptr, nullptr, 0, nullptr};
        AuxPqKeychainFloorContext floor = {CFSTR("com.example.aux.pq-fixture"),
            CFSTR("TESTTEAM.com.example.aux.pq-fixture"), CFSTR("mac"), CFSTR("stable"),
            760, 760, 1, 1, copyMatching, addItem, AuxPqBrokerLeaseRunExclusive, lease};
        AuxPqReleaseFloor accepted = {0, 0, 0};
        const auto accept = [&]() {
            const AuxPqReleaseFloor otherRelease = {761, 761, 1};
            return AuxPqBrokerAcceptSelectedArchive(
                static_cast<const uint8_t *>(feedBundle.bytes), feedBundle.length,
                static_cast<const uint8_t *>(feed.bytes), feed.length,
                static_cast<const uint8_t *>(archiveBundle.bytes), archiveBundle.length,
                argv[6], "https://withaux.com", &trust, &floor, fd,
                [mode isEqualToString:@"wrong-release"] ? &otherRelease : nullptr, &accepted);
        };
        const int first = accept();
        if ([mode isEqualToString:@"success"]) {
            if (!first || accepted.sequence != 760 || accepted.build != 760 ||
                accepted.epoch != 1 || records.count != 1) return 1;
            if (!accept() || records.count != 1) return 1;
        } else if (first || ([mode isEqualToString:@"wrong-release"] && records.count != 0)) {
            return 1;
        }
        AuxPqBrokerLeaseRelease(lease);
        close(fd);
        return 0;
    }
}
