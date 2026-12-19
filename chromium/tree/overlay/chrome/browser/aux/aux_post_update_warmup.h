// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_AUX_AUX_POST_UPDATE_WARMUP_H_
#define CHROME_BROWSER_AUX_AUX_POST_UPDATE_WARMUP_H_

#include <string>
#include <string_view>

#include "base/feature_list.h"

class PrefRegistrySimple;
class PrefService;
class Profile;

namespace aux {

// O4 post-update warm-up (strictly obeying D3, D6, and D7):
// - Never installs a resident login item (D3).
// - Never moves or weakens Sparkle/daemon signature checks (D6).
// - Never keeps the browser or daemon alive past quit (D7).
//
// On the first launch after a Sparkle relaunch or manual app update:
// 1. Issues off-main-thread advisory F_RDADVISE page-ins for hot read-only
//    bundle assets (framework, V8 snapshot, ICU, resource paks, daemon binary)
//    so macOS populates the Unified Buffer Cache in parallel with startup.
// 2. Holds a short, bounded ProfileKeepAliveOrigin::kAuxShellWarmup while the
//    initial profile's NTP/extension V8 code cache and GPU pipeline caches
//    settle, releasing immediately on timeout or browser shutdown.
BASE_DECLARE_FEATURE(kAuxPostUpdateWarmup);

inline constexpr char kAuxPostUpdateWarmupPendingPref[] =
    "aux.update.pending_post_update_warmup";
inline constexpr char kAuxLastWarmedBuildPref[] =
    "aux.update.last_warmed_build";

void RegisterPostUpdateWarmupLocalStatePrefs(PrefRegistrySimple* registry);

// Pure decision helper (unit-tested).
bool ShouldRunPostUpdateWarmup(bool pending_flag,
                               std::string_view last_warmed_build,
                               std::string_view current_build);

// Marks that Sparkle is about to relaunch into an updated bundle.
void MarkPostUpdateWarmupPending(PrefService* local_state);

// Evaluates Local State once at startup to determine whether this launch is
// the first launch after an update.
void OnLocalStateReadyForPostUpdateWarmup(PrefService* local_state);

// Kicks off background advisory bundle page-in (after ThreadPool exists).
void MaybeStartPostUpdateBundlePrefetch();

// Runs bounded post-profile warm-up for the initial regular profile using
// ProfileKeepAliveOrigin::kAuxShellWarmup and records completion in Local State.
void MaybeStartPostUpdateProfileWarmup(Profile* profile);

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_POST_UPDATE_WARMUP_H_
