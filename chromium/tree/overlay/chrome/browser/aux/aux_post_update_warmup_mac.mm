// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_post_update_warmup.h"

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <memory>
#include <string>
#include <vector>

#include "base/apple/bundle_locations.h"
#include "base/feature_list.h"
#include "base/files/file_path.h"
#include "base/files/scoped_file.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/no_destructor.h"
#include "base/posix/eintr_wrapper.h"
#include "base/supports_user_data.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "build/build_config.h"
#include "chrome/browser/aux/ntp_prerender_service.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "components/prefs/pref_service.h"
#include "components/version_info/version_info.h"
#include "content/public/browser/browser_thread.h"

namespace aux {
namespace {

constexpr int32_t kMaxAdviseChunkBytes = 32 * 1024 * 1024;
constexpr base::TimeDelta kWarmupKeepAliveDuration = base::Seconds(5);

struct PostUpdateWarmupState {
  bool evaluated = false;
  bool should_warmup = false;
  bool prefetch_started = false;
  bool profile_warmup_started = false;
  std::string current_build;
};

PostUpdateWarmupState& GetState() {
  static base::NoDestructor<PostUpdateWarmupState> state;
  return *state;
}

std::string CurrentAuxBuildVersion() {
  // Read Aux's own bundle version (e.g. "1.0.0-776", matching
  // AuxNativeCliFrontend.mm) so manual DMG upgrades between Aux builds on the
  // same Chromium milestone are always detected.
  NSDictionary* info = NSBundle.mainBundle.infoDictionary;
  NSString* short_version = info[@"CFBundleShortVersionString"];
  NSString* bundle_version = info[@"CFBundleVersion"];
  if ([short_version isKindOfClass:NSString.class] && short_version.length > 0 &&
      [bundle_version isKindOfClass:NSString.class] &&
      bundle_version.length > 0) {
    return std::string(short_version.UTF8String) + "-" +
           bundle_version.UTF8String;
  }
  if ([bundle_version isKindOfClass:NSString.class] &&
      bundle_version.length > 0) {
    return std::string(bundle_version.UTF8String);
  }
  return std::string(version_info::GetVersionNumber());
}

void AdviseRegularFile(const base::FilePath& path) {
  if (path.empty()) {
    return;
  }
  base::ScopedFD fd(
      HANDLE_EINTR(open(path.value().c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC)));
  if (!fd.is_valid()) {
    return;
  }
  struct stat st {};
  if (fstat(fd.get(), &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0) {
    return;
  }
  const int64_t total = static_cast<int64_t>(st.st_size);
  for (int64_t offset = 0; offset < total; offset += kMaxAdviseChunkBytes) {
    radvisory advise{};
    advise.ra_offset = offset;
    advise.ra_count = static_cast<int32_t>(
        std::min<int64_t>(kMaxAdviseChunkBytes, total - offset));
    if (fcntl(fd.get(), F_RDADVISE, &advise) != 0) {
      break;
    }
  }
}

void PrefetchBundleAssets(std::vector<base::FilePath> paths) {
  for (const base::FilePath& path : paths) {
    AdviseRegularFile(path);
  }
}

const void* const kWarmupHolderKey = &kWarmupHolderKey;

class ProfileWarmupHolder final : public base::SupportsUserData::Data {
 public:
  ProfileWarmupHolder(Profile* profile, std::string current_build)
      : current_build_(std::move(current_build)),
        keep_alive_(profile, ProfileKeepAliveOrigin::kAuxShellWarmup) {
    // Release automatically after a bounded window or earlier if the profile
    // shuts down (supports_user_data teardown), strictly obeying D3 & D7.
    timer_.Start(FROM_HERE, kWarmupKeepAliveDuration,
                 base::BindOnce(&ProfileWarmupHolder::Finish,
                                base::Unretained(this), profile));
  }
  ~ProfileWarmupHolder() override = default;

 private:
  void Finish(Profile* profile) {
    if (g_browser_process && !g_browser_process->IsShuttingDown()) {
      if (PrefService* local_state = g_browser_process->local_state()) {
        local_state->SetBoolean(kAuxPostUpdateWarmupPendingPref, false);
        local_state->SetString(kAuxLastWarmedBuildPref, current_build_);
      }
    }
    if (profile) {
      profile->RemoveUserData(kWarmupHolderKey);
    }
  }

  std::string current_build_;
  ScopedProfileKeepAlive keep_alive_;
  base::OneShotTimer timer_;
};

}  // namespace

void OnLocalStateReadyForPostUpdateWarmup(PrefService* local_state) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto& state = GetState();
  if (state.evaluated || !local_state ||
      !base::FeatureList::IsEnabled(kAuxPostUpdateWarmup)) {
    return;
  }
  state.evaluated = true;
  state.current_build = CurrentAuxBuildVersion();
  const bool pending =
      local_state->GetBoolean(kAuxPostUpdateWarmupPendingPref);
  const std::string last_build =
      local_state->GetString(kAuxLastWarmedBuildPref);

  state.should_warmup =
      ShouldRunPostUpdateWarmup(pending, last_build, state.current_build);

  // On a fresh home with no recorded build yet, stamp the current build now so
  // the *next* upgrade is detected cleanly even if installed via manual DMG.
  if (!state.should_warmup && last_build.empty() &&
      !state.current_build.empty()) {
    local_state->SetString(kAuxLastWarmedBuildPref, state.current_build);
  }
}

void MaybeStartPostUpdateBundlePrefetch() {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto& state = GetState();
  if (!state.should_warmup || state.prefetch_started) {
    return;
  }
  state.prefetch_started = true;

  const base::FilePath framework = base::apple::FrameworkBundlePath();
  const base::FilePath outer = base::apple::OuterBundlePath();
  if (framework.empty()) {
    return;
  }

  const base::FilePath resources = framework.AppendASCII("Resources");
  std::vector<base::FilePath> targets = {
      framework.AppendASCII("Aux Framework"),
#if defined(ARCH_CPU_ARM64)
      resources.AppendASCII("v8_context_snapshot.arm64.bin"),
      resources.AppendASCII("webui_code_cache.arm64.pak"),
#else
      resources.AppendASCII("v8_context_snapshot.bin"),
#endif
      resources.AppendASCII("icudtl.dat"),
      resources.AppendASCII("resources.pak"),
      resources.AppendASCII("chrome_100_percent.pak"),
      resources.AppendASCII("chrome_200_percent.pak"),
  };
  if (!outer.empty()) {
    targets.push_back(outer.AppendASCII("Contents")
                          .AppendASCII("Resources")
                          .AppendASCII("aux")
                          .AppendASCII("apps")
                          .AppendASCII("daemon")
                          .AppendASCII("Aux Daemon.app")
                          .AppendASCII("Contents")
                          .AppendASCII("MacOS")
                          .AppendASCII("aux-daemon"));
  }

  base::ThreadPool::PostTask(
      FROM_HERE,
      {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
       base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN},
      base::BindOnce(&PrefetchBundleAssets, std::move(targets)));
}

void MaybeStartPostUpdateProfileWarmup(Profile* profile) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto& state = GetState();
  if (!state.should_warmup || state.profile_warmup_started || !profile ||
      !profile->IsRegularProfile() || profile->IsOffTheRecord() ||
      profile->ShutdownStarted()) {
    return;
  }
  state.profile_warmup_started = true;

  // Kick NTP/extension UI warm-up (primes extension V8 CodeCache for the new
  // build) and hold kAuxShellWarmup for a short bounded window while caches
  // settle.
  aux::SetNtpPrerenderEnabled(profile, true);
  profile->SetUserData(
      kWarmupHolderKey,
      std::make_unique<ProfileWarmupHolder>(profile, state.current_build));
}

}  // namespace aux
