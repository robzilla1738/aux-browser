// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_dark_pages.h"

#include <utility>
#include <vector>

#include "base/containers/flat_set.h"
#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "chrome/browser/chrome_content_browser_client_parts.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "components/content_settings/core/browser/content_settings_observer.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/common/content_settings.h"
#include "components/content_settings/core/common/content_settings_pattern.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "third_party/blink/public/common/web_preferences/web_preferences.h"
#include "ui/color/color_provider_key.h"
#include "url/gurl.h"

namespace aux::dark_pages {
namespace {

constexpr ContentSettingsType kType = ContentSettingsType::AUTO_DARK_WEB_CONTENT;
// Distinct strings: zero-valued const keys share one address under -fmerge-all-constants.
const char kProfileWatcherKey[] = "aux.dark_pages.profile_watcher";
const char kRegistrationKey[] = "aux.dark_pages.registration";

Profile* ProfileOf(content::WebContents& contents) {
  return Profile::FromBrowserContext(contents.GetBrowserContext());
}

// Only a person's own pages: the profile picker's system profile has no site
// settings to read or watch.
bool Eligible(content::WebContents& contents) {
  Profile* profile = ProfileOf(contents);
  return profile && !profile->IsSystemProfile() && !profile->IsGuestSession() &&
         HostContentSettingsMapFactory::GetForProfile(profile);
}

// One profile-level observer keeps every tracked tab's preferences current when
// the mode or a site's choice changes, instead of registering two observers per
// tab. Changes of Aux's appearance arrive through
// WebPreferencesNeedUpdateForColorRelatedStateChanges.
class ProfileWatcher final : public base::SupportsUserData::Data,
                             public content_settings::Observer,
                             public ProfileObserver {
 public:
  explicit ProfileWatcher(Profile& profile)
      : map_(HostContentSettingsMapFactory::GetForProfile(&profile)) {
    profile_observation_.Observe(&profile);
    prefs_.Init(profile.GetPrefs());
    prefs_.Add(kPref, base::BindRepeating(&ProfileWatcher::UpdateAll,
                                          base::Unretained(this)));
    observation_.Observe(map_.get());
  }
  ~ProfileWatcher() override = default;

  void Add(content::WebContents* contents) { contents_.insert(contents); }
  void Remove(content::WebContents* contents) { contents_.erase(contents); }
  base::WeakPtr<ProfileWatcher> GetWeakPtr() { return weak_factory_.GetWeakPtr(); }

  void OnContentSettingChanged(const ContentSettingsPattern& primary_pattern,
                               const ContentSettingsPattern&,
                               ContentSettingsTypeSet types) override {
    if (!types.Contains(kType)) return;
    const bool all_hosts = primary_pattern.MatchesAllHosts();
    std::vector<base::WeakPtr<content::WebContents>> targets;
    targets.reserve(contents_.size());
    for (const auto& contents : contents_) {
      if (all_hosts || primary_pattern.Matches(PageUrl(*contents)))
        targets.push_back(contents->GetWeakPtr());
    }
    for (const auto& target : targets) {
      if (target && NeedsUpdate(*target)) target->OnWebPreferencesChanged();
    }
  }

  void OnProfileWillBeDestroyed(Profile*) override {
    observation_.Reset();
    prefs_.Reset();
    profile_observation_.Reset();
    contents_.clear();
    weak_factory_.InvalidateWeakPtrs();
  }

 private:
  void UpdateAll() {
    std::vector<base::WeakPtr<content::WebContents>> targets;
    targets.reserve(contents_.size());
    for (const auto& contents : contents_) targets.push_back(contents->GetWeakPtr());
    for (const auto& target : targets) {
      if (target && NeedsUpdate(*target)) target->OnWebPreferencesChanged();
    }
  }

  scoped_refptr<HostContentSettingsMap> map_;
  PrefChangeRegistrar prefs_;
  base::ScopedObservation<HostContentSettingsMap, content_settings::Observer> observation_{this};
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
  base::flat_set<raw_ptr<content::WebContents>> contents_;
  base::WeakPtrFactory<ProfileWatcher> weak_factory_{this};
};

class Registration final : public base::SupportsUserData::Data {
 public:
  Registration(base::WeakPtr<ProfileWatcher> watcher, content::WebContents& contents)
      : watcher_(std::move(watcher)), contents_(contents) {
    if (watcher_) watcher_->Add(&*contents_);
  }
  ~Registration() override {
    if (watcher_) watcher_->Remove(&*contents_);
  }

 private:
  base::WeakPtr<ProfileWatcher> watcher_;
  const raw_ref<content::WebContents> contents_;
};

ProfileWatcher& WatcherFor(Profile& profile) {
  auto* watcher = static_cast<ProfileWatcher*>(profile.GetUserData(kProfileWatcherKey));
  if (!watcher) {
    auto owned = std::make_unique<ProfileWatcher>(profile);
    watcher = owned.get();
    profile.SetUserData(kProfileWatcherKey, std::move(owned));
  }
  return *watcher;
}

void Watch(content::WebContents& contents) {
  if (contents.GetUserData(kRegistrationKey)) return;
  Profile* profile = ProfileOf(contents);
  if (!profile) return;
  contents.SetUserData(
      kRegistrationKey,
      std::make_unique<Registration>(WatcherFor(*profile).GetWeakPtr(), contents));
}

class BrowserClientPart final : public ChromeContentBrowserClientParts {
 public:
  void OverrideWebPreferences(content::WebContents* contents, content::SiteInstance&,
                              blink::web_pref::WebPreferences* prefs) override {
    if (!contents || !Eligible(*contents)) return;
    Watch(*contents);
    prefs->force_dark_mode_enabled = ShouldDarken(*contents);
  }
  bool OverrideWebPreferencesAfterNavigation(content::WebContents* contents,
                                             content::SiteInstance&,
                                             blink::web_pref::WebPreferences* prefs) override {
    if (!contents || !Eligible(*contents)) return false;
    const bool dark = ShouldDarken(*contents);
    if (prefs->force_dark_mode_enabled == dark) return false;
    prefs->force_dark_mode_enabled = dark;
    return true;
  }
};

}  // namespace

bool Resolve(bool web_page, SiteChoice site, Mode mode, bool aux_dark) {
  if (!web_page) return false;
  switch (site) {
    case SiteChoice::kOn: return true;
    case SiteChoice::kOff: return false;
    case SiteChoice::kDefault: break;
  }
  return mode == Mode::kAlways || (mode == Mode::kWhenDark && aux_dark);
}

bool IsWebPage(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS();
}

Mode GetMode(Profile* profile) {
  switch (profile->GetPrefs()->GetInteger(kPref)) {
    case 1: return Mode::kWhenDark;
    case 2: return Mode::kAlways;
    default: return Mode::kOff;
  }
}

SiteChoice GetSiteChoice(Profile* profile, const GURL& url) {
  if (!IsWebPage(url)) return SiteChoice::kDefault;
  content_settings::SettingInfo info;
  const ContentSetting setting =
      HostContentSettingsMapFactory::GetForProfile(profile)->GetContentSetting(url, url, kType, &info);
  // The registered default is a wildcard rule; only a site's own rule is a choice.
  if (info.source != content_settings::SettingSource::kUser || info.primary_pattern.MatchesAllHosts())
    return SiteChoice::kDefault;
  return setting == CONTENT_SETTING_ALLOW ? SiteChoice::kOn : SiteChoice::kOff;
}

void SetSiteChoice(Profile* profile, const GURL& url, SiteChoice choice) {
  if (!IsWebPage(url)) return;
  HostContentSettingsMapFactory::GetForProfile(profile)->SetContentSettingDefaultScope(
      url, url, kType,
      choice == SiteChoice::kOn    ? CONTENT_SETTING_ALLOW
      : choice == SiteChoice::kOff ? CONTENT_SETTING_BLOCK
                                   : CONTENT_SETTING_DEFAULT);
}

GURL PageUrl(content::WebContents& contents) {
  const GURL& committed = contents.GetPrimaryMainFrame()->GetLastCommittedURL();
  return committed.is_empty() ? contents.GetVisibleURL() : committed;
}

bool ShouldDarken(content::WebContents& contents) {
  const GURL url = PageUrl(contents);
  if (!IsWebPage(url) || !Eligible(contents)) return false;
  auto* profile = ProfileOf(contents);
  return Resolve(true, GetSiteChoice(profile, url), GetMode(profile),
                 contents.GetColorMode() == ui::ColorProviderKey::ColorMode::kDark);
}

bool NeedsUpdate(content::WebContents& contents) {
  if (!Eligible(contents)) return false;
  return contents.GetOrCreateWebPreferences().force_dark_mode_enabled != ShouldDarken(contents);
}

bool CanToggle(content::WebContents* contents) {
  return contents && IsWebPage(PageUrl(*contents));
}

void Toggle(content::WebContents& contents) {
  if (!CanToggle(&contents)) return;
  SetSiteChoice(ProfileOf(contents), PageUrl(contents),
                ShouldDarken(contents) ? SiteChoice::kOff : SiteChoice::kOn);
}

std::unique_ptr<ChromeContentBrowserClientParts> CreateBrowserClientPart() {
  return std::make_unique<BrowserClientPart>();
}

}  // namespace aux::dark_pages
