// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_speculation_service.h"

#include <memory>

#include "base/feature_list.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/aux_speculation_policy.h"
#include "chrome/browser/browser_features.h"
#include "chrome/browser/predictors/loading_predictor.h"
#include "chrome/browser/predictors/loading_predictor_factory.h"
#include "chrome/browser/preloading/bookmarkbar_preload/bookmarkbar_preload_pipeline_manager.h"
#include "chrome/browser/preloading/chrome_preloading.h"
#include "chrome/browser/preloading/preloading_prefs.h"
#include "chrome/browser/preloading/prerender/prerender_manager.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/search_engines/template_url_service_factory.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "components/google/core/common/google_util.h"
#include "components/search_engines/template_url_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/preloading.h"
#include "content/public/browser/preloading_data.h"
#include "content/public/browser/prerender_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "net/base/network_anonymization_key.h"
#include "net/base/schemeful_site.h"
#include "services/network/public/cpp/constants.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux {
namespace {

const void* const kProfileSpeculationStateKey = &kProfileSpeculationStateKey;

bool IsEligibleProfile(Profile* profile) {
  if (!base::FeatureList::IsEnabled(kAuxSpeculation) || !profile ||
      !profile->IsRegularProfile() || profile->IsOffTheRecord() ||
      profile->ShutdownStarted()) {
    return false;
  }
  const PrefService* prefs = profile->GetPrefs();
  if (!prefs) {
    return false;
  }
  return prefetch::IsSomePreloadingEnabled(*prefs) ==
         content::PreloadingEligibility::kEligible;
}

bool IsSearchEngineUrl(Profile* profile, const GURL& url) {
  if (google_util::IsGoogleSearchUrl(url)) {
    return true;
  }
  auto* template_url_service =
      TemplateURLServiceFactory::GetForProfile(profile);
  return template_url_service &&
         template_url_service->IsSearchResultsPageFromDefaultSearchProvider(
             url);
}

content::WebContents* GetNonGhostActiveWebContents(
    BrowserWindowInterface* browser,
    Profile* expected_profile) {
  if (!browser || !expected_profile ||
      browser->GetProfile() != expected_profile) {
    return nullptr;
  }
  tabs::TabInterface* active_tab = browser->GetActiveTabInterface();
  content::WebContents* wc = active_tab ? active_tab->GetContents() : nullptr;
  if (!wc || wc->GetBrowserContext() != expected_profile ||
      wc->GetBrowserContext()->IsOffTheRecord() || aux::ghost::IsGhost(wc) ||
      !wc->GetPrimaryMainFrame()) {
    return nullptr;
  }
  return wc;
}

content::WebContents* FindActiveNonGhostWebContents(Profile* profile) {
  // Inspect ONLY the most-recently-active browser across all profiles.
  // Never skip an active Ghost/OTR tab to fall back to a background window.
  BrowserWindowInterface* active =
      GetLastActiveBrowserWindowInterfaceWithAnyProfile();
  return GetNonGhostActiveWebContents(active, profile);
}

class ProfileSpeculationState final : public base::SupportsUserData::Data {
 public:
  explicit ProfileSpeculationState(Profile* profile) : profile_(profile) {}
  ~ProfileSpeculationState() override = default;

  static ProfileSpeculationState* GetOrCreate(Profile* profile) {
    if (!profile) {
      return nullptr;
    }
    auto* existing = static_cast<ProfileSpeculationState*>(
        profile->GetUserData(kProfileSpeculationStateKey));
    if (existing) {
      return existing;
    }
    auto owned = std::make_unique<ProfileSpeculationState>(profile);
    auto* raw = owned.get();
    profile->SetUserData(kProfileSpeculationStateKey, std::move(owned));
    return raw;
  }

  static ProfileSpeculationState* GetIfExists(Profile* profile) {
    if (!profile) {
      return nullptr;
    }
    return static_cast<ProfileSpeculationState*>(
        profile->GetUserData(kProfileSpeculationStateKey));
  }

  void OnHoverEnter(BrowserWindowInterface* browser, const GURL& url) {
    if (!IsEligibleProfile(profile_) ||
        !GetNonGhostActiveWebContents(browser, profile_) ||
        !IsAuxPreconnectCandidateUrl(url) || IsSearchEngineUrl(profile_, url)) {
      return;
    }
    pending_hover_browser_ = browser->GetWeakPtr();
    pending_hover_url_ = url;
    hover_timer_.Start(
        FROM_HERE, kAuxHoverPreconnectDelay.Get(),
        base::BindOnce(&ProfileSpeculationState::RunHoverPreconnect,
                       base::Unretained(this)));
  }

  void OnHoverExit(const GURL& url) {
    if (pending_hover_url_ == url) {
      hover_timer_.Stop();
      pending_hover_browser_.reset();
      pending_hover_url_ = GURL();
    }
  }

  void IssuePreconnectNow(const GURL& url) {
    hover_timer_.Stop();
    pending_hover_browser_.reset();
    pending_hover_url_ = GURL();
    IssuePreconnect(url);
  }

  void OnOmniboxTopHit(const GURL& url) {
    if (!IsEligibleProfile(profile_) ||
        !FindActiveNonGhostWebContents(profile_) ||
        !IsAuxPreconnectCandidateUrl(url) || IsSearchEngineUrl(profile_, url)) {
      CancelOmnibox();
      return;
    }
    if (pending_omnibox_url_ == url && omnibox_timer_.IsRunning()) {
      return;
    }
    pending_omnibox_url_ = url;
    omnibox_timer_.Start(
        FROM_HERE, kAuxOmniboxSpeculateDelay.Get(),
        base::BindOnce(&ProfileSpeculationState::RunOmniboxSpeculation,
                       base::Unretained(this)));
  }

  void CancelOmnibox() {
    omnibox_timer_.Stop();
    pending_omnibox_url_ = GURL();
  }

 private:
  void RunHoverPreconnect() {
    const GURL url = std::exchange(pending_hover_url_, GURL());
    BrowserWindowInterface* browser = pending_hover_browser_.get();
    pending_hover_browser_.reset();
    if (!IsEligibleProfile(profile_) ||
        !GetNonGhostActiveWebContents(browser, profile_) ||
        !IsAuxPreconnectCandidateUrl(url) || IsSearchEngineUrl(profile_, url)) {
      return;
    }
    IssuePreconnect(url);
  }

  void RunOmniboxSpeculation() {
    const GURL url = std::exchange(pending_omnibox_url_, GURL());
    if (!IsEligibleProfile(profile_) || !IsAuxPreconnectCandidateUrl(url) ||
        IsSearchEngineUrl(profile_, url)) {
      return;
    }
    // Re-check active tab BEFORE any network activity so typing in the address
    // bar on a Ghost tab never leaks DNS/TCP/TLS or prerender to the regular
    // profile.
    content::WebContents* wc = FindActiveNonGhostWebContents(profile_);
    if (!wc) {
      return;
    }
    IssuePreconnect(url);

    if (!IsAuxPrerenderCandidateUrl(url) || wc->GetLastCommittedURL() == url) {
      return;
    }
    auto* preloading_data =
        content::PreloadingData::GetOrCreateForWebContents(wc);
    content::PreloadingAttempt* attempt = preloading_data->AddPreloadingAttempt(
        chrome_preloading_predictor::kOmniboxDirectURLInput,
        content::PreloadingType::kPrerender,
        content::PreloadingData::GetSameURLMatcher(url),
        wc->GetPrimaryMainFrame()->GetPageUkmSourceId());
    PrerenderManager::CreateForWebContents(wc);
    if (auto* prerender_manager = PrerenderManager::FromWebContents(wc)) {
      prerender_manager->StartPrerenderDirectUrlInput(url, *attempt);
    }
  }

  void IssuePreconnect(const GURL& url) {
    if (!IsEligibleProfile(profile_) || !IsAuxPreconnectCandidateUrl(url)) {
      return;
    }
    const url::Origin origin = url::Origin::Create(url);
    if (!cooldown_tracker_.TryConsume(origin, base::TimeTicks::Now(),
                                      kAuxPreconnectCooldown.Get())) {
      return;
    }
    auto* predictor =
        predictors::LoadingPredictorFactory::GetForProfile(profile_);
    if (!predictor) {
      return;
    }
    const net::NetworkAnonymizationKey nak =
        net::NetworkAnonymizationKey::CreateSameSite(net::SchemefulSite(url));
    predictor->PreconnectURLIfAllowed(
        url, /*allow_credentials=*/true, nak,
        network::GetNoOpNetworkRestrictionsId());
  }

  raw_ptr<Profile> profile_;
  AuxPreconnectCooldownTracker cooldown_tracker_;
  base::OneShotTimer hover_timer_;
  base::WeakPtr<BrowserWindowInterface> pending_hover_browser_;
  GURL pending_hover_url_;
  base::OneShotTimer omnibox_timer_;
  GURL pending_omnibox_url_;
};

}  // namespace

// static
void AuxSpeculationService::OnSidebarHoverEnter(BrowserWindowInterface* browser,
                                                const GURL& url) {
  if (!browser) {
    return;
  }
  Profile* profile = browser->GetProfile();
  if (!IsEligibleProfile(profile) ||
      !GetNonGhostActiveWebContents(browser, profile)) {
    return;
  }
  if (auto* state = ProfileSpeculationState::GetOrCreate(profile)) {
    state->OnHoverEnter(browser, url);
  }
}

// static
void AuxSpeculationService::OnSidebarHoverExit(BrowserWindowInterface* browser,
                                               const GURL& url) {
  if (!browser) {
    return;
  }
  if (auto* state = ProfileSpeculationState::GetIfExists(browser->GetProfile())) {
    state->OnHoverExit(url);
  }
}

// static
void AuxSpeculationService::OnBookmarkPointerDown(
    BrowserWindowInterface* browser,
    const GURL& url) {
  if (!browser) {
    return;
  }
  Profile* profile = browser->GetProfile();
  if (!IsEligibleProfile(profile) || !IsAuxPreconnectCandidateUrl(url) ||
      IsSearchEngineUrl(profile, url)) {
    return;
  }
  // Suppress BOTH preconnect and prerender when the active tab is Ghost or OTR.
  content::WebContents* wc = GetNonGhostActiveWebContents(browser, profile);
  if (!wc) {
    return;
  }
  if (auto* state = ProfileSpeculationState::GetOrCreate(profile)) {
    state->IssuePreconnectNow(url);
  }
  if (!IsAuxPrerenderCandidateUrl(url) || wc->GetLastCommittedURL() == url) {
    return;
  }
  tabs::TabInterface* active_tab = browser->GetActiveTabInterface();
  auto* pipeline =
      active_tab ? BookmarkBarPreloadPipelineManager::From(active_tab) : nullptr;
  if (!pipeline) {
    return;
  }
  if (base::FeatureList::IsEnabled(features::kBookmarkTriggerForPrefetch)) {
    pipeline->StartPrefetch(url);
  }
  pipeline->StartPrerender(url);
}

// static
void AuxSpeculationService::ResetBookmarkPrerender(
    BrowserWindowInterface* browser) {
  if (!browser) {
    return;
  }
  tabs::TabInterface* active_tab = browser->GetActiveTabInterface();
  if (!active_tab) {
    return;
  }
  if (auto* pipeline = BookmarkBarPreloadPipelineManager::From(active_tab)) {
    pipeline->ResetPrerender();
  }
}

// static
void AuxSpeculationService::OnOmniboxTopHit(Profile* profile, const GURL& url) {
  if (!IsEligibleProfile(profile)) {
    return;
  }
  if (auto* state = ProfileSpeculationState::GetOrCreate(profile)) {
    state->OnOmniboxTopHit(url);
  }
}

// static
void AuxSpeculationService::CancelOmniboxSpeculation(Profile* profile) {
  if (auto* state = ProfileSpeculationState::GetIfExists(profile)) {
    state->CancelOmnibox();
  }
}

}  // namespace aux
