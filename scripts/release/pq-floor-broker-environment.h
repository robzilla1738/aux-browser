#ifndef AUX_PQ_FLOOR_BROKER_ENVIRONMENT_H_
#define AUX_PQ_FLOOR_BROKER_ENVIRONMENT_H_

#include <Security/Security.h>

#ifdef __cplusplus
extern "C" {
#endif

// Where the broker keeps its one-way release floor and install leases.
//
// A broker running for a user keeps its records in that user's store: the release links
// pq-floor-broker-keychain.m (a private Keychain group, with the lease files in the matching app
// group); only a disposable fixture links another one, and assembly refuses that broker. When Sparkle
// installs as root (the user can't write the app, so an administrator approves the update), the
// broker runs as root, which has no Data Protection Keychain: it keeps its records and leases in a
// root-owned directory instead (pq-floor-broker-store.m). A broker reads every store it can, so a
// user's broker also honors what root recorded, and a decision is never below either.
typedef struct {
  CFStringRef service;
  CFStringRef access_group;
  OSStatus (*copy_matching)(CFDictionaryRef query, CFTypeRef *result);
  OSStatus (*add_item)(CFDictionaryRef attributes, CFTypeRef *result);
} AuxPqFloorStore;

typedef struct {
  AuxPqFloorStore store;
  // A new descriptor for the user's private lease directory, or -1.
  int (*open_lease_container)(void);
  // The root-owned directory for root's records and leases (an absolute path).
  const char *system_directory;
} AuxPqFloorEnvironment;

// Provided by the linked environment (pq-floor-broker-keychain.m, or a fixture's).
AuxPqFloorEnvironment AuxPqInstalledFloorEnvironment(void);

// pq-floor-broker-store.m: the store and lease directory this process uses.
AuxPqFloorStore AuxPqInstalledFloorStore(void);
int AuxPqOpenLeaseContainer(void);

// Add-only records as lines of one file in a directory `owner` alone can change, in the shape the
// Keychain adapter reads: AuxPqFileFloorCopy appends each complete record to `records` as
// {kSecAttrAccount, kSecValueData}, and a missing directory or file adds none; AuxPqFileFloorAdd takes
// SecItemAdd's attributes, creates the directory if missing and refuses a duplicate. Anything not owned
// by `owner` or writable by others fails.
OSStatus AuxPqFileFloorCopy(const char *directory, uid_t owner, CFMutableArrayRef records);
OSStatus AuxPqFileFloorAdd(const char *directory, uid_t owner, CFDictionaryRef attributes);
int AuxPqFileFloorOpenDirectory(const char *directory, uid_t owner);

#ifdef __cplusplus
}
#endif

#endif  // AUX_PQ_FLOOR_BROKER_ENVIRONMENT_H_
