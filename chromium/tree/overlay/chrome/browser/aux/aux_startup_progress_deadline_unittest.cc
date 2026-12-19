// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
// R8: a fixed 90 s from launch refused a busy Mac's still-progressing startup
// (497 under a build, stage=startup-limit).

#include "chrome/browser/aux/aux_startup_progress_deadline.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::peer {
namespace {

base::TimeTicks At(int seconds) {
  return base::TimeTicks() + base::Seconds(1000 + seconds);
}

TEST(AuxStartupProgressDeadline, SteadyProgressPast90SecondsIsAdmitted) {
  StartupProgressDeadline deadline(At(0));
  for (int s = 60, count = 1; s <= 300; s += 60, ++count) {
    EXPECT_FALSE(deadline.Expired(At(s)));
    deadline.Observe(count, At(s));
  }
  EXPECT_FALSE(deadline.Expired(At(389)));
  EXPECT_TRUE(deadline.Expired(At(390)));  // 90 s after the last progress.
}

TEST(AuxStartupProgressDeadline, NoProgressFor90SecondsIsRefused) {
  StartupProgressDeadline deadline(At(0));
  EXPECT_FALSE(deadline.Expired(At(89)));
  EXPECT_TRUE(deadline.Expired(At(90)));
  // A repeated count is not progress.
  StartupProgressDeadline repeated(At(0));
  repeated.Observe(3, At(10));
  repeated.Observe(3, At(80));
  EXPECT_TRUE(repeated.Expired(At(100)));
}

TEST(AuxStartupProgressDeadline, OverallCapHoldsDespiteProgress) {
  StartupProgressDeadline deadline(At(0));
  for (int s = 30, count = 1; s < 600; s += 30, ++count)
    deadline.Observe(count, At(s));
  EXPECT_FALSE(deadline.Expired(At(599)));
  EXPECT_TRUE(deadline.Expired(At(600)));
  EXPECT_EQ(deadline.Deadline(), At(600));
}

TEST(AuxStartupProgressDeadline, RefusalLineNamesStageTimingAndProgress) {
  EXPECT_EQ(StartupRefusalLine(1794079930, "startup-limit", 99583, 90012, 90012, 0),
            "1794079930 Aux browser startup refused: stage=startup-limit pid=99583 "
            "elapsed-ms=90012 since-progress-ms=90012 progress=0\n");
}

}  // namespace
}  // namespace aux::peer
