// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/aux/aux_namespace_root_recovery.h"

#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <ctime>
#include <set>
#include <string>

#include "base/containers/span.h"
#include "base/files/scoped_file.h"
#include "base/logging.h"
#include "base/strings/string_number_conversions.h"
#include "chrome/browser/aux/AuxBenignAcl.h"

namespace aux::peer {

namespace {

constexpr char kOrdinaryLeaseMarker[] = ".aux-browser-ordinary-lease.v1";

void SetReason(const char** out, const char* reason) {
  if (out) {
    *out = reason;
  }
}

bool IsRegularLeaseFile(const base::FilePath& dir) {
  const base::FilePath marker = dir.AppendASCII(kOrdinaryLeaseMarker);
  struct stat st{};
  return lstat(marker.value().c_str(), &st) == 0 && S_ISREG(st.st_mode);
}

}  // namespace

bool InspectPrivateChildDirectory(int parent_fd,
                                  const char* leaf,
                                  bool* exists,
                                  const char** failure_reason) {
  struct stat value{};
  if (fstatat(parent_fd, leaf, &value, AT_SYMLINK_NOFOLLOW) != 0) {
    if (errno == ENOENT) {
      *exists = false;
      return true;
    }
    SetReason(failure_reason, "stat-error");
    return false;
  }
  *exists = true;
  if (!S_ISDIR(value.st_mode)) {
    SetReason(failure_reason, S_ISLNK(value.st_mode) ? "symlink" : "not-directory");
    return false;
  }
  if (value.st_uid != geteuid()) {
    SetReason(failure_reason, "wrong-owner");
    return false;
  }
  if (value.st_mode & 0077) {
    SetReason(failure_reason, "loose-permissions");
    return false;
  }
  return true;
}

bool InspectAuxSupportNamespace(int support_fd, const char** failure_reason) {
  base::ScopedFD duplicate(fcntl(support_fd, F_DUPFD_CLOEXEC, 0));
  if (!duplicate.is_valid()) {
    SetReason(failure_reason, "support-dup-failed");
    return false;
  }
  DIR* directory = fdopendir(duplicate.get());
  if (!directory) {
    SetReason(failure_reason, "support-opendir-failed");
    return false;
  }
  static_cast<void>(duplicate.release());
  rewinddir(directory);
  std::set<std::string> names;
  bool valid = true;
  const char* loop_reason = nullptr;
  errno = 0;
  while (const dirent* entry = readdir(directory)) {
    const auto bytes = base::span(entry->d_name);
    const auto end = std::ranges::find(bytes, '\0');
    if (end == bytes.end()) {
      valid = false;
      loop_reason = "support-invalid-dirent";
      break;
    }
    const std::string name(bytes.begin(), end);
    if (name == "." || name == ".." || name == ".DS_Store" ||
        (name.size() > 2 && name.starts_with("._"))) {
      continue;
    }
    if (name != "User Data" && name != "Control" && name != "Tasks") {
      RAW_LOG(INFO, "Aux passed over an unknown entry in its support folder");
      errno = 0;
      continue;
    }
    if (!names.insert(name).second) {
      valid = false;
      loop_reason = "support-duplicate-entry";
      break;
    }
    errno = 0;
  }
  if (errno != 0) {
    valid = false;
    loop_reason = "support-readdir-error";
  }
  closedir(directory);
  if (!valid) {
    SetReason(failure_reason, loop_reason ? loop_reason : "support-inventory-invalid");
    return false;
  }
  if (!names.contains("User Data")) {
    SetReason(failure_reason, "support-missing-user-data");
    return false;
  }
  if (names.contains("Control") != names.contains("Tasks")) {
    SetReason(failure_reason, names.contains("Control")
                                  ? "support-control-without-tasks"
                                  : "support-tasks-without-control");
    return false;
  }
  for (const auto& name : names) {
    bool exists = false;
    const char* child_reason = nullptr;
    if (!InspectPrivateChildDirectory(support_fd, name.c_str(), &exists,
                                      &child_reason) ||
        !exists) {
      SetReason(failure_reason,
                child_reason ? child_reason : "support-child-invalid");
      return false;
    }
  }
  return true;
}

bool QuarantineOrphanedAuxCacheRoot(int caches_parent_fd,
                                    const char** failure_reason,
                                    std::string* moved_name) {
  base::ScopedFD cache_fd(openat(
      caches_parent_fd, "Aux",
      O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (!cache_fd.is_valid()) {
    SetReason(failure_reason, "orphaned-cache-open-failed");
    return false;
  }
  struct stat st{};
  if (fstat(cache_fd.get(), &st) != 0 || !S_ISDIR(st.st_mode) ||
      st.st_uid != geteuid() || (st.st_mode & 0077) ||
      !AuxDescriptorAclDenyOnly(cache_fd.get())) {
    SetReason(failure_reason, "orphaned-cache-invalid-metadata");
    return false;
  }
  // Never disturb a cache root whose lease lock is held by a live daemon.
  base::ScopedFD lease_fd(openat(
      cache_fd.get(), kOrdinaryLeaseMarker,
      O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (lease_fd.is_valid()) {
    if (flock(lease_fd.get(), LOCK_EX | LOCK_NB) != 0 &&
        (errno == EWOULDBLOCK || errno == EAGAIN)) {
      SetReason(failure_reason, "orphaned-cache-locked");
      return false;
    }
    lease_fd.reset();
  }
  cache_fd.reset();

  const std::string base_name =
      "Aux.orphaned-" +
      base::NumberToString(static_cast<long long>(time(nullptr))) + "-" +
      base::NumberToString(static_cast<long long>(getpid()));
  for (int attempt = 0; attempt < 16; ++attempt) {
    const std::string candidate =
        attempt == 0 ? base_name : base_name + "-" + base::NumberToString(attempt);
    if (renameatx_np(caches_parent_fd, "Aux", caches_parent_fd,
                     candidate.c_str(), RENAME_EXCL) == 0) {
      (void)fsync(caches_parent_fd);
      if (moved_name) {
        *moved_name = candidate;
      }
      RAW_LOG(INFO,
              "Aux moved orphaned cache root aside after support root was "
              "absent; no bytes were deleted");
      return true;
    }
    if (errno != EEXIST) {
      SetReason(failure_reason, "orphaned-cache-rename-failed");
      return false;
    }
  }
  SetReason(failure_reason, "orphaned-cache-rename-collision");
  return false;
}

bool HasBothOrdinaryLeaseMarkers(const base::FilePath& data_dir,
                                 const base::FilePath& cache_dir) {
  return IsRegularLeaseFile(data_dir) && IsRegularLeaseFile(cache_dir);
}

}  // namespace aux::peer
