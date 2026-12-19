#ifndef AUX_PQ_BROKER_TRANSACTION_H_
#define AUX_PQ_BROKER_TRANSACTION_H_

#include "pq-keychain-floor.h"

#ifdef __cplusplus
extern "C" {
#endif

// Broker-internal transaction. The installed trust and Keychain selector are
// broker-owned; all request bytes and the archive descriptor are untrusted.
// A success means the signed selection was verified and the one-way floor was
// appended and read back. It does not install or extract an update.
int AuxPqBrokerAcceptSelectedArchive(
    const uint8_t *feed_bundle, size_t feed_bundle_length,
    const uint8_t *feed_body, size_t feed_body_length,
    const uint8_t *archive_bundle, size_t archive_bundle_length,
    const char *selected_url, const char *installed_origin,
    const AuxPqReleaseTrust *installed_trust,
    AuxPqKeychainFloorContext *floor_context, int archive_fd,
    const AuxPqReleaseFloor *required_release,
    AuxPqReleaseFloor *accepted_floor);

#ifdef __cplusplus
}
#endif

#endif  // AUX_PQ_BROKER_TRANSACTION_H_
