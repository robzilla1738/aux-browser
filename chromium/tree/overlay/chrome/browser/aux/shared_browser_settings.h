// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_SHARED_BROWSER_SETTINGS_H_
#define CHROME_BROWSER_AUX_SHARED_BROWSER_SETTINGS_H_

#include <memory>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/values.h"
#include "chrome/browser/aux/shared_browser_settings_prefs.h"
#include "chrome/browser/profiles/profile_keyed_service_factory.h"
#include "components/prefs/pref_change_registrar.h"

class PrefRegistrySimple;
class Profile;
class TemplateURL;
class TemplateURLService;
struct TemplateURLData;

namespace base {
class Value;
}

namespace aux::shared_browser_settings {

void RegisterLocalStatePrefs(PrefRegistrySimple* registry);
// Applies pure-PrefService visual settings (simple prefs, vertical tabs,
// browser color scheme) without constructing ThemeService, HostContentSettingsMap,
// or TemplateURLService during early profile init.
void ApplyEarlyVisualPrefs(Profile* profile);

// Browser-wide Settings writes update one canonical local-state record, then
// every loaded data group. A group applies that record when it is created or
// loaded later, so an isolated Space does not silently start over. The simple
// prefs take any writer's change this way (a menu's as well as Settings'):
// MirrorPreference only sets the source group's pref.
void MirrorPreference(Profile* source, const char* key, const base::Value& value);
void SetTabStyle(Profile* source, bool vertical);
void SetBrowserColorScheme(Profile* source, const std::string& scheme);
void SetDefaultZoom(Profile* source, double factor);
void SetAutoPip(Profile* source, bool enabled);
void SetPreferredLanguages(Profile* source,
                           const std::vector<std::string>& codes);
// Preserve existing shortcuts when creating an engine in any Space.
TemplateURL* AddSearchEngineWithAvailableKeyword(TemplateURLService* service,
                                                 TemplateURLData data);
void SetDefaultSearchEngine(Profile* source, const TemplateURLData& data);

class SharedBrowserSettingsService final : public KeyedService {
 public:
  explicit SharedBrowserSettingsService(Profile* profile);
  SharedBrowserSettingsService(const SharedBrowserSettingsService&) = delete;
  SharedBrowserSettingsService& operator=(const SharedBrowserSettingsService&) =
      delete;
  ~SharedBrowserSettingsService() override;

  void ApplyCanonical(bool load_search_engines = false);
  void Shutdown() override;

 private:
  void MoveAppPreviewSettings();
  void CaptureFromDefaultProfile();
  void CaptureDefaultSearchEngine();
  void WatchSimplePrefs();
  void SimplePrefChanged(const std::string& key);
  void VerticalTabsChanged();
  void ApplyCanonicalSearchEngine(base::DictValue engine, bool load_if_needed);
  void SearchEngineLoaded(base::DictValue engine);

  raw_ptr<Profile> profile_;
  PrefChangeRegistrar simple_prefs_;
  base::CallbackListSubscription search_engine_capture_subscription_;
  base::CallbackListSubscription search_engine_loaded_subscription_;
  base::WeakPtrFactory<SharedBrowserSettingsService> weak_{this};
};

class SharedBrowserSettingsServiceFactory final
    : public ProfileKeyedServiceFactory {
 public:
  static SharedBrowserSettingsServiceFactory* GetInstance();
  static SharedBrowserSettingsService* GetForProfile(Profile* profile);

 private:
  friend base::NoDestructor<SharedBrowserSettingsServiceFactory>;
  SharedBrowserSettingsServiceFactory();
  ~SharedBrowserSettingsServiceFactory() override;

  std::unique_ptr<KeyedService> BuildServiceInstanceForBrowserContext(
      content::BrowserContext* context) const override;
  bool ServiceIsCreatedWithBrowserContext() const override;
};

}  // namespace aux::shared_browser_settings

#endif  // CHROME_BROWSER_AUX_SHARED_BROWSER_SETTINGS_H_
