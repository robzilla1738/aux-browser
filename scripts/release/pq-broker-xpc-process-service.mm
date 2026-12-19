#import "pq-broker-lease.h"
#import "pq-broker-xpc.h"

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

@interface AuxPqProcessFixture : NSObject <NSXPCListenerDelegate, AuxPqFloorBrokerXPC>
@end

@implementation AuxPqProcessFixture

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
    const int directory = open(selectedURL.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    if (directory < 0) { reply(NO, 0, 0, 0, 0, 0, 0, nil); return; }
    AuxPqBrokerLease *brokerLease = AuxPqBrokerLeaseAcquire(directory, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    close(directory);
    struct stat archive;
    const int duplicate = AuxPqBrokerLeaseDuplicateFD(brokerLease);
    if (duplicate < 0 || fstat(archiveHandle.fileDescriptor, &archive) != 0) {
        if (duplicate >= 0) close(duplicate);
        AuxPqBrokerLeaseRelease(brokerLease);
        reply(NO, 0, 0, 0, 0, 0, 0, nil);
        return;
    }
    NSFileHandle *lease = [[NSFileHandle alloc] initWithFileDescriptor:duplicate closeOnDealloc:YES];
    reply(YES, 760, (uint64_t)getpid(), 1,
        (uint64_t)archive.st_dev, (uint64_t)archive.st_ino,
        (uint64_t)archive.st_size, lease);
    AuxPqBrokerLeaseRelease(brokerLease);
}

@end

int main(void) {
    @autoreleasepool {
        NSXPCListener *listener = [NSXPCListener serviceListener];
        AuxPqProcessFixture *fixture = [AuxPqProcessFixture new];
        listener.delegate = fixture;
        [listener resume];
        [[NSRunLoop currentRunLoop] run];
    }
    return 0;
}
