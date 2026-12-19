// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_perf_features.h"

#include <initializer_list>
#include <map>
#include <set>
#include <string>
#include <string_view>

#include "base/base_switches.h"
#include "base/command_line.h"
#include "base/feature_list.h"
#include "base/metrics/field_trial.h"
#include "base/metrics/field_trial_params.h"
#include "base/strings/string_split.h"

namespace aux {
namespace {

constexpr char kDisablePerfDefaultsSwitch[] = "aux-disable-perf-defaults";

struct Param {
  const char* key;
  const char* value;
};

struct PerfStudy {
  const char* trial_name;
  const char* feature_name;
  std::initializer_list<Param> params;
  bool enable = true;
};

// Collects feature names explicitly mentioned in --enable-features or
// --disable-features so caller command-line flags always take precedence.
std::set<std::string> ParseCommandLineFeatureNames(
    const base::CommandLine& cmd) {
  std::set<std::string> names;
  for (const char* sw :
       {switches::kEnableFeatures, switches::kDisableFeatures}) {
    const std::string raw = cmd.GetSwitchValueASCII(sw);
    for (std::string_view token : base::SplitStringPiece(
             raw, ",", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
      const size_t cut = token.find_first_of(":<");
      names.emplace(token.substr(0, cut));
    }
  }
  return names;
}

}  // namespace

void RegisterAuxPerformanceFeatures(base::FeatureList* feature_list) {
  if (!feature_list) {
    return;
  }
  const auto& cmd = *base::CommandLine::ForCurrentProcess();
  if (cmd.HasSwitch(kDisablePerfDefaultsSwitch)) {
    return;
  }

  const std::set<std::string> cli_features = ParseCommandLineFeatureNames(cmd);

  static constexpr PerfStudy kStudies[] = {
      // Graphics, Skia Graphite, DisplayLink, & Canvas (MotionMark, Canvas, GPU).
      {"AuxPerfEnableDrDc", "EnableDrDc", {}},
      {"AuxPerfGraphiteThreadSafe", "GraphiteContextIsThreadSafe", {}},
      {"AuxPerfGraphiteSmallPathAtlas",
       "SkiaGraphiteSmallPathAtlas",
       {{"min_path_size_for_msaa", "32"}}},
      {"AuxPerfGraphiteDrawListLayer", "SkiaGraphiteDrawListLayer", {}},
      {"AuxPerfPath2DPaintCache", "Path2DPaintCache", {}},
      {"AuxPerfGraphitePersistentCache", "SkiaGraphiteUsePersistentCache", {}},
      {"AuxPerfGpuPersistentCacheMeta",
       "GpuPersistentCacheMetadata",
       {{"preload_count", "50"}}},
      {"AuxPerfGraphitePrecompile", "SkiaGraphitePrecompilation", {}},
      {"AuxPerfGraphiteF16", "SkiaGraphiteF16", {}},
      {"AuxPerfGpuPersistentCacheAsyncInit",
       "GpuPersistentCacheAsyncInitialize",
       {}},
      {"AuxPerfSpeculativeImageDecodes", "SpeculativeImageDecodes", {}},
      {"AuxPerfPreventDuplicateImageDecodes", "PreventDuplicateImageDecodes", {}},
      {"AuxPerfCADisplayLinkInGpu", "CADisplayLinkInGpu", {}},
      {"AuxPerfCanvas2dDeferredFlush", "Canvas2dDeferredFlush", {}},
      {"AuxPerfThrottleNoDamageFrames",
       "ThrottleRepeatedNoDamageFrames",
       {{"repeated_no_damage_frame_throttling_threshold1", "360"},
        {"repeated_no_damage_frame_throttling_threshold2", "60"}}},
      {"AuxPerfSingleVideoFrameRateThrottle",
       "SingleVideoFrameRateThrottling",
       {}},

      // V8, Blink, Fonts, & WebUI execution throughput (Speedometer 3, JetStream 3).
      // V8Flag_sqrt_allocation_limits (80/80/20/1.1/4.0) graduated to default-ON
      // in Chromium 159.
      {"AuxPerfV8Turbolev", "V8Flag_turbolev", {}},
      {"AuxPerfV8PolymorphicMaps", "V8MaxValidPolymorphicMapCount", {}},
      {"AuxPerfCacheGurlScheme", "CacheGurlSchemeIsHttpOrHttpsResult", {}},
      {"AuxPerfPersistentCodeCache", "UsePersistentCacheForCodeCache", {}},
      {"AuxPerfPersistentCacheWalMode", "PersistentCacheCollectionWalMode", {}},
      {"AuxPerfStreamlineRendererInit", "StreamlineRendererInit", {}},
      {"AuxPerfProcessHtmlImmediately",
       "ProcessHtmlDataImmediately",
       {{"first", "true"}, {"main", "true"}, {"rest", "true"}}},
      {"AuxPerfBase64SimdEncode", "Base64SimdBase64Encode", {}},
      {"AuxPerfHarfBuzzZeroCopyFont", "HarfBuzzZeroCopyFontTable", {}},
      {"AuxPerfLazyBlinkTimezone", "LazyBlinkTimezoneInit", {}},
      {"AuxPerfLazyParseInlineStyles", "LazyParseInlineStyleSheets", {}},
      {"AuxPerfSkipInitialScrollbar", "SkipInitialForcedScrollbar", {}},
      {"AuxPerfWebUIBundledCodeCache", "WebUIBundledCodeCache", {}},
      {"AuxPerfWebUICodeCache", "WebUICodeCache", {}},
      {"AuxPerfPrecompileInlineScripts", "PrecompileInlineScripts", {}},
      {"AuxPerfInlineScriptCache", "InlineScriptCache", {}},
      {"AuxPerfThreadedPreloadScanner", "ThreadedPreloadScanner", {}},
      // ThemeChangeOptimization is intentionally omitted: Aux's theme editor
      // updates material/grain without mutating ColorProviderKey when
      // accent/background/tint/style are unset.
      {"AuxPerfColorIdCssOpt", "ColorIdCssStyleSheetOptimization", {}},

      // Startup, tab lifecycle, & navigation latency.
      // ImprovedStartupBestEffortDelay (with StartupDelayIncludesSessionRestore
      // = true) graduated to default-ON in Chromium 159.
      {"AuxPerfAsyncThreadPoolInit", "AsyncThreadPoolInit", {}},
      {"AuxPerfDeferLayoutStartup", "DeferLayoutDuringBrowserStartup", {}},
      {"AuxPerfDeferHistoryInit", "DeferHistoryBackendInit", {}},
      {"AuxPerfDeferSessionScavenge",
       "DeferSessionStorageScavengingOnStartup",
       {}},
      {"AuxPerfDeferSpellcheck", "DeferSpellcheckInitialization", {}},
      {"AuxPerfLazyKeyedServices", "LazyKeyedServiceInstantiation", {}},
      {"AuxPerfOmniboxPopupDefer", "OmniboxWebUIPopupDeferCreation", {}},
      {"AuxPerfSendGpuChannelEarly", "SendGPUChannelEarly", {}},
      {"AuxPerfPrioritizeResizeStartup",
       "PrioritizeResizeTaskRunnerOnStartup",
       {}},
      {"AuxPerfNonBlockingNetContext", "CreateNetworkContextNonBlocking", {}},
      {"AuxPerfDeferredDownloadHistory", "DeferredDownloadHistoryLoading", {}},
      {"AuxPerfPrioritizeMainFrameNav",
       "PrioritizeMainFrameNavigationNetworkResponse",
       {}},
      {"AuxPerfPreconnectDirect", "PreconnectManagerDirectFastPath", {}},
      {"AuxPerfEarlyCookiePreconnect", "EarlyCookieLoadOnPreconnect", {}},
      {"AuxPerfEarlyCookieStoreInit",
       "SQLitePersistentCookieStoreEarlyInit",
       {{"check_disk", "true"}}},
      {"AuxPerfHttpCacheEarlyInit",
       "HttpCacheInitializeDiskCacheBackendEarly",
       {}},
      {"AuxPerfReduceMojoFactoryCloning",
       "ReduceMojoURLLoaderFactoryCloning",
       {{"UseLazyURLLoaderFactoryForSubresourceProxying", "true"},
        {"UseLazyURLLoaderFactoryForServiceWorkerFallback", "true"}}},
      {"AuxPerfWarmRenderer", "PreferWarmRendererProcess", {}},
      {"AuxPerfPrecomputeSiteInfo", "PrecomputeSiteInfo", {}},
      {"AuxPerfMultipleSpareRPHs", "MultipleSpareRPHs", {{"count", "2"}}},
      {"AuxPerfKillSpareOnPressure", "KillSpareRenderOnMemoryPressure", {}},
      {"AuxPerfKeepOneSpareOnPressure",
       "SpareRPHKeepOneAliveOnMemoryPressure",
       {}},
      {"AuxPerfSpareCriticalPressure",
       "SpareRPHUseCriticalMemoryPressure",
       {}},
      {"AuxPerfBoostClosingTabs", "BoostClosingTabs", {}},
      {"AuxPerfTransientKeepAlive", "TransientKeepAlivePolicy", {}},

      // Storage, history, & network throughput (existing LevelDB stores kept intact).
      // IdbSqliteOnDiskRollout is intentionally omitted: Chromium 158's SQLite
      // IndexedDB backend regresses batch-get and index-cursor reads 3.3x-3.8x
      // vs LevelDB on macOS.
      {"AuxPerfDomStorageSqliteNew",
       "DomStorageSqliteNewDatabases",
       {{"DomStorageSqliteNewDatabasesStage", "UseSqliteForNewDatabases"}}},
      {"AuxPerfIdbConnDedup", "IndexedDBConnectionDeduplication", {}},
      {"AuxPerfHistoryDbWal", "HistoryDatabaseWriteAheadLogging", {}},
      {"AuxPerfHistoryQueryBatched", "HistoryQueryBatchedLookups", {}},
      {"AuxPerfQuicSendBuffer",
       "QuicSocketSendBufferSize",
       {{"QuicSocketSendBufferSizeParam", "1048576"}}},
      {"AuxPerfDnsHttpsSvcbAddressHints", "UseDnsHttpsSvcbAddressHints", {}},
      {"AuxPerfQuicPreconnectInitialRtt", "QuicPreconnectInitialRtt", {}},
      {"AuxPerfBookmarkTriggerForPrefetch", "BookmarkTriggerForPrefetch", {}},
      {"AuxPerfAsyncDnsQuicJob",
       "AsyncDnsQuicJob",
       {{"AsyncDnsQuicJobFastFail", "true"}}},
      {"AuxPerfOptimisticDnsTcp",
       "OptimisticDnsForTcp",
       {{"use_stale_connectors", "true"}}},
      {"AuxPerfIntermediateDns", "EnableIntermediateDnsResults", {}},
      {"AuxPerfIpv6FallbackTime",
       "AdjustIPv6FallbackTime",
       {{"fallback_time", "100ms"}}},
      {"AuxPerfIpv6FallbackRtt",
       "IPv6FallbackBasedOnRTT",
       {{"IPv6FallbackRTTMultiplier", "1.1"},
        {"IPv6FallbackMin", "50ms"},
        {"IPv6FallbackMax", "1500ms"}}},
      {"AuxPerfOptimisticDnsQuic", "OptimisticDnsForQuic", {}},
      {"AuxPerfQuicSlowTimerDelay",
       "AdjustQuicSlowTimerDelay",
       {{"QuicSlowTimerDelay", "100ms"}}},
      {"AuxPerfQuicSlowTimerRtt",
       "QuicSlowTimerBasedOnRTT",
       {{"QuicSlowTimerRTTMultiplier", "1.5"},
        {"QuicSlowTimerMin", "50ms"},
        {"QuicSlowTimerMax", "1500ms"}}},

      // Memory reduction for hidden windows, GPU buffers, and idle V8 heaps.
      {"AuxPerfVizBufferDiscard", "VizBufferQueueDiscardOnVisibilityChange", {}},
      {"AuxPerfMacWindowOcclusion",
       "NotifyCompositorOfWindowOcclusionOnMacOs",
       {}},
      {"AuxPerfMacWindowVisibility",
       "NotifyCompositorOfWindowVisibilityOnMacOs",
       {}},
      {"AuxPerfMacSpaceVisibility",
       "NotifyCompositorOfSpaceVisibilityOnMacOs",
       {}},
      {"AuxPerfDetectSpaceOcclusion", "DetectSpaceChangeViaOcclusion", {}},
      {"AuxPerfAnglePurgeablePool", "ANGLEPurgeableBufferPool", {}},
      {"AuxPerfAngleTrimIdle", "ANGLETrimMemoryOnIdle", {}},
      {"AuxPerfWebGLDiscardBack", "WebGLDiscardBackBuffer", {}},
      {"AuxPerfWebGLDeleteBg", "WebGLDeleteBuffersInBackground", {}},
      {"AuxPerfOffscreenCanvasVis", "OffscreenCanvasPropagateVisibility", {}},
      {"AuxPerfV8MemoryReducer", "V8Flag_memory_reducer_limit_based", {}},
      {"AuxPerfV8FreezeFinalize",
       "V8Flag_freeze_forces_marking_finalization",
       {}},
      {"AuxPerfForwardPressureToBlink",
       "ForwardMemoryPressureToBlinkIsolates",
       {}},

      // Renderer process scaling & site-isolated same-site reuse (keeps strict
      // Site Isolation intact and MainFrameProcessReuseAllowIPAndLocalhost OFF
      // for DevTools localhost isolation).
      {"AuxPerfRestoreRendererProcessLimit",
       "RemoveRendererProcessLimit",
       {},
       /*enable=*/false},
      {"AuxPerfProcessPerSiteGeneral",
       "ProcessPerSiteForDSE",
       {},
       /*enable=*/false},
      {"AuxPerfProcessPerSiteThreshold",
       "ProcessPerSiteUpToMainFrameThreshold",
       {{"ProcessPerSiteMainFrameThreshold", "4"}}},

      // PartitionAlloc memory reclaimer & Blink/base memory consumers (exact
      // Chromium 159 macOS fieldtrial_testing_config defaults).
      {"AuxPerfPaMemoryReclaimer",
       "PartitionAllocMemoryReclaimer",
       {{"interval", "8s"}}},
      {"AuxPerfPaStraightenFreeLists",
       "PartitionAllocStraightenLargerSlotSpanFreeLists",
       {{"mode", "only-when-unprovisioning"}}},
      {"AuxPerfPaSortSmallerFreeLists",
       "PartitionAllocSortSmallerSlotSpanFreeLists",
       {}},
      {"AuxPerfPaDisableSortActiveSpans",
       "PartitionAllocSortActiveSlotSpans",
       {},
       /*enable=*/false},
      {"AuxPerfMemoryConsumerNGShapeCache",
       "MemoryConsumerForNGShapeCache",
       {}},
      {"AuxPerfLRUCacheMemoryConsumer", "LRUCacheMemoryConsumer", {}},
  };

  for (const auto& study : kStudies) {
    if (cli_features.contains(study.feature_name) ||
        feature_list->HasAssociatedFieldTrialByFeatureName(
            study.feature_name)) {
      continue;
    }
    const char* group_name = study.enable ? "Enabled" : "Disabled";
    base::FieldTrial* trial =
        base::FieldTrialList::CreateFieldTrial(study.trial_name, group_name);
    if (!trial) {
      continue;
    }
    if (!std::empty(study.params)) {
      base::FieldTrialParams param_map;
      for (const auto& p : study.params) {
        param_map.emplace(p.key, p.value);
      }
      base::AssociateFieldTrialParams(study.trial_name, group_name, param_map);
    }
    feature_list->RegisterFieldTrialOverride(
        study.feature_name,
        study.enable ? base::FeatureList::OVERRIDE_ENABLE_FEATURE
                     : base::FeatureList::OVERRIDE_DISABLE_FEATURE,
        trial);
  }
}

}  // namespace aux
