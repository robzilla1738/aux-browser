// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_startup_marks.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

int64_t g_fake_now_ns = 0;

int64_t FakeClockNs() {
  return g_fake_now_ns;
}

class AuxStartupMarksTest : public testing::Test {
 protected:
  void SetUp() override {
    g_fake_now_ns = 1'000'000'000;
    ResetStartupMarksForTesting(&FakeClockNs);
  }
  void TearDown() override { ResetStartupMarksForTesting(nullptr); }
};

TEST_F(AuxStartupMarksTest, RecordsEachStageOnceAndSerializesRelativeMs) {
  EXPECT_FALSE(HasStartupMark(StartupStage::kProcessStart));
  EXPECT_TRUE(RecordStartupMark(StartupStage::kProcessStart));
  EXPECT_TRUE(HasStartupMark(StartupStage::kProcessStart));

  g_fake_now_ns += 18'450'000;  // +18.45 ms
  EXPECT_FALSE(RecordStartupMark(StartupStage::kProcessStart));
  EXPECT_TRUE(RecordStartupMark(StartupStage::kDaemonSpawn));

  g_fake_now_ns += 120'000'000;  // +138.45 ms total
  EXPECT_TRUE(RecordStartupMark(StartupStage::kWindowVisible));

  const base::DictValue dict = StartupMarksToDict();
  EXPECT_EQ(*dict.FindString("clock"), "uptime_raw_ns");
  EXPECT_EQ(*dict.FindString("processStartUptimeNs"), "1000000000");

  const base::DictValue* stages = dict.FindDict("stages");
  ASSERT_NE(stages, nullptr);
  EXPECT_DOUBLE_EQ(stages->FindDouble("process_start").value(), 0.0);
  EXPECT_DOUBLE_EQ(stages->FindDouble("daemon_spawn").value(), 18.45);
  EXPECT_DOUBLE_EQ(stages->FindDouble("window_visible").value(), 138.45);
  EXPECT_FALSE(stages->Find("daemon_healthy"));

  const base::DictValue* stages_ns = dict.FindDict("stagesUptimeNs");
  ASSERT_NE(stages_ns, nullptr);
  EXPECT_EQ(*stages_ns->FindString("window_visible"), "1138450000");
}

TEST_F(AuxStartupMarksTest, AgentReadyLatchesWhenExtensionAndAuthCompleteInEitherOrder) {
  RecordStartupMark(StartupStage::kProcessStart);

  // Order A: extension ready first, then daemon authorized.
  g_fake_now_ns += 100'000'000;
  RecordStartupMark(StartupStage::kExtensionReady);
  EXPECT_FALSE(HasStartupMark(StartupStage::kAgentReady));

  g_fake_now_ns += 50'000'000;
  NoteDaemonAuthorizedForStartup();
  EXPECT_TRUE(HasStartupMark(StartupStage::kAgentReady));
  EXPECT_EQ(GetStartupMarkNs(StartupStage::kAgentReady), 1'150'000'000);

  // Order B: daemon authorized first, then extension ready.
  g_fake_now_ns = 2'000'000'000;
  ResetStartupMarksForTesting(&FakeClockNs);
  RecordStartupMark(StartupStage::kProcessStart);

  g_fake_now_ns += 40'000'000;
  NoteDaemonAuthorizedForStartup();
  EXPECT_FALSE(HasStartupMark(StartupStage::kAgentReady));

  g_fake_now_ns += 60'000'000;
  RecordStartupMark(StartupStage::kExtensionReady);
  EXPECT_TRUE(HasStartupMark(StartupStage::kAgentReady));
  EXPECT_EQ(GetStartupMarkNs(StartupStage::kAgentReady), 2'100'000'000);
}

TEST_F(AuxStartupMarksTest, AllElevenStagesHaveStableNames) {
  EXPECT_EQ(StartupStageName(StartupStage::kProcessStart), "process_start");
  EXPECT_EQ(StartupStageName(StartupStage::kDaemonSpawn), "daemon_spawn");
  EXPECT_EQ(StartupStageName(StartupStage::kHomeExportReceived), "home_export_received");
  EXPECT_EQ(StartupStageName(StartupStage::kLocalStateLoaded), "local_state_loaded");
  EXPECT_EQ(StartupStageName(StartupStage::kProfileReady), "profile_ready");
  EXPECT_EQ(StartupStageName(StartupStage::kExtensionReady), "extension_ready");
  EXPECT_EQ(StartupStageName(StartupStage::kWindowVisible), "window_visible");
  EXPECT_EQ(StartupStageName(StartupStage::kSidebarRowsDrawn), "sidebar_rows_drawn");
  EXPECT_EQ(StartupStageName(StartupStage::kActiveTabFirstPaint), "active_tab_first_paint");
  EXPECT_EQ(StartupStageName(StartupStage::kDaemonHealthy), "daemon_healthy");
  EXPECT_EQ(StartupStageName(StartupStage::kAgentReady), "agent_ready");
}

}  // namespace
}  // namespace aux
