#import "pq-broker-identity.h"
#import "pq-floor-broker-environment.h"
#import "pq-broker-lease.h"
#import "pq-broker-transaction.h"
#import "pq-broker-xpc.h"
#import "AuxPqReleaseTrust.h"  // Generated from the installed public-root registry.

#import <Foundation/Foundation.h>

#include <CommonCrypto/CommonDigest.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef AUX_PQ_RELEASE_ORIGIN
#error Set the installed release origin from the frozen build input.
#endif

@interface AuxPqFloorBrokerConnection : NSObject <AuxPqFloorBrokerXPC>
- (void)invalidate;
@end

// The install lease's name for an app bundle: the SHA-256 of its resolved path, as lowercase hex.
static NSString *bundleKey(NSString *path) {
    char resolved[PATH_MAX];
    if (path.length == 0 || path.length > 4096 || ![path isAbsolutePath] ||
        realpath(path.fileSystemRepresentation, resolved) == nullptr) return nil;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(resolved, static_cast<CC_LONG>(strlen(resolved)), digest);
    NSMutableString *key = [NSMutableString stringWithCapacity:2 * sizeof digest];
    for (unsigned char byte : digest) [key appendFormat:@"%02x", byte];
    return key;
}

@implementation AuxPqFloorBrokerConnection {
    AuxPqBrokerLease *_lease;
    NSString *_bundleKey;
    AuxPqReleaseFloor _release;
}

- (void)invalidate {
    @synchronized (self) {
        AuxPqBrokerLeaseRelease(_lease);
        _lease = nullptr;
    }
}

- (void)acceptFeedBundle:(NSData *)feedBundle body:(NSData *)body
          archiveBundle:(NSData *)archiveBundle selectedURL:(NSString *)selectedURL
          archiveHandle:(NSFileHandle *)archiveHandle hostBundlePath:(NSString *)hostBundlePath
              withReply:(void (^)(BOOL, uint64_t, uint64_t, uint64_t,
                  uint64_t, uint64_t, uint64_t, NSFileHandle *))reply {
    @synchronized (self) {
        NSString *key = bundleKey(hostBundlePath);
        if (feedBundle == nil || body == nil || archiveBundle == nil ||
            selectedURL == nil || archiveHandle == nil || key == nil ||
            (_bundleKey != nil && ![_bundleKey isEqualToString:key]) ||
            feedBundle.length > 70000 || archiveBundle.length > 70000 ||
            body.length > 16 * 1024 * 1024 || selectedURL.length > 8192) {
            reply(NO, 0, 0, 0, 0, 0, 0, nil);
            return;
        }
        if (_lease == nullptr) {
            const int directory = AuxPqOpenLeaseContainer();
            if (directory < 0) { reply(NO, 0, 0, 0, 0, 0, 0, nil); return; }
            _lease = AuxPqBrokerLeaseAcquire(directory, key.UTF8String);
            close(directory);
            if (_lease == nullptr) { reply(NO, 0, 0, 0, 0, 0, 0, nil); return; }
            _bundleKey = key;
        }
        const int fd = archiveHandle.fileDescriptor;
        struct stat before, after;
        if (fd < 0 || fstat(fd, &before) != 0 || !S_ISREG(before.st_mode)) {
            if (_release.sequence == 0) { AuxPqBrokerLeaseRelease(_lease); _lease = nullptr; }
            reply(NO, 0, 0, 0, 0, 0, 0, nil);
            return;
        }
        AuxPqReleaseTrust trust = AuxPqInstalledReleaseTrust(AuxPqUnimplementedFloorReader,
            nullptr, 0, nullptr);
        CFStringRef channel = CFStringCreateWithCString(kCFAllocatorDefault,
            trust.channel, kCFStringEncodingUTF8);
        if (channel == nullptr) {
            if (_release.sequence == 0) { AuxPqBrokerLeaseRelease(_lease); _lease = nullptr; }
            reply(NO, 0, 0, 0, 0, 0, 0, nil);
            return;
        }
        const AuxPqFloorStore store = AuxPqInstalledFloorStore();
        AuxPqKeychainFloorContext floor = {
            store.service, store.access_group, CFSTR("mac"), channel,
            trust.minimum_sequence, trust.minimum_build, trust.minimum_epoch,
            trust.root_count, store.copy_matching, store.add_item,
            AuxPqBrokerLeaseRunExclusive, _lease};
        AuxPqReleaseFloor accepted = {0, 0, 0};
        const int valid = AuxPqBrokerAcceptSelectedArchive(
            static_cast<const uint8_t *>(feedBundle.bytes), feedBundle.length,
            static_cast<const uint8_t *>(body.bytes), body.length,
            static_cast<const uint8_t *>(archiveBundle.bytes), archiveBundle.length,
            selectedURL.UTF8String, AUX_PQ_RELEASE_ORIGIN, &trust, &floor, fd,
            _release.sequence ? &_release : nullptr, &accepted);
        CFRelease(channel);
        if (!valid || fstat(fd, &after) != 0 || before.st_dev != after.st_dev ||
            before.st_ino != after.st_ino || before.st_size != after.st_size ||
            (_release.sequence != 0 && (_release.sequence != accepted.sequence ||
                _release.build != accepted.build || _release.epoch != accepted.epoch))) {
            if (_release.sequence == 0) {
                AuxPqBrokerLeaseRelease(_lease);
                _lease = nullptr;
            }
            reply(NO, 0, 0, 0, 0, 0, 0, nil);
            return;
        }
        const int leaseFD = AuxPqBrokerLeaseDuplicateFD(_lease);
        if (leaseFD < 0) { reply(NO, 0, 0, 0, 0, 0, 0, nil); return; }
        NSFileHandle *installLease = [[NSFileHandle alloc] initWithFileDescriptor:leaseFD closeOnDealloc:YES];
        _release = accepted;
        reply(YES, accepted.sequence, accepted.build, accepted.epoch,
            static_cast<uint64_t>(after.st_dev), static_cast<uint64_t>(after.st_ino),
            static_cast<uint64_t>(after.st_size), installLease);
    }
}

- (void)dealloc {
    AuxPqBrokerLeaseRelease(_lease);
}

@end

@interface AuxPqFloorBrokerListener : NSObject <NSXPCListenerDelegate>
@end

@implementation AuxPqFloorBrokerListener

- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)connection {
    (void)listener;
    AuxPqFloorBrokerConnection *broker = [AuxPqFloorBrokerConnection new];
    connection.exportedInterface = [NSXPCInterface interfaceWithProtocol:@protocol(AuxPqFloorBrokerXPC)];
    connection.exportedObject = broker;
    connection.invalidationHandler = ^{ [broker invalidate]; };
    [connection setCodeSigningRequirement:AuxPqAutoupdateRequirement];
    [connection resume];
    return YES;
}

@end

int main(int argc, const char *argv[]) {
    // Release signing runs the signed broker once with this argument: reaching it means macOS accepted the
    // signature and the entitlements its provisioning profile must cover (it kills the process otherwise).
    if (argc == 2 && strcmp(argv[1], "--launch-check") == 0) {
        puts("AuxPqFloorBroker launch check");
        return 0;
    }
    @autoreleasepool {
        NSXPCListener *listener = [NSXPCListener serviceListener];
        AuxPqFloorBrokerListener *delegate = [AuxPqFloorBrokerListener new];
        listener.delegate = delegate;
        [listener resume];
        [[NSRunLoop currentRunLoop] run];
    }
    return 0;
}
