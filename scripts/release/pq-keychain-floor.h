#ifndef AUX_PQ_KEYCHAIN_FLOOR_H_
#define AUX_PQ_KEYCHAIN_FLOOR_H_

#include <Security/Security.h>
#include "pq-native-verifier.h"

#ifdef __cplusplus
extern "C" {
#endif

// Broker-internal context. Only the dedicated floor broker may carry this
// access group; the app and Sparkle installer must not be entitled to it.
typedef struct {
  CFStringRef service;
  CFStringRef access_group;
  CFStringRef kind;     // mac or cli, separate state for each product.
  CFStringRef channel;  // stable or beta, separate state for each channel.
  uint64_t minimum_sequence;
  uint64_t minimum_build;
  uint64_t minimum_epoch;
  uint64_t maximum_epoch;
  OSStatus (*copy_matching)(CFDictionaryRef query, CFTypeRef *result);
  OSStatus (*add_item)(CFDictionaryRef attributes, CFTypeRef *result);
  // Runs inside the broker and serializes this callback across every updater.
  // A function pointer cannot serve as a cross-process transaction boundary.
  int (*run_exclusive)(void *context, int (*operation)(void *), void *operation_context);
  void *exclusive_context;
} AuxPqKeychainFloorContext;

// Adapter for AuxPqReadReleaseFloor. All-zero means no record; any malformed
// record, entitlement failure, or Keychain error returns 0.
int AuxPqReadKeychainFloor(void *context, AuxPqReleaseFloor *out_floor);

// The candidate comes only from a signed archive reader opened and verified
// inside this broker process. Rechecks the latest floor and appends under the
// broker's exclusive operation before extraction.
int AuxPqAdvanceKeychainFloor(AuxPqKeychainFloorContext *context,
                              const AuxPqArchiveReader *reader);

#ifdef __cplusplus
}
#endif

#endif  // AUX_PQ_KEYCHAIN_FLOOR_H_
