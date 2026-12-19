#import "pq-broker-client.h"
#import "pq-broker-xpc.h"

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <sys/file.h>
#include <unistd.h>

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2) return 2;
        const int directory = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
        if (directory < 0) return 2;
        const int archive = openat(directory, "archive.zip", O_CREAT | O_RDWR | O_NOFOLLOW, 0600);
        if (archive < 0 || write(archive, "archive", 7) != 7) return 2;

        NSXPCConnection *connection = [[NSXPCConnection alloc]
            initWithServiceName:@"dev.aux.pq-broker-fixture"];
        connection.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(AuxPqFloorBrokerXPC)];
        [connection resume];
        dispatch_semaphore_t completed = dispatch_semaphore_create(0);
        __block BOOL accepted = NO;
        __block pid_t servicePID = 0;
        __block NSFileHandle *retainedLease = nil;
        AuxPqBrokerAuthorizeArchiveOnConnection(connection, [NSData data], [NSData data],
            [NSData data], [NSString stringWithUTF8String:argv[1]], @"/Applications/Fixture.app", archive,
            ^(BOOL authorized, AuxPqReleaseFloor release, NSFileHandle *lease) {
                accepted = authorized && release.sequence == 760 && release.epoch == 1;
                servicePID = (pid_t)release.build;
                retainedLease = lease;
                dispatch_semaphore_signal(completed);
            });
        if (dispatch_semaphore_wait(completed, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)) != 0 ||
            !accepted || retainedLease == nil || servicePID <= 1 || servicePID == getpid()) return 11;
        if (kill(servicePID, SIGKILL) != 0) return 12;
        BOOL stopped = NO;
        for (int attempt = 0; attempt < 500; ++attempt) {
            if (kill(servicePID, 0) == -1 && errno == ESRCH) { stopped = YES; break; }
            usleep(10000);
        }
        if (!stopped) return 15;
        const int contender = openat(directory, "aux-pq-install-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.lock", O_RDONLY | O_NOFOLLOW);
        if (contender < 0 || flock(contender, LOCK_EX | LOCK_NB) == 0) return 13;
        [retainedLease closeFile];
        if (flock(contender, LOCK_EX | LOCK_NB) != 0) return 14;
        [connection invalidate];
        close(contender);
        close(archive);
        close(directory);
        return 0;
    }
}
