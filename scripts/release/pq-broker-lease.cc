#include "pq-broker-lease.h"

#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cerrno>
#include <cstdio>
#include <cstring>
#include <new>

struct AuxPqBrokerLease {
  int container;
  int install;
};

namespace {
constexpr char kFloorLock[] = "aux-pq-floor.lock";

bool ValidFile(const struct stat &state) {
  return S_ISREG(state.st_mode) && state.st_uid == geteuid() &&
      state.st_nlink == 1 && (state.st_mode & 0077) == 0;
}

bool ValidKey(const char *key) {
  if (!key || std::strlen(key) != 64) return false;
  for (const char *c = key; *c; ++c) {
    if (!((*c >= '0' && *c <= '9') || (*c >= 'a' && *c <= 'f'))) return false;
  }
  return true;
}

// A private lock file in the caller-owned directory, locked with `operation`, still the file that name
// holds once locked. -1 if it can't be opened, isn't private, was replaced, or (LOCK_NB) is held.
int OpenLocked(int container, const char *name, int operation) {
  struct stat directory;
  if (container < 0 || fstat(container, &directory) != 0 ||
      !S_ISDIR(directory.st_mode) || directory.st_uid != geteuid()) return -1;
  const int fd = openat(container, name, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return -1;
  struct stat before, after, named;
  if (fstat(fd, &before) != 0 || !ValidFile(before)) { close(fd); return -1; }
  int status;
  do { status = flock(fd, operation); } while (status != 0 && errno == EINTR);
  if (status != 0 || fstat(fd, &after) != 0 ||
      fstatat(container, name, &named, AT_SYMLINK_NOFOLLOW) != 0 ||
      !ValidFile(after) || !ValidFile(named) ||
      before.st_dev != after.st_dev || before.st_ino != after.st_ino ||
      after.st_dev != named.st_dev || after.st_ino != named.st_ino) {
    close(fd);
    return -1;
  }
  return fd;
}
}  // namespace

AuxPqBrokerLease *AuxPqBrokerLeaseAcquire(int container_fd, const char *bundle_key) {
  if (!ValidKey(bundle_key)) return nullptr;
  char name[96];
  std::snprintf(name, sizeof name, "aux-pq-install-%s.lock", bundle_key);
  const int install = OpenLocked(container_fd, name, LOCK_EX | LOCK_NB);
  if (install < 0) return nullptr;
  const int container = fcntl(container_fd, F_DUPFD_CLOEXEC, 0);
  AuxPqBrokerLease *lease = container < 0 ? nullptr : new (std::nothrow) AuxPqBrokerLease{container, install};
  if (!lease) {
    if (container >= 0) close(container);
    close(install);
  }
  return lease;
}

int AuxPqBrokerLeaseRunExclusive(void *value, int (*operation)(void *), void *context) {
  const AuxPqBrokerLease *lease = static_cast<const AuxPqBrokerLease *>(value);
  if (!lease || !operation) return 0;
  const int floor = OpenLocked(lease->container, kFloorLock, LOCK_EX);
  if (floor < 0) return 0;
  const int result = operation(context);
  close(floor);
  return result;
}

int AuxPqBrokerLeaseDuplicateFD(const AuxPqBrokerLease *lease) {
  return lease ? fcntl(lease->install, F_DUPFD_CLOEXEC, 0) : -1;
}

void AuxPqBrokerLeaseRelease(AuxPqBrokerLease *lease) {
  if (!lease) return;
  close(lease->install);
  close(lease->container);
  delete lease;
}
