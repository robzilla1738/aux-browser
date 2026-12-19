// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_AUX_PERF_FEATURES_H_
#define CHROME_BROWSER_AUX_AUX_PERF_FEATURES_H_

namespace base {
class FeatureList;
}

namespace aux {

// Registers Aux's curated Chromium 159 macOS/Apple Silicon performance feature
// baseline. Because official Aux builds ship with
// disable_fieldtrial_testing_config=true and no Finch seed, high-impact
// graphics, V8, startup, and memory optimizations that Chrome enables via
// Finch would otherwise remain disabled by default.
//
// Respects explicit --enable-features / --disable-features command-line flags,
// about:flags overrides, and the --aux-disable-perf-defaults escape hatch.
void RegisterAuxPerformanceFeatures(base::FeatureList* feature_list);

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_PERF_FEATURES_H_
