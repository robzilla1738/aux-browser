#ifndef AUX_PQ_NATIVE_VERIFIER_H_
#define AUX_PQ_NATIVE_VERIFIER_H_

#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
  const uint8_t *public_key;  // 1952 raw ML-DSA-65 bytes, embedded in the installed app.
  size_t public_key_length;
  const char *key_id;
  uint64_t epoch;
  uint64_t from_sequence;
  uint64_t through_sequence;  // 0 means no upper bound; only the final root may use it.
} AuxPqReleaseRoot;

typedef struct {
  uint64_t sequence;
  uint64_t build;
  uint64_t epoch;
} AuxPqReleaseFloor;

// Return 1 and all-zero floor if protected state is absent. Return 0 on any
// storage, decoding, or access-control error. Never read a downloaded floor.
typedef int (*AuxPqReadReleaseFloor)(void *context, AuxPqReleaseFloor *out_floor);

typedef struct {
  uint32_t format_version;  // aux-pq-release-roots-v1 is 1.
  uint64_t generation;
  const AuxPqReleaseRoot *roots;  // Installed bridge contains old and successor roots.
  size_t root_count;
  const char *channel;
  uint64_t minimum_sequence;
  uint64_t minimum_build;
  uint64_t minimum_epoch;
  AuxPqReadReleaseFloor read_floor;
  void *floor_context;
  uint64_t selected_build;  // 0 while verifying the feed; exact item build for an archive.
  const char *selected_version;  // NULL for the feed; exact display version for an archive.
} AuxPqReleaseTrust;

// The artifact name every signed feed carries, wherever it was fetched from or redirected to.
#define AUX_PQ_FEED_ARTIFACT "appcast.xml"

// Verify the signed bundle and exact downloaded feed bytes before parsing them.
int AuxPqVerifyFeed(const uint8_t *bundle, size_t bundle_length,
                    const AuxPqReleaseTrust *trust, const char *artifact_name,
                    const uint8_t *feed, size_t feed_length);

typedef struct AuxPqArchiveReader AuxPqArchiveReader;

// Authenticate a regular descriptor and retain per-chunk digests from the same
// pass as the signed whole-file digest. The reader duplicates and owns its FD.
AuxPqArchiveReader *AuxPqOpenArchiveReader(const uint8_t *bundle, size_t bundle_length,
                                           const AuxPqReleaseTrust *trust,
                                           const char *artifact_name, int archive_fd);
uint64_t AuxPqArchiveReaderLength(const AuxPqArchiveReader *reader);
// The sequence, build and signer epoch came from the authenticated bundle.
int AuxPqArchiveReaderAcceptedFloor(const AuxPqArchiveReader *reader,
                                    AuxPqReleaseFloor *out_floor);
// Never returns unverified bytes. A changed chunk poisons the reader permanently.
ssize_t AuxPqArchiveReaderRead(AuxPqArchiveReader *reader, void *output,
                               size_t length, uint64_t offset);
void AuxPqCloseArchiveReader(AuxPqArchiveReader *reader);

// Check-only API; a path-based unarchiver still needs the authenticated reader.
int AuxPqVerifyArchive(const uint8_t *bundle, size_t bundle_length,
                       const AuxPqReleaseTrust *trust, const char *artifact_name,
                       int archive_fd);

#ifdef __cplusplus
}
#endif

#endif  // AUX_PQ_NATIVE_VERIFIER_H_
