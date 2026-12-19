// The broker's floor store and lease directory for this process (pq-floor-broker-environment.h): the linked
// user store plus the root-owned directory, or for root the root-owned directory alone.
#import "pq-floor-broker-environment.h"

#import <Foundation/Foundation.h>

#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

static const char kRecords[] = "floor-records";

static BOOL protectedBy(const struct stat *state, uid_t owner) {
    return state->st_uid == owner && (state->st_mode & 022) == 0;
}

// The directory, not followed through a link, if `owner` alone can change it; -1 (errno ENOENT when missing).
static int openDirectory(const char *path, uid_t owner) {
    const int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return -1;
    struct stat state;
    if (fstat(fd, &state) != 0 || !protectedBy(&state, owner)) {
        close(fd);
        errno = EPERM;
        return -1;
    }
    return fd;
}

int AuxPqFileFloorOpenDirectory(const char *path, uid_t owner) {
    if (path == NULL || path[0] != '/' || (geteuid() == owner && mkdir(path, 0755) != 0 && errno != EEXIST)) return -1;
    return openDirectory(path, owner);
}

// The records file's complete lines: a last line without its newline is an append that never finished.
static OSStatus readRecords(const char *path, uid_t owner, NSMutableArray<NSString *> *accounts) {
    if (path == NULL || path[0] != '/') return errSecParam;
    const int directory = openDirectory(path, owner);
    if (directory < 0) return errno == ENOENT ? errSecSuccess : errSecIO;
    const int fd = openat(directory, kRecords, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    close(directory);
    if (fd < 0) return errno == ENOENT ? errSecSuccess : errSecIO;
    NSFileHandle *file = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
    struct stat state;
    if (fstat(fd, &state) != 0 || !S_ISREG(state.st_mode) || state.st_nlink != 1 ||
        !protectedBy(&state, owner)) return errSecIO;
    NSData *bytes = [file readDataToEndOfFileAndReturnError:nil];
    NSString *text = bytes ? [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding] : nil;
    if (text == nil) return errSecIO;
    NSArray<NSString *> *lines = [text componentsSeparatedByString:@"\n"];
    [accounts addObjectsFromArray:[lines subarrayWithRange:NSMakeRange(0, lines.count - 1)]];
    return errSecSuccess;
}

OSStatus AuxPqFileFloorCopy(const char *path, uid_t owner, CFMutableArrayRef records) {
    NSMutableArray<NSString *> *accounts = [NSMutableArray array];
    const OSStatus status = readRecords(path, owner, accounts);
    for (NSString *account in accounts) {
        [(__bridge NSMutableArray *)records addObject:@{(__bridge id)kSecAttrAccount: account,
            (__bridge id)kSecValueData: [account dataUsingEncoding:NSUTF8StringEncoding]}];
    }
    return status;
}

OSStatus AuxPqFileFloorAdd(const char *path, uid_t owner, CFDictionaryRef attributes) {
    NSString *account = ((__bridge NSDictionary *)attributes)[(__bridge id)kSecAttrAccount];
    if (geteuid() != owner || ![account isKindOfClass:NSString.class] || account.length == 0 ||
        [account rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location != NSNotFound) return errSecParam;
    NSMutableArray<NSString *> *accounts = [NSMutableArray array];
    const OSStatus status = readRecords(path, owner, accounts);
    if (status != errSecSuccess) return status;
    if ([accounts containsObject:account]) return errSecDuplicateItem;
    off_t complete = 0;
    for (NSString *existing in accounts) complete += [existing lengthOfBytesUsingEncoding:NSUTF8StringEncoding] + 1;
    const int directory = AuxPqFileFloorOpenDirectory(path, owner);
    if (directory < 0) return errSecIO;
    const int fd = openat(directory, kRecords, O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0644);
    close(directory);
    if (fd < 0) return errSecIO;
    NSData *line = [[account stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
    struct stat state;
    // Callers append under the broker's floor lock; an unfinished tail is cut so this record starts its own line.
    const BOOL written = fstat(fd, &state) == 0 && S_ISREG(state.st_mode) && state.st_nlink == 1 &&
        protectedBy(&state, owner) && (state.st_size == complete || ftruncate(fd, complete) == 0) &&
        pwrite(fd, line.bytes, line.length, complete) == (ssize_t)line.length && fsync(fd) == 0;
    close(fd);
    return written ? errSecSuccess : errSecIO;
}

static BOOL runningAsRoot(void) { return geteuid() == 0; }

static OSStatus copyFloor(CFDictionaryRef query, CFTypeRef *result) {
    const AuxPqFloorEnvironment environment = AuxPqInstalledFloorEnvironment();
    NSMutableArray *records = [NSMutableArray array];
    if (!runningAsRoot()) {
        CFTypeRef found = NULL;
        const OSStatus status = environment.store.copy_matching(query, &found);
        id items = CFBridgingRelease(found);
        if (status == errSecSuccess && [items isKindOfClass:NSArray.class]) [records addObjectsFromArray:items];
        else if (status != errSecItemNotFound) return status == errSecSuccess ? errSecDecode : status;
    }
    const OSStatus status = AuxPqFileFloorCopy(environment.system_directory, 0, (__bridge CFMutableArrayRef)records);
    if (status != errSecSuccess) return status;
    if (records.count == 0) return errSecItemNotFound;
    *result = CFBridgingRetain(records);
    return errSecSuccess;
}

static OSStatus addFloor(CFDictionaryRef attributes, CFTypeRef *result) {
    const AuxPqFloorEnvironment environment = AuxPqInstalledFloorEnvironment();
    return runningAsRoot() ? AuxPqFileFloorAdd(environment.system_directory, 0, attributes)
                           : environment.store.add_item(attributes, result);
}

AuxPqFloorStore AuxPqInstalledFloorStore(void) {
    const AuxPqFloorEnvironment environment = AuxPqInstalledFloorEnvironment();
    return (AuxPqFloorStore){environment.store.service, environment.store.access_group, copyFloor, addFloor};
}

int AuxPqOpenLeaseContainer(void) {
    const AuxPqFloorEnvironment environment = AuxPqInstalledFloorEnvironment();
    return runningAsRoot() ? AuxPqFileFloorOpenDirectory(environment.system_directory, 0)
                           : environment.open_lease_container();
}
