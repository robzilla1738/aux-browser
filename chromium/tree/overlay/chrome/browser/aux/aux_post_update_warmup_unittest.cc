// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_post_update_warmup.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

TEST(AuxPostUpdateWarmupTest, DetectsSparklePendingAndManualBuildUpgrades) {
  // Fresh home (no prior build, no Sparkle pending flag): do not warm.
  EXPECT_FALSE(ShouldRunPostUpdateWarmup(false, "", "1.0.0.776"));

  // Same build on ordinary warm/cold launch: do not warm.
  EXPECT_FALSE(ShouldRunPostUpdateWarmup(false, "1.0.0.776", "1.0.0.776"));

  // Sparkle relaunch flagged pending: warm even if version string matched.
  EXPECT_TRUE(ShouldRunPostUpdateWarmup(true, "1.0.0.776", "1.0.0.776"));
  EXPECT_TRUE(ShouldRunPostUpdateWarmup(true, "", "1.0.0.776"));

  // Manual DMG update (prior build differs from current build): warm.
  EXPECT_TRUE(ShouldRunPostUpdateWarmup(false, "1.0.0.775", "1.0.0.776"));

  // Empty current build: never warm.
  EXPECT_FALSE(ShouldRunPostUpdateWarmup(true, "1.0.0.775", ""));
}

}  // namespace
}  // namespace aux
