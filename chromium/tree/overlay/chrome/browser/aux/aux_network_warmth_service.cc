// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_network_warmth.h"

#include <algorithm>
#include <memory>
#include <string>
#include <vector>

#include "base/feature_list.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/memory/raw_ptr.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "chrome/browser/predictors/loading_predictor.h"
#include "chrome/browser/predictors/loading_predictor_factory.h"
#include "chrome/browser/preloading/preloading_prefs.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/browsing_data_filter_builder.h"
#include "content/public/browser/preloading.h"
#include "content/public/browser/web_contents.h"
#include "net/base/network_anonymization_key.h"
#include "net/base/schemeful_site.h"
#include "services/network/public/cpp/constants.h"
#include "url/gurl.h"

namespace aux {
namespace {

const void* const kProfileWarmthStateKey = &kProfileWarmthStateKey;
constexpr base::TimeDelta kRecordDebounceDelay = base::Seconds(5);

bool IsEligibleRegularProfile(Profile* profile) {
  return base::FeatureList::IsEnabled(kAuxNetworkWarmth) && profile &&
         profile->IsRegularProfile() && !profile->IsOffTheRecord() &&
         !profile->ShutdownStarted() && profile->GetPrefs() != nullptr;
}

size_t EffectiveMaxOrigins() {
  const int configured = kAuxNetworkWarmthMaxOrigins.Get();
  return configured > 0 ? static_cast<size_t>(std::min(configured, 16)) : 0u;
}

class ProfileWarmthState final : public base::SupportsUserData::Data {
 public:
  explicit ProfileWarmthState(Profile* profile) : profile_(profile) {}
  ~ProfileWarmthState() override = default;

  static ProfileWarmthState* GetOrCreate(Profile* profile) {
    if (!profile) {
      return nullptr;
    }
    auto* existing = static_cast<ProfileWarmthState*>(
        profile->GetUserData(kProfileWarmthStateKey));
    if (existing) {
      return existing;
    }
    auto owned = std::make_unique<ProfileWarmthState>(profile);
    auto* raw = owned.get();
    profile->SetUserData(kProfileWarmthStateKey, std::move(owned));
    return raw;
  }

  static ProfileWarmthState* GetIfExists(Profile* profile) {
    if (!profile) {
      return nullptr;
    }
    return static_cast<ProfileWarmthState*>(
        profile->GetUserData(kProfileWarmthStateKey));
  }

  void CancelScheduledRecord() { record_timer_.Stop(); }

  void ScheduleRecord() {
    if (!IsEligibleRegularProfile(profile_)) {
      return;
    }
    record_timer_.Start(
        FROM_HERE, kRecordDebounceDelay,
        base::BindOnce(&ProfileWarmthState::RecordNow, base::Unretained(this)));
  }

  void RecordNow() {
    record_timer_.Stop();
    if (!IsEligibleRegularProfile(profile_)) {
      return;
    }
    const size_t max_origins = EffectiveMaxOrigins();
    if (max_origins == 0) {
      return;
    }

    std::vector<GURL> active_urls;
    std::vector<GURL> pinned_urls;
    for (BrowserWindowInterface* browser : GetAllBrowserWindowInterfaces()) {
      if (!browser || browser->GetProfile() != profile_ ||
          browser->GetType() != BrowserWindowInterface::Type::TYPE_NORMAL) {
        continue;
      }
      TabStripModel* strip = browser->GetTabStripModel();
      if (!strip) {
        continue;
      }
      if (content::WebContents* active_wc = strip->GetActiveWebContents();
          active_wc && active_wc->GetBrowserContext() == profile_ &&
          !active_wc->GetBrowserContext()->IsOffTheRecord() &&
          !aux::ghost::IsGhost(active_wc)) {
        const GURL& url = active_wc->GetLastCommittedURL();
        if (url.is_valid()) {
          active_urls.push_back(url);
        }
      }
      const int count = strip->count();
      for (int i = 0; i < count; ++i) {
        if (!strip->IsTabPinned(i)) {
          continue;
        }
        content::WebContents* wc = strip->GetWebContentsAt(i);
        if (!wc || wc->GetBrowserContext() != profile_ ||
            wc->GetBrowserContext()->IsOffTheRecord() ||
            aux::ghost::IsGhost(wc)) {
          continue;
        }
        const GURL& url = wc->GetLastCommittedURL();
        if (url.is_valid()) {
          pinned_urls.push_back(url);
        }
      }
    }

    const std::vector<std::string> origins =
        CollectLaunchWarmthOrigins(active_urls, pinned_urls, max_origins);
    // Never overwrite a non-empty persisted origin list with [] during
    // multi-window close/Quit (e.g., Window A closes before an NTP/Ghost
    // Window B). Persisted origins are cleared strictly via Clear Browsing
    // Data or refreshed by live non-empty HTTP(S) tabs.
    if (origins.empty()) {
      return;
    }
    PrefService* prefs = profile_->GetPrefs();
    const base::ListValue& current =
        prefs->GetList(kAuxNetworkWarmthLaunchOriginsPref);
    bool unchanged = current.size() == origins.size();
    if (unchanged) {
      for (size_t i = 0; i < origins.size(); ++i) {
        const std::string* item = current[i].GetIfString();
        if (!item || *item != origins[i]) {
          unchanged = false;
          break;
        }
      }
    }
    if (unchanged) {
      return;
    }

    base::ListValue updated;
    for (const std::string& origin : origins) {
      updated.Append(origin);
    }
    prefs->SetList(kAuxNetworkWarmthLaunchOriginsPref, std::move(updated));
  }

  bool warmed_on_launch() const { return warmed_on_launch_; }
  void set_warmed_on_launch() { warmed_on_launch_ = true; }

 private:
  raw_ptr<Profile> profile_;
  base::OneShotTimer record_timer_;
  bool warmed_on_launch_ = false;
};

}  // namespace

// static
void AuxNetworkWarmthService::WarmOnLaunch(Profile* profile) {
  if (!IsEligibleRegularProfile(profile)) {
    return;
  }
  const PrefService* prefs = profile->GetPrefs();
  if (prefetch::IsSomePreloadingEnabled(*prefs) !=
      content::PreloadingEligibility::kEligible) {
    return;
  }
  auto* state = ProfileWarmthState::GetOrCreate(profile);
  if (!state || state->warmed_on_launch()) {
    return;
  }
  state->set_warmed_on_launch();

  const size_t max_origins = EffectiveMaxOrigins();
  if (max_origins == 0) {
    return;
  }

  std::vector<std::string> raw;
  const base::ListValue& stored =
      prefs->GetList(kAuxNetworkWarmthLaunchOriginsPref);
  raw.reserve(stored.size());
  for (const base::Value& value : stored) {
    if (const std::string* text = value.GetIfString()) {
      raw.push_back(*text);
    }
  }
  const std::vector<GURL> origins = ParseLaunchWarmthOrigins(raw, max_origins);
  if (origins.empty()) {
    return;
  }

  auto* predictor = predictors::LoadingPredictorFactory::GetForProfile(profile);
  if (!predictor) {
    return;
  }
  for (const GURL& origin_url : origins) {
    const net::NetworkAnonymizationKey nak =
        net::NetworkAnonymizationKey::CreateSameSite(
            net::SchemefulSite(origin_url));
    predictor->PreconnectURLIfAllowed(
        origin_url, /*allow_credentials=*/true, nak,
        network::GetNoOpNetworkRestrictionsId());
  }
}

// static
void AuxNetworkWarmthService::ScheduleRecordForProfile(Profile* profile) {
  if (!IsEligibleRegularProfile(profile)) {
    return;
  }
  if (auto* state = ProfileWarmthState::GetOrCreate(profile)) {
    state->ScheduleRecord();
  }
}

// static
void AuxNetworkWarmthService::RecordForProfile(Profile* profile) {
  if (!IsEligibleRegularProfile(profile)) {
    return;
  }
  if (auto* state = ProfileWarmthState::GetOrCreate(profile)) {
    state->RecordNow();
  }
}

// static
void AuxNetworkWarmthService::ClearBrowsingData(
    Profile* profile,
    content::BrowsingDataFilterBuilder* filter_builder) {
  if (!profile || !profile->IsRegularProfile() || profile->IsOffTheRecord() ||
      !profile->GetPrefs()) {
    return;
  }
  if (auto* state = ProfileWarmthState::GetIfExists(profile)) {
    state->CancelScheduledRecord();
  }
  PrefService* prefs = profile->GetPrefs();
  if (!filter_builder || filter_builder->MatchesAllOriginsAndDomains()) {
    prefs->ClearPref(kAuxNetworkWarmthLaunchOriginsPref);
    return;
  }
  std::vector<std::string> raw;
  const base::ListValue& current =
      prefs->GetList(kAuxNetworkWarmthLaunchOriginsPref);
  raw.reserve(current.size());
  for (const base::Value& value : current) {
    if (const std::string* text = value.GetIfString()) {
      raw.push_back(*text);
    }
  }
  if (raw.empty()) {
    return;
  }
  const std::vector<std::string> remaining =
      FilterLaunchWarmthOrigins(raw, filter_builder->BuildUrlFilter());
  if (remaining.empty()) {
    prefs->ClearPref(kAuxNetworkWarmthLaunchOriginsPref);
    return;
  }
  if (remaining.size() == current.size()) {
    return;
  }
  base::ListValue updated;
  for (const std::string& origin : remaining) {
    updated.Append(origin);
  }
  prefs->SetList(kAuxNetworkWarmthLaunchOriginsPref, std::move(updated));
}

}  // namespace aux
