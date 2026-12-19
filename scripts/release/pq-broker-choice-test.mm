#import "pq-broker-choice.h"

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <unistd.h>

static int readFloor(void *, AuxPqReleaseFloor *floor) {
    *floor = {0, 0, 0};
    return 1;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 7 && argc != 8) return 2;
        NSData *root = [NSData dataWithContentsOfFile:@(argv[1])];
        NSData *feedBundle = [NSData dataWithContentsOfFile:@(argv[2])];
        NSData *feed = [NSData dataWithContentsOfFile:@(argv[3])];
        NSData *archiveBundle = [NSData dataWithContentsOfFile:@(argv[4])];
        if (root == nil || feedBundle == nil || feed == nil || archiveBundle == nil) return 2;
        int fd = open(argv[5], O_RDONLY | O_NOFOLLOW);
        if (fd < 0) return 2;
        AuxPqReleaseRoot releaseRoot = {static_cast<const uint8_t *>(root.bytes), root.length,
            "fixture-root", 1, 760, 0};
        AuxPqReleaseTrust trust = {1, 1, &releaseRoot, 1, "stable", 760, 760, 1,
            readFloor, nullptr, 0, nullptr};
        AuxPqArchiveReader *reader = AuxPqOpenSelectedArchive(
            static_cast<const uint8_t *>(feedBundle.bytes), feedBundle.length,
            static_cast<const uint8_t *>(feed.bytes), feed.length,
            static_cast<const uint8_t *>(archiveBundle.bytes), archiveBundle.length,
            argv[6], argc > 7 ? argv[7] : "https://withaux.com", &trust, fd);
        close(fd);
        if (reader == nullptr) return 1;
        AuxPqCloseArchiveReader(reader);
        return 0;
    }
}
