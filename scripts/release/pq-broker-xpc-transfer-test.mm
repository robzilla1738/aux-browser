#import "pq-broker-client.h"
#import "pq-broker-lease.h"
#import "pq-broker-xpc.h"

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

@interface AuxPqTransferFixture : NSObject <NSXPCListenerDelegate, AuxPqFloorBrokerXPC>
@property(nonatomic, assign) AuxPqBrokerLease *lease;
@end

@implementation AuxPqTransferFixture

- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)connection {
    (void)listener;
    connection.exportedInterface = [NSXPCInterface interfaceWithProtocol:@protocol(AuxPqFloorBrokerXPC)];
    connection.exportedObject = self;
    [connection resume];
    return YES;
}

- (void)acceptFeedBundle:(NSData *)feedBundle body:(NSData *)body
          archiveBundle:(NSData *)archiveBundle selectedURL:(NSString *)selectedURL
          archiveHandle:(NSFileHandle *)archiveHandle hostBundlePath:(NSString *)hostBundlePath
              withReply:(void (^)(BOOL, uint64_t, uint64_t, uint64_t,
                  uint64_t, uint64_t, uint64_t, NSFileHandle *))reply {
    (void)feedBundle;
    (void)body;
    (void)archiveBundle;
    (void)hostBundlePath;
    struct stat archive;
    const int duplicate = AuxPqBrokerLeaseDuplicateFD(self.lease);
    if (duplicate < 0 || fstat(archiveHandle.fileDescriptor, &archive) != 0) {
        if (duplicate >= 0) close(duplicate);
        reply(NO, 0, 0, 0, 0, 0, 0, nil);
        return;
    }
    NSFileHandle *lease = [[NSFileHandle alloc] initWithFileDescriptor:duplicate closeOnDealloc:YES];
    const uint64_t inode = (uint64_t)archive.st_ino +
        (uint64_t)[selectedURL hasSuffix:@"/mismatch"];
    reply(YES, 760, 760, 1, (uint64_t)archive.st_dev,
        inode, (uint64_t)archive.st_size, lease);
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2) return 2;
        const int directory = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
        if (directory < 0) return 2;
        AuxPqBrokerLease *brokerLease = AuxPqBrokerLeaseAcquire(directory, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        if (brokerLease == nullptr) return 2;

        NSXPCListener *listener = [NSXPCListener anonymousListener];
        AuxPqTransferFixture *fixture = [AuxPqTransferFixture new];
        fixture.lease = brokerLease;
        listener.delegate = fixture;
        [listener resume];
        NSXPCConnection *client = [[NSXPCConnection alloc] initWithListenerEndpoint:listener.endpoint];
        client.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(AuxPqFloorBrokerXPC)];
        [client resume];

        const int archiveFD = openat(directory, "archive.zip", O_CREAT | O_RDWR | O_NOFOLLOW, 0600);
        if (archiveFD < 0 || write(archiveFD, "archive", 7) != 7) return 2;
        dispatch_semaphore_t completed = dispatch_semaphore_create(0);
        __block NSFileHandle *received = nil;
        __block BOOL accepted = NO;
        AuxPqBrokerAuthorizeArchiveOnConnection(client, [NSData data], [NSData data], [NSData data],
            @"https://withaux.com/archive.zip", @"/Applications/Fixture.app", archiveFD,
            ^(BOOL authorized, AuxPqReleaseFloor release, NSFileHandle *lease) {
            accepted = authorized && release.sequence == 760 &&
                release.build == 760 && release.epoch == 1;
            received = lease;
            dispatch_semaphore_signal(completed);
        });
        if (dispatch_semaphore_wait(completed, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) != 0 ||
            !accepted || received == nil) return 11;
        struct stat transferred;
        if (fstat(received.fileDescriptor, &transferred) != 0 ||
            !S_ISREG(transferred.st_mode)) return 12;

        dispatch_semaphore_t rejected = dispatch_semaphore_create(0);
        __block BOOL mismatchAccepted = YES;
        AuxPqBrokerAuthorizeArchiveOnConnection(client, [NSData data], [NSData data], [NSData data],
            @"https://withaux.com/mismatch", @"/Applications/Fixture.app", archiveFD,
            ^(BOOL authorized, AuxPqReleaseFloor release, NSFileHandle *lease) {
            mismatchAccepted = authorized || release.sequence != 0 || lease != nil;
            dispatch_semaphore_signal(rejected);
        });
        if (dispatch_semaphore_wait(rejected, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) != 0 ||
            mismatchAccepted) return 13;

        AuxPqBrokerLeaseRelease(brokerLease);
        const int contender = openat(directory, "aux-pq-install-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.lock", O_RDONLY | O_NOFOLLOW);
        if (contender < 0 || flock(contender, LOCK_EX | LOCK_NB) == 0) return 14;
        [received closeFile];
        // The rejected reply signals before NSXPC has released its temporary
        // handle. Wait for transport teardown as well as the explicit close.
        // The parent enforces a ten-second deadline on the entire transfer.
        if (flock(contender, LOCK_EX) != 0) return 15;
        close(contender);
        [client invalidate];
        dispatch_semaphore_t failed = dispatch_semaphore_create(0);
        __block int failureCallbacks = 0;
        AuxPqBrokerAuthorizeArchiveOnConnection(client, [NSData data], [NSData data], [NSData data],
            @"https://withaux.com/archive.zip", @"/Applications/Fixture.app", archiveFD,
            ^(BOOL authorized, AuxPqReleaseFloor release, NSFileHandle *lease) {
            if (!authorized && release.sequence == 0 && lease == nil) ++failureCallbacks;
            dispatch_semaphore_signal(failed);
        });
        if (dispatch_semaphore_wait(failed, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) != 0 ||
            failureCallbacks != 1) return 16;
        close(archiveFD);
        close(directory);
        [listener invalidate];
        return 0;
    }
}
