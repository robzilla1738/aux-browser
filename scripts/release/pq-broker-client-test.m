#import "pq-broker-client.h"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 3) return 2;
        int descriptor = open(argv[1], O_RDONLY | O_NOFOLLOW);
        if (descriptor < 0) return 2;
        int leaseFD = open(argv[2], O_RDONLY | O_NOFOLLOW);
        if (leaseFD < 0) return 2;
        NSFileHandle *lease = [[NSFileHandle alloc] initWithFileDescriptor:leaseFD closeOnDealloc:NO];
        struct stat archive;
        if (fstat(descriptor, &archive) != 0) return 2;
        AuxPqReleaseFloor floor = {760, 760, 1};
        uint64_t device = (uint64_t)archive.st_dev;
        uint64_t inode = (uint64_t)archive.st_ino;
        uint64_t size = (uint64_t)archive.st_size;
        int result = AuxPqBrokerReceiptMatchesFD(YES, floor, device, inode, size, descriptor, lease) &&
            !AuxPqBrokerReceiptMatchesFD(NO, floor, device, inode, size, descriptor, lease) &&
            !AuxPqBrokerReceiptMatchesFD(YES, floor, device + 1, inode, size, descriptor, lease) &&
            !AuxPqBrokerReceiptMatchesFD(YES, floor, device, inode + 1, size, descriptor, lease) &&
            !AuxPqBrokerReceiptMatchesFD(YES, floor, device, inode, size + 1, descriptor, lease) &&
            !AuxPqBrokerReceiptMatchesFD(YES, (AuxPqReleaseFloor){0, 760, 1},
                device, inode, size, descriptor, lease) &&
            !AuxPqBrokerReceiptMatchesFD(YES, floor, device, inode, size, descriptor, nil) &&
            !AuxPqBrokerReceiptMatchesFD(YES, floor, device, inode, size, -1, lease);
        close(descriptor);
        close(leaseFD);
        return result ? 0 : 1;
    }
}
