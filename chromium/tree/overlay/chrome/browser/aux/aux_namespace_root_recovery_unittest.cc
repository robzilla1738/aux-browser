// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/aux/aux_namespace_root_recovery.h"

#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#include <string>

#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_file.h"
#include "base/files/scoped_temp_dir.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::peer {
namespace {

base::ScopedFD OpenDir(const base::FilePath& path) {
  return base::ScopedFD(
      open(path.value().c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
}

bool MkdirPrivate(const base::FilePath& path, mode_t mode = 0700) {
  return mkdir(path.value().c_str(), mode) == 0 &&
         chmod(path.value().c_str(), mode) == 0;
}

TEST(AuxNamespaceRootRecoveryTest, QuarantinesOrphanedUnlockedCachePreservingBytes) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath caches = temp.GetPath().AppendASCII("Caches");
  ASSERT_TRUE(MkdirPrivate(caches, 0755));
  const base::FilePath aux_cache = caches.AppendASCII("Aux");
  ASSERT_TRUE(MkdirPrivate(aux_cache, 0700));
  const base::FilePath marker = aux_cache.AppendASCII("sealed-pass.v1");
  ASSERT_TRUE(base::WriteFile(marker, "preserved-bytes"));

  struct stat before{};
  ASSERT_EQ(lstat(marker.value().c_str(), &before), 0);

  base::ScopedFD caches_fd = OpenDir(caches);
  ASSERT_TRUE(caches_fd.is_valid());
  const char* reason = nullptr;
  std::string moved_name;
  ASSERT_TRUE(QuarantineOrphanedAuxCacheRoot(caches_fd.get(), &reason, &moved_name));
  EXPECT_EQ(reason, nullptr);
  EXPECT_TRUE(moved_name.starts_with("Aux.orphaned-"));
  EXPECT_FALSE(base::PathExists(aux_cache));

  const base::FilePath moved_marker =
      caches.AppendASCII(moved_name).AppendASCII("sealed-pass.v1");
  struct stat after{};
  ASSERT_EQ(lstat(moved_marker.value().c_str(), &after), 0);
  EXPECT_EQ(before.st_ino, after.st_ino);
  std::string content;
  ASSERT_TRUE(base::ReadFileToString(moved_marker, &content));
  EXPECT_EQ(content, "preserved-bytes");
}

TEST(AuxNamespaceRootRecoveryTest, RefusesLockedOrphanedCache) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath caches = temp.GetPath().AppendASCII("Caches");
  ASSERT_TRUE(MkdirPrivate(caches, 0755));
  const base::FilePath aux_cache = caches.AppendASCII("Aux");
  ASSERT_TRUE(MkdirPrivate(aux_cache, 0700));
  const base::FilePath lease =
      aux_cache.AppendASCII(".aux-browser-ordinary-lease.v1");
  base::ScopedFD lock_fd(
      open(lease.value().c_str(), O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600));
  ASSERT_TRUE(lock_fd.is_valid());
  ASSERT_EQ(flock(lock_fd.get(), LOCK_EX | LOCK_NB), 0);

  base::ScopedFD caches_fd = OpenDir(caches);
  ASSERT_TRUE(caches_fd.is_valid());
  const char* reason = nullptr;
  EXPECT_FALSE(QuarantineOrphanedAuxCacheRoot(caches_fd.get(), &reason));
  ASSERT_NE(reason, nullptr);
  EXPECT_STREQ(reason, "orphaned-cache-locked");
  EXPECT_TRUE(base::PathExists(aux_cache));
}

TEST(AuxNamespaceRootRecoveryTest, RefusesSymlinkOrLooseOrphanedCache) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath caches = temp.GetPath().AppendASCII("Caches");
  ASSERT_TRUE(MkdirPrivate(caches, 0755));
  const base::FilePath target = temp.GetPath().AppendASCII("Outside");
  ASSERT_TRUE(MkdirPrivate(target, 0700));
  const base::FilePath aux_link = caches.AppendASCII("Aux");
  ASSERT_EQ(symlink(target.value().c_str(), aux_link.value().c_str()), 0);

  base::ScopedFD caches_fd = OpenDir(caches);
  ASSERT_TRUE(caches_fd.is_valid());
  const char* reason = nullptr;
  EXPECT_FALSE(QuarantineOrphanedAuxCacheRoot(caches_fd.get(), &reason));
  ASSERT_NE(reason, nullptr);
  EXPECT_STREQ(reason, "orphaned-cache-open-failed");

  ASSERT_EQ(unlink(aux_link.value().c_str()), 0);
  ASSERT_TRUE(MkdirPrivate(aux_link, 0755));
  reason = nullptr;
  EXPECT_FALSE(QuarantineOrphanedAuxCacheRoot(caches_fd.get(), &reason));
  ASSERT_NE(reason, nullptr);
  EXPECT_STREQ(reason, "orphaned-cache-invalid-metadata");
}

TEST(AuxNamespaceRootRecoveryTest, SupportNamespaceDiagnosticsAndTolerance) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath support = temp.GetPath().AppendASCII("Aux");
  ASSERT_TRUE(MkdirPrivate(support, 0700));
  base::ScopedFD support_fd = OpenDir(support);
  ASSERT_TRUE(support_fd.is_valid());

  const char* reason = nullptr;
  EXPECT_FALSE(InspectAuxSupportNamespace(support_fd.get(), &reason));
  ASSERT_NE(reason, nullptr);
  EXPECT_STREQ(reason, "support-missing-user-data");

  ASSERT_TRUE(MkdirPrivate(support.AppendASCII("User Data"), 0700));
  ASSERT_TRUE(MkdirPrivate(support.AppendASCII("Control"), 0700));
  reason = nullptr;
  EXPECT_FALSE(InspectAuxSupportNamespace(support_fd.get(), &reason));
  ASSERT_NE(reason, nullptr);
  EXPECT_STREQ(reason, "support-control-without-tasks");

  ASSERT_TRUE(MkdirPrivate(support.AppendASCII("Tasks"), 0700));
  ASSERT_TRUE(base::WriteFile(support.AppendASCII(".DS_Store"), "finder"));
  ASSERT_TRUE(base::WriteFile(support.AppendASCII("user-note.txt"), "note"));
  reason = nullptr;
  EXPECT_TRUE(InspectAuxSupportNamespace(support_fd.get(), &reason));
  EXPECT_EQ(reason, nullptr);

  ASSERT_EQ(chmod(support.AppendASCII("Tasks").value().c_str(), 0755), 0);
  reason = nullptr;
  EXPECT_FALSE(InspectAuxSupportNamespace(support_fd.get(), &reason));
  ASSERT_NE(reason, nullptr);
  EXPECT_STREQ(reason, "loose-permissions");
}

TEST(AuxNamespaceRootRecoveryTest, WarmHomeRequiresBothRegularLeaseMarkers) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath data = temp.GetPath().AppendASCII("User Data");
  const base::FilePath cache = temp.GetPath().AppendASCII("Caches");
  ASSERT_TRUE(MkdirPrivate(data, 0700));
  ASSERT_TRUE(MkdirPrivate(cache, 0700));

  EXPECT_FALSE(HasBothOrdinaryLeaseMarkers(data, cache));

  const base::FilePath data_lease =
      data.AppendASCII(".aux-browser-ordinary-lease.v1");
  const base::FilePath cache_lease =
      cache.AppendASCII(".aux-browser-ordinary-lease.v1");
  ASSERT_TRUE(base::WriteFile(data_lease, "{}"));
  EXPECT_FALSE(HasBothOrdinaryLeaseMarkers(data, cache));

  ASSERT_TRUE(base::WriteFile(cache_lease, "{}"));
  EXPECT_TRUE(HasBothOrdinaryLeaseMarkers(data, cache));

  ASSERT_EQ(unlink(cache_lease.value().c_str()), 0);
  ASSERT_EQ(symlink(data_lease.value().c_str(), cache_lease.value().c_str()), 0);
  EXPECT_FALSE(HasBothOrdinaryLeaseMarkers(data, cache));
}

}  // namespace
}  // namespace aux::peer
