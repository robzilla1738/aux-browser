#import "pq-floor-broker-environment.h"

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <unistd.h>

#ifndef AUX_SIGNING_TEAM
#error "Build the floor broker with the same AUX_SIGNING_TEAM as the app"
#endif

// Signing gives only the broker this group, as both its Keychain and app group.
static NSString *const kFloorGroup = @AUX_SIGNING_TEAM ".dev.aux.pq.release-floor";

static int openLeaseContainer(void) {
    NSURL *container = [NSFileManager.defaultManager
        containerURLForSecurityApplicationGroupIdentifier:kFloorGroup];
    if (container == nil) return -1;
    return open(container.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
}

AuxPqFloorEnvironment AuxPqInstalledFloorEnvironment(void) {
    return (AuxPqFloorEnvironment){
        {CFSTR("dev.aux.browser.pq.release-floor.v1"), (__bridge CFStringRef)kFloorGroup,
            SecItemCopyMatching, SecItemAdd},
        openLeaseContainer, "/Library/Application Support/dev.aux.browser.pq-release-floor"};
}
