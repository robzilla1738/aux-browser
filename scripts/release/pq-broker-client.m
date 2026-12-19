#import "pq-broker-client.h"

#import "pq-broker-identity.h"
#import "pq-broker-xpc.h"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

@interface AuxPqBrokerCompletion : NSObject
- (instancetype)initWithBlock:(void (^)(BOOL, AuxPqReleaseFloor, NSFileHandle *))block
                      archive:(NSFileHandle *)archive;
- (NSFileHandle * _Nullable)retainedArchive;
- (BOOL)finish:(BOOL)authorized release:(AuxPqReleaseFloor)release
         lease:(NSFileHandle *)lease;
@end

@implementation AuxPqBrokerCompletion {
    BOOL _finished;
    void (^_block)(BOOL, AuxPqReleaseFloor, NSFileHandle *);
    NSFileHandle *_archive;
}

- (instancetype)initWithBlock:(void (^)(BOOL, AuxPqReleaseFloor, NSFileHandle *))block
                      archive:(NSFileHandle *)archive {
    self = [super init];
    if (self != nil) {
        _block = [block copy];
        _archive = archive;
    }
    return self;
}

- (NSFileHandle * _Nullable)retainedArchive {
    @synchronized (self) { return _finished ? nil : _archive; }
}

- (BOOL)finish:(BOOL)authorized release:(AuxPqReleaseFloor)release
         lease:(NSFileHandle *)lease {
    void (^block)(BOOL, AuxPqReleaseFloor, NSFileHandle *);
    @synchronized (self) {
        if (_finished) return NO;
        _finished = YES;
        block = _block;
        _block = nil;
        _archive = nil;
    }
    block(authorized, release, lease);
    return YES;
}

@end

static const uint64_t kBrokerTimeoutSeconds = 30 * 60;

NSXPCConnection *AuxPqConnectFloorBroker(void) {
    NSXPCConnection *connection = [[NSXPCConnection alloc]
        initWithServiceName:@"dev.aux.browser.pq-floor-broker"];
    connection.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:
        @protocol(AuxPqFloorBrokerXPC)];
    [connection setCodeSigningRequirement:AuxPqFloorBrokerRequirement];
    [connection resume];
    return connection;
}

int AuxPqBrokerReceiptMatchesFD(BOOL accepted, AuxPqReleaseFloor release,
    uint64_t device, uint64_t inode, uint64_t size, int archive_fd,
    NSFileHandle *install_lease) {
    if (!accepted || !release.sequence || !release.build || !release.epoch ||
        archive_fd < 0 || install_lease == nil) return 0;
    struct stat archive, lease;
    if (fstat(archive_fd, &archive) != 0 || !S_ISREG(archive.st_mode) ||
        fstat(install_lease.fileDescriptor, &lease) != 0 || !S_ISREG(lease.st_mode) ||
        lease.st_uid != geteuid() || lease.st_nlink != 1 || (lease.st_mode & 0077) != 0) return 0;
    return (uint64_t)archive.st_dev == device &&
        (uint64_t)archive.st_ino == inode &&
        (uint64_t)archive.st_size == size;
}

#if !defined(AUX_PQ_BROKER_TESTING)
static
#endif
void AuxPqBrokerAuthorizeArchiveOnConnection(NSXPCConnection *connection,
    NSData *feed_bundle, NSData *feed_body, NSData *archive_bundle,
    NSString *selected_url, NSString *host_bundle_path, int archive_fd,
    void (^completion)(BOOL, AuxPqReleaseFloor, NSFileHandle *)) {
    const AuxPqReleaseFloor empty = {0, 0, 0};
    if (connection == nil || feed_bundle == nil || feed_body == nil ||
        archive_bundle == nil || selected_url == nil || host_bundle_path == nil || archive_fd < 0 ||
        completion == nil) {
        if (completion != nil) completion(NO, empty, nil);
        return;
    }
    const int retained = fcntl(archive_fd, F_DUPFD_CLOEXEC, 0);
    if (retained < 0) { completion(NO, empty, nil); return; }
    NSFileHandle *archive = [[NSFileHandle alloc] initWithFileDescriptor:retained
        closeOnDealloc:YES];
    AuxPqBrokerCompletion *once = [[AuxPqBrokerCompletion alloc]
        initWithBlock:completion archive:archive];
    id<AuxPqFloorBrokerXPC> broker = [connection remoteObjectProxyWithErrorHandler:^(__unused NSError *error) {
        [once finish:NO release:empty lease:nil];
    }];
    [broker acceptFeedBundle:feed_bundle body:feed_body
              archiveBundle:archive_bundle selectedURL:selected_url
              archiveHandle:archive hostBundlePath:host_bundle_path withReply:^(BOOL accepted, uint64_t sequence,
                  uint64_t build, uint64_t epoch, uint64_t device,
                  uint64_t inode, uint64_t size, NSFileHandle *lease) {
        const AuxPqReleaseFloor release = {sequence, build, epoch};
        // Hold the handle while checking the receipt. A timeout may complete
        // concurrently and release the completion object's copy.
        NSFileHandle *heldArchive = [once retainedArchive];
        const BOOL valid = AuxPqBrokerReceiptMatchesFD(accepted, release,
            device, inode, size, heldArchive != nil ? heldArchive.fileDescriptor : -1, lease);
        [once finish:valid release:valid ? release : empty lease:valid ? lease : nil];
    }];
    __weak NSXPCConnection *weakConnection = connection;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, kBrokerTimeoutSeconds * NSEC_PER_SEC),
        dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            if ([once finish:NO release:empty lease:nil]) [weakConnection invalidate];
        });
}

NSXPCConnection *AuxPqBrokerAuthorizeArchive(
    NSData *feed_bundle, NSData *feed_body, NSData *archive_bundle,
    NSString *selected_url, NSString *host_bundle_path, int archive_fd,
    void (^completion)(BOOL, AuxPqReleaseFloor, NSFileHandle *)) {
    NSXPCConnection *connection = AuxPqConnectFloorBroker();
    AuxPqBrokerAuthorizeArchiveOnConnection(connection, feed_bundle, feed_body,
        archive_bundle, selected_url, host_bundle_path, archive_fd, completion);
    return connection;
}
