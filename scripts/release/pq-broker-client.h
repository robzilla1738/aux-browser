#ifndef AUX_PQ_BROKER_CLIENT_H_
#define AUX_PQ_BROKER_CLIENT_H_

#import <Foundation/Foundation.h>

#include "pq-native-verifier.h"

NS_ASSUME_NONNULL_BEGIN

// The caller retains both the connection and the returned install lease until
// final installation commit or abort. The lease survives a broker crash.
NSXPCConnection *AuxPqConnectFloorBroker(void);

// Check the broker's reply against the descriptor retained by Autoupdate.
// The broker must also have authenticated the signed feed and archive.
int AuxPqBrokerReceiptMatchesFD(BOOL accepted, AuxPqReleaseFloor release,
    uint64_t device, uint64_t inode, uint64_t size, int archive_fd,
    NSFileHandle * _Nullable install_lease);

// Creates a connection pinned to the exact broker identity. The caller retains
// it and archive_fd until completion, and retains a successful lease through
// final install commit or abort. host_bundle_path names the app being updated:
// the broker keeps one install lease per bundle. Completion runs once on an XPC
// or timeout queue.
NSXPCConnection *AuxPqBrokerAuthorizeArchive(
    NSData *feed_bundle, NSData *feed_body, NSData *archive_bundle,
    NSString *selected_url, NSString *host_bundle_path, int archive_fd,
    void (^completion)(BOOL authorized, AuxPqReleaseFloor release,
        NSFileHandle * _Nullable install_lease));

#if defined(AUX_PQ_BROKER_TESTING)
// Anonymous XPC fixture entry point; production callers use the pinned one.
void AuxPqBrokerAuthorizeArchiveOnConnection(NSXPCConnection *connection,
    NSData *feed_bundle, NSData *feed_body, NSData *archive_bundle,
    NSString *selected_url, NSString *host_bundle_path, int archive_fd,
    void (^completion)(BOOL authorized, AuxPqReleaseFloor release,
        NSFileHandle * _Nullable install_lease));
#endif

NS_ASSUME_NONNULL_END

#endif  // AUX_PQ_BROKER_CLIENT_H_
