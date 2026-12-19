// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_AUX_AUX_NAMESPACE_ROOT_RECOVERY_H_
#define CHROME_BROWSER_AUX_AUX_NAMESPACE_ROOT_RECOVERY_H_

#include <string>

#include "base/files/file_path.h"

namespace aux::peer {

// Inspects `leaf` inside `parent_fd` without following symlinks.
// Returns true if absent (`*exists = false`) or if present as a private
// (`0700`-bounded) directory owned by `geteuid()` (`*exists = true`).
// On failure, `*failure_reason` (if non-null) receives a static non-secret token.
bool InspectPrivateChildDirectory(int parent_fd,
                                  const char* leaf,
                                  bool* exists,
                                  const char** failure_reason = nullptr);

// Validates `~/Library/Application Support/Aux`'s required subdirectories
// (`User Data`, and matching `Control`/`Tasks` pair) while passing over
// unrelated user/Finder entries. On failure, sets `*failure_reason` to a static
// non-secret token.
bool InspectAuxSupportNamespace(int support_fd,
                                const char** failure_reason = nullptr);

// When `~/Library/Application Support/Aux` does not exist (fresh install or
// user moved Support aside) while `~/Library/Caches/Aux` still exists from an
// earlier install, atomically renames the orphaned private `Aux` cache folder
// aside inside `caches_parent_fd` without deleting any bytes, provided no live
// daemon holds its lease lock.
// On success returns true and populates `*moved_name` (if non-null).
// On refusal returns false and sets `*failure_reason` to a static non-secret token.
bool QuarantineOrphanedAuxCacheRoot(int caches_parent_fd,
                                    const char** failure_reason = nullptr,
                                    std::string* moved_name = nullptr);

// True only when both `data_dir` and `cache_dir` already contain regular
// `.aux-browser-ordinary-lease.v1` markers (no symlink). Used to decide whether
// early browser init can safely overlap daemon root admission.
bool HasBothOrdinaryLeaseMarkers(const base::FilePath& data_dir,
                                 const base::FilePath& cache_dir);

}  // namespace aux::peer

#endif  // CHROME_BROWSER_AUX_AUX_NAMESPACE_ROOT_RECOVERY_H_
