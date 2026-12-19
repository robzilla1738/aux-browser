#ifndef AUX_PQ_BROKER_CHOICE_H_
#define AUX_PQ_BROKER_CHOICE_H_

#include "pq-native-verifier.h"

#ifdef __cplusplus
extern "C" {
#endif

// Broker-internal decision. The trust and origin are installed constants; the
// floor callback runs inside the broker. The caller supplies exact feed bytes,
// the selected URL and the archive descriptor, never a trusted build or digest.
// Returns a reader for that descriptor only after the feed, enclosure and
// archive all agree under the installed ML-DSA root.
AuxPqArchiveReader *AuxPqOpenSelectedArchive(
    const uint8_t *feed_bundle, size_t feed_bundle_length,
    const uint8_t *feed_body, size_t feed_body_length,
    const uint8_t *archive_bundle, size_t archive_bundle_length,
    const char *selected_url, const char *installed_origin,
    const AuxPqReleaseTrust *trust, int archive_fd);

#ifdef __cplusplus
}
#endif

#endif  // AUX_PQ_BROKER_CHOICE_H_
