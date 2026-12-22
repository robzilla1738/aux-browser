// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_perf_features.h"

#include <memory>

#include "base/base_switches.h"
#include "base/command_line.h"
#include "base/feature_list.h"
#include "base/metrics/field_trial.h"
#include "base/metrics/field_trial_params.h"
#include "base/test/scoped_command_line.h"
#include "base/test/scoped_feature_list.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

BASE_FEATURE(kPersistentCacheCollectionWalModeForTest,
             "PersistentCacheCollectionWalMode",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kUsePersistentCacheForCodeCacheForTest,
             "UsePersistentCacheForCodeCache",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kIdbSqliteOnDiskRolloutForTest,
             "IdbSqliteOnDiskRollout",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kDomStorageSqliteNewDatabasesForTest,
             "DomStorageSqliteNewDatabases",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kProcessHtmlDataImmediatelyForTest,
             "ProcessHtmlDataImmediately",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kMultipleSpareRPHsForTest,
             "MultipleSpareRPHs",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kQuicSocketSendBufferSizeForTest,
             "QuicSocketSendBufferSize",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kThemeChangeOptimizationForTest,
             "ThemeChangeOptimization",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kColorIdCssStyleSheetOptimizationForTest,
             "ColorIdCssStyleSheetOptimization",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kBoostClosingTabsForTest,
             "BoostClosingTabs",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kCADisplayLinkInGpuForTest,
             "CADisplayLinkInGpu",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kRemoveRendererProcessLimitForTest,
             "RemoveRendererProcessLimit",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kProcessPerSiteForDSEForTest,
             "ProcessPerSiteForDSE",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kProcessPerSiteUpToMainFrameThresholdForTest,
             "ProcessPerSiteUpToMainFrameThreshold",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kThrottleRepeatedNoDamageFramesForTest,
             "ThrottleRepeatedNoDamageFrames",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kSingleVideoFrameRateThrottlingForTest,
             "SingleVideoFrameRateThrottling",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kMainFrameProcessReuseAllowIPAndLocalhostForTest,
             "MainFrameProcessReuseAllowIPAndLocalhost",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kForwardMemoryPressureToBlinkIsolatesForTest,
             "ForwardMemoryPressureToBlinkIsolates",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kKillSpareRenderOnMemoryPressureForTest,
             "KillSpareRenderOnMemoryPressure",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kSpareRPHKeepOneAliveOnMemoryPressureForTest,
             "SpareRPHKeepOneAliveOnMemoryPressure",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kSkiaGraphiteUsePersistentCacheForTest,
             "SkiaGraphiteUsePersistentCache",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kSkiaGraphitePrecompilationForTest,
             "SkiaGraphitePrecompilation",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kSkiaGraphiteSmallPathAtlasForTest,
             "SkiaGraphiteSmallPathAtlas",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kWebUICodeCacheForTest,
             "WebUICodeCache",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kPrecompileInlineScriptsForTest,
             "PrecompileInlineScripts",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kInlineScriptCacheForTest,
             "InlineScriptCache",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kThreadedPreloadScannerForTest,
             "ThreadedPreloadScanner",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kUseDnsHttpsSvcbAddressHintsForTest,
             "UseDnsHttpsSvcbAddressHints",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kOptimisticDnsForQuicForTest,
             "OptimisticDnsForQuic",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kOptimisticDnsForTcpForTest,
             "OptimisticDnsForTcp",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kAsyncDnsQuicJobForTest,
             "AsyncDnsQuicJob",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kQuicPreconnectInitialRttForTest,
             "QuicPreconnectInitialRtt",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kBookmarkTriggerForPrefetchForTest,
             "BookmarkTriggerForPrefetch",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kPartitionAllocMemoryReclaimerForTest,
             "PartitionAllocMemoryReclaimer",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kPartitionAllocStraightenLargerSlotSpanFreeListsForTest,
             "PartitionAllocStraightenLargerSlotSpanFreeLists",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kPartitionAllocSortSmallerSlotSpanFreeListsForTest,
             "PartitionAllocSortSmallerSlotSpanFreeLists",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kPartitionAllocSortActiveSlotSpansForTest,
             "PartitionAllocSortActiveSlotSpans",
             base::FEATURE_ENABLED_BY_DEFAULT);
BASE_FEATURE(kMemoryConsumerForNGShapeCacheForTest,
             "MemoryConsumerForNGShapeCache",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kLRUCacheMemoryConsumerForTest,
             "LRUCacheMemoryConsumer",
             base::FEATURE_DISABLED_BY_DEFAULT);
BASE_FEATURE(kPrecomputeSiteInfoForTest,
             "PrecomputeSiteInfo",
             base::FEATURE_DISABLED_BY_DEFAULT);

class AuxPerfFeaturesTest : public testing::Test {
 protected:
  void SetUp() override {
    // Isolate both CommandLine and FieldTrialList per test case.
    scoped_feature_list_.InitWithEmptyFeatureAndFieldTrialLists();
  }

  base::test::ScopedCommandLine scoped_command_line_;
  base::test::ScopedFeatureList scoped_feature_list_;
};

TEST_F(AuxPerfFeaturesTest, RegistersWalModeAndCuratedFeatureParams) {
  auto feature_list = std::make_unique<base::FeatureList>();
  RegisterAuxPerformanceFeatures(feature_list.get());

  base::test::ScopedFeatureList installed;
  installed.InitWithFeatureList(std::move(feature_list));

  // PersistentCacheCollectionWalMode is its own feature, not a param on CodeCache.
  EXPECT_TRUE(base::FeatureList::IsEnabled(kUsePersistentCacheForCodeCacheForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kPersistentCacheCollectionWalModeForTest));
  EXPECT_TRUE(base::GetFieldTrialParamValueByFeature(
                  kUsePersistentCacheForCodeCacheForTest,
                  "PersistentCacheCollectionWalMode")
                  .empty());

  // IdbSqliteOnDiskRollout stays off (regresses IDB reads 3.3x-3.8x vs LevelDB);
  // DomStorage SQLite rollout keeps existing LevelDB stores untouched.
  EXPECT_FALSE(base::FeatureList::IsEnabled(kIdbSqliteOnDiskRolloutForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kDomStorageSqliteNewDatabasesForTest));
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(
                kDomStorageSqliteNewDatabasesForTest,
                "DomStorageSqliteNewDatabasesStage"),
            "UseSqliteForNewDatabases");

  // ProcessHtmlDataImmediately activates AllChunks params.
  EXPECT_TRUE(base::FeatureList::IsEnabled(kProcessHtmlDataImmediatelyForTest));
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(
                kProcessHtmlDataImmediatelyForTest, "first"),
            "true");
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(
                kProcessHtmlDataImmediatelyForTest, "main"),
            "true");
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(
                kProcessHtmlDataImmediatelyForTest, "rest"),
            "true");

  // MultipleSpareRPHs overrides count to 2; QUIC send buffer to 1 MB.
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(kMultipleSpareRPHsForTest,
                                                   "count"),
            "2");
  EXPECT_TRUE(base::FeatureList::IsEnabled(kQuicSocketSendBufferSizeForTest));
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(
                kQuicSocketSendBufferSizeForTest,
                "QuicSocketSendBufferSizeParam"),
            "1048576");

  // ThemeChangeOptimization stays off for Aux material/grain updates; ColorId CSS is on.
  EXPECT_FALSE(base::FeatureList::IsEnabled(kThemeChangeOptimizationForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kColorIdCssStyleSheetOptimizationForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kBoostClosingTabsForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kCADisplayLinkInGpuForTest));

  // Renderers follow upstream, except that search pages don't share one.
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kRemoveRendererProcessLimitForTest));
  EXPECT_FALSE(base::FeatureList::IsEnabled(kProcessPerSiteForDSEForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(
      kProcessPerSiteUpToMainFrameThresholdForTest));
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(
                kProcessPerSiteUpToMainFrameThresholdForTest,
                "ProcessPerSiteMainFrameThreshold"),
            "");
  // Nothing slows a page's animation frames.
  EXPECT_FALSE(base::FeatureList::IsEnabled(
      kThrottleRepeatedNoDamageFramesForTest));
  EXPECT_FALSE(base::FeatureList::IsEnabled(
      kSingleVideoFrameRateThrottlingForTest));
  EXPECT_FALSE(base::FeatureList::IsEnabled(
      kMainFrameProcessReuseAllowIPAndLocalhostForTest));

  EXPECT_TRUE(base::FeatureList::IsEnabled(
      kForwardMemoryPressureToBlinkIsolatesForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kKillSpareRenderOnMemoryPressureForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(
      kSpareRPHKeepOneAliveOnMemoryPressureForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kSkiaGraphiteUsePersistentCacheForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kSkiaGraphitePrecompilationForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kSkiaGraphiteSmallPathAtlasForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kWebUICodeCacheForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kPrecompileInlineScriptsForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kInlineScriptCacheForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kThreadedPreloadScannerForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kUseDnsHttpsSvcbAddressHintsForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kOptimisticDnsForQuicForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kOptimisticDnsForTcpForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kAsyncDnsQuicJobForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kQuicPreconnectInitialRttForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kBookmarkTriggerForPrefetchForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kPartitionAllocMemoryReclaimerForTest));
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(
                kPartitionAllocMemoryReclaimerForTest, "interval"),
            "8s");
  EXPECT_TRUE(base::FeatureList::IsEnabled(
      kPartitionAllocStraightenLargerSlotSpanFreeListsForTest));
  EXPECT_EQ(base::GetFieldTrialParamValueByFeature(
                kPartitionAllocStraightenLargerSlotSpanFreeListsForTest, "mode"),
            "only-when-unprovisioning");
  EXPECT_TRUE(base::FeatureList::IsEnabled(
      kPartitionAllocSortSmallerSlotSpanFreeListsForTest));
  EXPECT_FALSE(
      base::FeatureList::IsEnabled(kPartitionAllocSortActiveSlotSpansForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kMemoryConsumerForNGShapeCacheForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kLRUCacheMemoryConsumerForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kPrecomputeSiteInfoForTest));
}

TEST_F(AuxPerfFeaturesTest, EscapeHatchDisablesAllDefaults) {
  scoped_command_line_.GetProcessCommandLine()->AppendSwitch(
      "aux-disable-perf-defaults");

  auto feature_list = std::make_unique<base::FeatureList>();
  RegisterAuxPerformanceFeatures(feature_list.get());

  base::test::ScopedFeatureList installed;
  installed.InitWithFeatureList(std::move(feature_list));

  EXPECT_FALSE(
      base::FeatureList::IsEnabled(kPersistentCacheCollectionWalModeForTest));
  EXPECT_FALSE(
      base::FeatureList::IsEnabled(kDomStorageSqliteNewDatabasesForTest));
  EXPECT_FALSE(base::FeatureList::IsEnabled(kBoostClosingTabsForTest));
  // With defaults disabled, enabled-by-default features keep upstream state.
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kRemoveRendererProcessLimitForTest));
  EXPECT_TRUE(base::FeatureList::IsEnabled(kProcessPerSiteForDSEForTest));
  EXPECT_FALSE(base::FeatureList::IsEnabled(kLRUCacheMemoryConsumerForTest));
}

TEST_F(AuxPerfFeaturesTest, CommandLineOverridesTakePrecedence) {
  scoped_command_line_.GetProcessCommandLine()->AppendSwitchASCII(
      switches::kEnableFeatures, "ProcessPerSiteForDSE");
  scoped_command_line_.GetProcessCommandLine()->AppendSwitchASCII(
      switches::kDisableFeatures, "BoostClosingTabs,CADisplayLinkInGpu");

  auto feature_list = std::make_unique<base::FeatureList>();
  feature_list->InitFromCommandLine("ProcessPerSiteForDSE",
                                    "BoostClosingTabs,CADisplayLinkInGpu");
  RegisterAuxPerformanceFeatures(feature_list.get());

  base::test::ScopedFeatureList installed;
  installed.InitWithFeatureList(std::move(feature_list));

  EXPECT_TRUE(base::FeatureList::IsEnabled(kProcessPerSiteForDSEForTest));
  EXPECT_FALSE(base::FeatureList::IsEnabled(kBoostClosingTabsForTest));
  EXPECT_FALSE(base::FeatureList::IsEnabled(kCADisplayLinkInGpuForTest));
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(kPersistentCacheCollectionWalModeForTest));
}

}  // namespace
}  // namespace aux
