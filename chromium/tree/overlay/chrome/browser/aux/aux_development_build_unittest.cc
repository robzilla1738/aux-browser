// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_development_build.h"

#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

#include <string>

#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::development {
namespace {

std::string Canonical(const base::FilePath& path) {
  return base::MakeAbsoluteFilePath(path).value();
}

TEST(AuxDevelopmentBuild, PortsAndRequirementFollowTheBuild) {
#if defined(OFFICIAL_BUILD) && !defined(AUX_DEVELOPMENT_IDENTITY)
  EXPECT_FALSE(kBuild);
  EXPECT_EQ(kDaemonPort, 21520);
  EXPECT_EQ(kBrowserCdpPort, 45203);
  EXPECT_EQ(Requirement("dev.aux.browser", "ABCDE12345"),
            "anchor apple generic and identifier \"dev.aux.browser\" and "
            "certificate leaf[subject.OU] = \"ABCDE12345\"");
#else
  EXPECT_TRUE(kBuild);
  EXPECT_EQ(kDaemonPort, 21620);
  EXPECT_EQ(kBrowserCdpPort, 45303);
  EXPECT_EQ(Requirement("dev.aux.browser", "ABCDE12345"), "identifier \"dev.aux.browser\"");
#endif
}

TEST(AuxDevelopmentBuild, AHomeIsACanonicalPrivateFolderOtherThanTheAccounts) {
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const base::FilePath folder = temp.GetPath().AppendASCII("home");
  ASSERT_TRUE(base::CreateDirectory(folder));
  const std::string home = Canonical(folder);

  ASSERT_EQ(chmod(home.c_str(), 0700), 0);
  EXPECT_TRUE(ValidHome(home, geteuid(), std::nullopt));
  EXPECT_TRUE(ValidHome(home, geteuid(), AccountHome()));
  // The account's own home, another owner, wider modes, a trailing slash or
  // a path that isn't canonical are all refused.
  EXPECT_FALSE(ValidHome(home, geteuid(), home));
  EXPECT_FALSE(ValidHome(home, geteuid() + 1, std::nullopt));
  EXPECT_FALSE(ValidHome(home + "/", geteuid(), std::nullopt));
  EXPECT_FALSE(ValidHome(home + "/../home", geteuid(), std::nullopt));
  EXPECT_FALSE(ValidHome("relative", geteuid(), std::nullopt));
  EXPECT_FALSE(ValidHome("/", geteuid(), std::nullopt));
  EXPECT_FALSE(ValidHome(home + "/missing", geteuid(), std::nullopt));
  ASSERT_EQ(chmod(home.c_str(), 0750), 0);
  EXPECT_FALSE(ValidHome(home, geteuid(), std::nullopt));
}

TEST(AuxDevelopmentBuild, StateHomeNeverFallsBackToTheAccountInADevelopmentBuild) {
  unsetenv(kHomeVariable);
#if defined(OFFICIAL_BUILD) && !defined(AUX_DEVELOPMENT_IDENTITY)
  EXPECT_EQ(StateHome(), AccountHome());
#else
  EXPECT_EQ(StateHome(), std::nullopt);
  base::ScopedTempDir temp;
  ASSERT_TRUE(temp.CreateUniqueTempDir());
  const std::string home = Canonical(temp.GetPath());
  ASSERT_EQ(chmod(home.c_str(), 0700), 0);
  setenv(kHomeVariable, home.c_str(), 1);
  EXPECT_EQ(StateHome(), home);
  unsetenv(kHomeVariable);
#endif
}

}  // namespace
}  // namespace aux::development
