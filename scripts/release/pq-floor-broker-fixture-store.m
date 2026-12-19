// Disposable-fixture floor for the broker: the user's records in a file under a directory fixed at build time
// instead of the user's Keychain, and a fixture-only root-owned directory. Never linked into a release
// (a release refuses a broker whose receipt names this file).
#import "pq-floor-broker-environment.h"

#import <Foundation/Foundation.h>

#include <unistd.h>

#if !defined(AUX_PQ_FIXTURE_FLOOR_DIR) || !defined(AUX_PQ_FIXTURE_SYSTEM_DIR)
#error Set AUX_PQ_FIXTURE_FLOOR_DIR and AUX_PQ_FIXTURE_SYSTEM_DIR to the fixture's own directories.
#endif

static OSStatus fixtureCopyMatching(CFDictionaryRef query, CFTypeRef *result) {
    (void)query;
    NSMutableArray *records = [NSMutableArray array];
    const OSStatus status = AuxPqFileFloorCopy(AUX_PQ_FIXTURE_FLOOR_DIR, geteuid(), (__bridge CFMutableArrayRef)records);
    if (status != errSecSuccess) return status;
    if (records.count == 0) return errSecItemNotFound;
    *result = CFBridgingRetain(records);
    return errSecSuccess;
}

static OSStatus fixtureAddItem(CFDictionaryRef attributes, CFTypeRef *result) {
    (void)result;
    return AuxPqFileFloorAdd(AUX_PQ_FIXTURE_FLOOR_DIR, geteuid(), attributes);
}

static int fixtureLeaseContainer(void) {
    return AuxPqFileFloorOpenDirectory(AUX_PQ_FIXTURE_FLOOR_DIR, geteuid());
}

AuxPqFloorEnvironment AuxPqInstalledFloorEnvironment(void) {
    return (AuxPqFloorEnvironment){
        {CFSTR("dev.aux.pq-fixture.release-floor"), CFSTR("fixture"), fixtureCopyMatching, fixtureAddItem},
        fixtureLeaseContainer, AUX_PQ_FIXTURE_SYSTEM_DIR};
}
