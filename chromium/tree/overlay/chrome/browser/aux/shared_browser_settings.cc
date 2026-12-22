// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/shared_browser_settings.h"

#include <cmath>
#include <optional>
#include <set>
#include <string_view>
#include <utility>

#include "base/functional/bind.h"
#include "base/i18n/language_tag_list_helper.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/search_engines/template_url_service_factory.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_prefs.h"
#include "chrome/browser/ui/zoom/chrome_zoom_level_prefs.h"
#include "chrome/common/pref_names.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/language/core/browser/language_prefs.h"
#include "components/language/core/browser/pref_names.h"
#include "components/live_caption/pref_names.h"
#include "components/omnibox/browser/omnibox_pref_names.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/search_engines/template_url.h"
#include "components/search_engines/template_url_service.h"
#include "components/spellcheck/browser/pref_names.h"
#include "third_party/blink/public/common/page/page_zoom.h"

namespace aux::shared_browser_settings {
namespace {

constexpr char kVersion[] = "version";
constexpr char kSimplePrefs[] = "simplePrefs";
constexpr char kColorScheme[] = "colorScheme";
constexpr char kDefaultZoomFactor[] = "defaultZoomFactor";
constexpr char kAutoPip[] = "autoPip";
constexpr char kPreferredLanguages[] = "preferredLanguages";
constexpr char kSearchEngine[] = "searchEngine";

constexpr std::string_view kSimplePrefKeys[] = {
    "aux.browser.tab_switcher_mru",
    "aux.vertical_tabs.bookmarks_section_enabled",
    "aux.vertical_tabs.spaces_at_bottom",
    "aux.theme.presets",
    prefs::kLiveCaptionEnabled,
    omnibox::kPreventUrlElisionsInOmnibox,
    "aux.dark_pages",
    spellcheck::prefs::kSpellCheckEnable,
    "aux.peek_links_enabled",
    "aux.peek_shift_click_enabled",
    "aux.peek_other_sites_enabled",
    "aux.pull_to_refresh_enabled",
    // Settings › Experiments (aux_experiments.h).
    "aux.experiments.ghost_tabs",
    "aux.experiments.live_folders",
    "aux.experiments.since_last_visit",
    "aux.experiments.pop_out_smart_copy",
};

PrefService* LocalState() {
  return g_browser_process ? g_browser_process->local_state() : nullptr;
}

base::DictValue Shared() {
  auto* local_state = LocalState();
  return local_state ? local_state->GetDict(kSharedBrowserSettingsPref).Clone()
                     : base::DictValue();
}

void WriteShared(base::DictValue shared) {
  if (auto* local_state = LocalState())
    local_state->SetDict(kSharedBrowserSettingsPref, std::move(shared));
}

void UpdateShared(base::OnceCallback<void(base::DictValue&)> update) {
  auto shared = Shared();
  std::move(update).Run(shared);
  shared.Set(kVersion, 1);
  WriteShared(std::move(shared));
}

bool IsDefaultGroup(Profile* profile) {
  return profile && profile->IsRegularProfile() &&
         !profile->IsOffTheRecord() &&
         profile->GetPath().BaseName().AsUTF8Unsafe() == "Default";
}

bool AreLanguagesManaged(const PrefService* prefs) {
  return !prefs ||
         prefs->IsManagedPreference(language::prefs::kAcceptLanguages) ||
         prefs->IsManagedPreference(language::prefs::kSelectedLanguages);
}

void MirrorCanonicalToLoadedProfiles(Profile* exclude = nullptr,
                                     bool load_search_engines = false) {
  auto* manager = g_browser_process ? g_browser_process->profile_manager()
                                    : nullptr;
  if (!manager) return;
  for (Profile* profile : manager->GetLoadedProfiles()) {
    if (profile == exclude || !profile->IsRegularProfile() ||
        profile->IsOffTheRecord()) {
      continue;
    }
    if (auto* service = SharedBrowserSettingsServiceFactory::GetForProfile(profile))
      service->ApplyCanonical(load_search_engines);
  }
}

void ApplySimplePrefs(Profile* profile, const base::DictValue& shared) {
  const auto* simple = shared.FindDict(kSimplePrefs);
  if (!simple) return;
  auto* prefs = profile->GetPrefs();
  for (const auto item : *simple) {
    const auto* preference = prefs->FindPreference(item.first);
    if (preference && preference->GetType() == item.second.type() &&
        !prefs->IsManagedPreference(item.first)) {
      prefs->Set(item.first, item.second);
    }
  }
}

std::optional<ThemeService::BrowserColorScheme> ParseScheme(
    const std::string& scheme) {
  if (scheme == "light") return ThemeService::BrowserColorScheme::kLight;
  if (scheme == "dark") return ThemeService::BrowserColorScheme::kDark;
  if (scheme == "system") return ThemeService::BrowserColorScheme::kSystem;
  return std::nullopt;
}

std::string SchemeName(ThemeService::BrowserColorScheme scheme) {
  if (scheme == ThemeService::BrowserColorScheme::kLight) return "light";
  if (scheme == ThemeService::BrowserColorScheme::kDark) return "dark";
  return "system";
}

void ApplyImmediateSettings(Profile* profile, const base::DictValue& shared) {
  ApplySimplePrefs(profile, shared);
  auto* prefs = profile->GetPrefs();
  ApplySharedVerticalTabs(shared, *prefs, prefs::kVerticalTabsEnabled);
  if (const auto* scheme = shared.FindString(kColorScheme);
      scheme && !prefs->IsManagedPreference(prefs::kBrowserColorScheme)) {
    if (const auto parsed = ParseScheme(*scheme)) {
      if (auto* theme = ThemeServiceFactory::GetForProfile(profile)) {
        theme->SetBrowserColorScheme(*parsed);
      }
    }
  }
  if (const auto factor = shared.FindDouble(kDefaultZoomFactor);
      factor && std::isfinite(*factor) && *factor >= 0.25 && *factor <= 5) {
    if (auto* zoom_prefs = profile->GetZoomLevelPrefs()) {
      zoom_prefs->SetDefaultZoomLevelPref(
          blink::ZoomFactorToZoomLevel(*factor));
    }
  }
  if (const auto enabled = shared.FindBool(kAutoPip)) {
    if (auto* map = HostContentSettingsMapFactory::GetForProfile(profile)) {
      map->SetDefaultContentSetting(ContentSettingsType::AUTO_PICTURE_IN_PICTURE,
                                    *enabled ? CONTENT_SETTING_ALLOW
                                             : CONTENT_SETTING_BLOCK);
    }
  }
  if (const auto* list = shared.FindList(kPreferredLanguages);
      list && !AreLanguagesManaged(prefs)) {
    std::vector<std::string> codes;
    for (const auto& value : *list) {
      if (!value.is_string() || value.GetString().empty() ||
          value.GetString().size() > 35) {
        codes.clear();
        break;
      }
      codes.push_back(value.GetString());
    }
    if (const auto tags = base::i18n::GetLanguageTagListFromStringList(codes);
        !tags.empty()) {
      language::LanguagePrefs(prefs).SetUserSelectedLanguagesList(tags);
    }
  }
}

std::string GetString(const base::DictValue& value, std::string_view key) {
  const auto* string = value.FindString(key);
  return string ? *string : std::string();
}

base::ListValue StringsValue(const std::vector<std::string>& strings) {
  base::ListValue value;
  for (const auto& string : strings) value.Append(string);
  return value;
}

std::vector<std::string> Strings(const base::DictValue& value,
                                 std::string_view key) {
  std::vector<std::string> strings;
  if (const auto* list = value.FindList(key)) {
    for (const auto& item : *list)
      if (item.is_string()) strings.push_back(item.GetString());
  }
  return strings;
}

base::DictValue SearchEngineValue(const TemplateURLData& data) {
  base::DictValue value;
  value.Set("shortName", base::UTF16ToUTF8(data.short_name()));
  value.Set("keyword", base::UTF16ToUTF8(data.keyword()));
  value.Set("url", data.url());
  value.Set("suggestionsUrl", data.suggestions_url);
  value.Set("imageUrl", data.image_url);
  value.Set("imageTranslateUrl", data.image_translate_url);
  value.Set("newTabUrl", data.new_tab_url);
  value.Set("contextualSearchUrl", data.contextual_search_url);
  value.Set("searchUrlPostParams", data.search_url_post_params);
  value.Set("suggestionsUrlPostParams", data.suggestions_url_post_params);
  value.Set("imageUrlPostParams", data.image_url_post_params);
  value.Set("imageTranslateSourceLanguageParamKey",
            data.image_translate_source_language_param_key);
  value.Set("imageTranslateTargetLanguageParamKey",
            data.image_translate_target_language_param_key);
  value.Set("imageSearchBrandingLabel",
            base::UTF16ToUTF8(data.image_search_branding_label));
  value.Set("faviconUrl", data.favicon_url.spec());
  value.Set("prepopulateId", data.prepopulate_id);
  value.Set("safeForAutoreplace", data.safe_for_autoreplace);
  value.Set("active", static_cast<int>(data.is_active));
  value.Set("inputEncodings", StringsValue(data.input_encodings));
  value.Set("alternateUrls", StringsValue(data.alternate_urls));
  value.Set("searchIntentParams", StringsValue(data.search_intent_params));
  value.Set("preconnectToSearchUrl", data.preconnect_to_search_url);
  value.Set("prefetchLikelyNavigations", data.prefetch_likely_navigations);
  value.Set("sendXGeoHeader", data.send_x_geo_header);
  return value;
}

std::optional<TemplateURLData> SearchEngineData(const base::DictValue& value) {
  const auto* short_name = value.FindString("shortName");
  const auto* keyword = value.FindString("keyword");
  const auto* url = value.FindString("url");
  if (!short_name || !keyword || !url || short_name->empty() ||
      keyword->empty() || url->empty()) {
    return std::nullopt;
  }
  TemplateURLData data;
  data.SetShortName(base::UTF8ToUTF16(*short_name));
  data.SetKeyword(base::UTF8ToUTF16(*keyword));
  data.SetURL(*url);
  data.suggestions_url = GetString(value, "suggestionsUrl");
  data.image_url = GetString(value, "imageUrl");
  data.image_translate_url = GetString(value, "imageTranslateUrl");
  data.new_tab_url = GetString(value, "newTabUrl");
  data.contextual_search_url = GetString(value, "contextualSearchUrl");
  data.search_url_post_params = GetString(value, "searchUrlPostParams");
  data.suggestions_url_post_params = GetString(value, "suggestionsUrlPostParams");
  data.image_url_post_params = GetString(value, "imageUrlPostParams");
  data.image_translate_source_language_param_key =
      GetString(value, "imageTranslateSourceLanguageParamKey");
  data.image_translate_target_language_param_key =
      GetString(value, "imageTranslateTargetLanguageParamKey");
  data.image_search_branding_label =
      base::UTF8ToUTF16(GetString(value, "imageSearchBrandingLabel"));
  data.favicon_url = GURL(GetString(value, "faviconUrl"));
  data.prepopulate_id = value.FindInt("prepopulateId").value_or(0);
  data.safe_for_autoreplace = value.FindBool("safeForAutoreplace").value_or(false);
  const int active = value.FindInt("active").value_or(0);
  if (active >= static_cast<int>(TemplateURLData::ActiveStatus::kUnspecified) &&
      active <= static_cast<int>(TemplateURLData::ActiveStatus::kFalse)) {
    data.is_active = static_cast<TemplateURLData::ActiveStatus>(active);
  }
  data.input_encodings = Strings(value, "inputEncodings");
  data.alternate_urls = Strings(value, "alternateUrls");
  data.search_intent_params = Strings(value, "searchIntentParams");
  data.preconnect_to_search_url =
      value.FindBool("preconnectToSearchUrl").value_or(false);
  data.prefetch_likely_navigations =
      value.FindBool("prefetchLikelyNavigations").value_or(false);
  data.send_x_geo_header = value.FindBool("sendXGeoHeader").value_or(false);
  return data;
}

TemplateURL* FindSearchEngine(TemplateURLService* service,
                              const TemplateURLData& data) {
  TemplateURL* same_keyword = nullptr;
  for (TemplateURL* engine : service->GetTemplateURLs()) {
    if (data.prepopulate_id && engine->prepopulate_id() == data.prepopulate_id)
      return engine;
    if (engine->url() == data.url()) return engine;
    if (engine->keyword() == data.keyword()) same_keyword = engine;
  }
  return same_keyword && same_keyword->url() == data.url() ? same_keyword : nullptr;
}

TemplateURL* EnsureSearchEngine(TemplateURLService* service,
                                TemplateURLData data) {
  if (auto* existing = FindSearchEngine(service, data)) return existing;
  return AddSearchEngineWithAvailableKeyword(service, std::move(data));
}

}  // namespace

TemplateURL* AddSearchEngineWithAvailableKeyword(TemplateURLService* service,
                                                 TemplateURLData data) {
  std::u16string keyword = data.keyword();
  while (service->GetTemplateURLForKeyword(keyword)) {
    keyword += u"·";
  }
  data.SetKeyword(keyword);
  return service->Add(std::make_unique<TemplateURL>(data));
}

void RegisterLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterDictionaryPref(kSharedBrowserSettingsPref);
}

void ApplyEarlyVisualPrefs(Profile* profile) {
  if (!profile || !profile->IsRegularProfile() || profile->IsOffTheRecord()) {
    return;
  }
  const auto shared = Shared();
  if (shared.empty()) {
    return;
  }
  ApplySimplePrefs(profile, shared);
  auto* prefs = profile->GetPrefs();
  if (!prefs) {
    return;
  }
  ApplySharedVerticalTabs(shared, *prefs, prefs::kVerticalTabsEnabled);
  if (const auto* scheme = shared.FindString(kColorScheme);
      scheme && !prefs->IsManagedPreference(prefs::kBrowserColorScheme)) {
    if (const auto parsed = ParseScheme(*scheme)) {
      prefs->SetInteger(prefs::kBrowserColorScheme, static_cast<int>(*parsed));
    }
  }
  if (const auto factor = shared.FindDouble(kDefaultZoomFactor);
      factor && std::isfinite(*factor) && *factor >= 0.25 && *factor <= 5) {
    if (auto* zoom_prefs = profile->GetZoomLevelPrefs()) {
      zoom_prefs->SetDefaultZoomLevelPref(
          blink::ZoomFactorToZoomLevel(*factor));
    }
  }
  if (const auto* list = shared.FindList(kPreferredLanguages);
      list && !AreLanguagesManaged(prefs)) {
    std::vector<std::string> codes;
    for (const auto& value : *list) {
      if (!value.is_string() || value.GetString().empty() ||
          value.GetString().size() > 35) {
        codes.clear();
        break;
      }
      codes.push_back(value.GetString());
    }
    if (const auto tags = base::i18n::GetLanguageTagListFromStringList(codes);
        !tags.empty()) {
      language::LanguagePrefs(prefs).SetUserSelectedLanguagesList(tags);
    }
  }
}

void MirrorPreference(Profile* source, const char* key, const base::Value& value) {
  if (!source || !key) return;
  auto* prefs = source->GetPrefs();
  if (!prefs || prefs->IsManagedPreference(key)) return;
  // The group's SharedBrowserSettingsService records the change and carries it
  // to every other group (SimplePrefChanged).
  prefs->Set(key, value);
}

void SetTabStyle(Profile* source, bool vertical) {
  if (!source) return;
  auto* prefs = source->GetPrefs();
  if (!prefs || prefs->IsManagedPreference(prefs::kVerticalTabsEnabled)) return;
  prefs->SetBoolean(prefs::kVerticalTabsEnabled, vertical);
  if (source->IsOffTheRecord()) return;
  if (auto* local_state = LocalState();
      local_state && RecordSharedVerticalTabs(*prefs,
                                              prefs::kVerticalTabsEnabled,
                                              *local_state)) {
    MirrorCanonicalToLoadedProfiles(source);
  }
}

void SetBrowserColorScheme(Profile* source, const std::string& scheme) {
  if (!source) return;
  const auto parsed = ParseScheme(scheme);
  if (!parsed) return;
  auto* prefs = source->GetPrefs();
  if (!prefs || prefs->IsManagedPreference(prefs::kBrowserColorScheme)) return;
  if (auto* theme = ThemeServiceFactory::GetForProfile(source)) {
    theme->SetBrowserColorScheme(*parsed);
  }
  if (source->IsOffTheRecord()) return;
  UpdateShared(base::BindOnce(
      [](std::string scheme, base::DictValue& shared) {
        shared.Set(kColorScheme, std::move(scheme));
      }, scheme));
  MirrorCanonicalToLoadedProfiles(source);
}

void SetDefaultZoom(Profile* source, double factor) {
  if (!source || !std::isfinite(factor) || factor < 0.25 || factor > 5.0) return;
  if (auto* zoom_prefs = source->GetZoomLevelPrefs()) {
    zoom_prefs->SetDefaultZoomLevelPref(blink::ZoomFactorToZoomLevel(factor));
  }
  if (source->IsOffTheRecord()) return;
  UpdateShared(base::BindOnce(
      [](double factor, base::DictValue& shared) {
        shared.Set(kDefaultZoomFactor, factor);
      }, factor));
  MirrorCanonicalToLoadedProfiles(source);
}

void SetAutoPip(Profile* source, bool enabled) {
  if (!source) return;
  if (auto* map = HostContentSettingsMapFactory::GetForProfile(source)) {
    map->SetDefaultContentSetting(ContentSettingsType::AUTO_PICTURE_IN_PICTURE,
                                  enabled ? CONTENT_SETTING_ALLOW
                                          : CONTENT_SETTING_BLOCK);
  }
  if (source->IsOffTheRecord()) return;
  UpdateShared(base::BindOnce(
      [](bool enabled, base::DictValue& shared) {
        shared.Set(kAutoPip, enabled);
      }, enabled));
  MirrorCanonicalToLoadedProfiles(source);
}

void SetPreferredLanguages(Profile* source,
                           const std::vector<std::string>& codes) {
  if (!source) return;
  auto* prefs = source->GetPrefs();
  if (AreLanguagesManaged(prefs)) return;
  language::LanguagePrefs(prefs).SetUserSelectedLanguagesList(
      base::i18n::GetLanguageTagListFromStringList(codes));
  if (source->IsOffTheRecord()) return;
  UpdateShared(base::BindOnce(
      [](std::vector<std::string> codes, base::DictValue& shared) {
        shared.Set(kPreferredLanguages, StringsValue(codes));
      }, codes));
  MirrorCanonicalToLoadedProfiles(source);
}

void SetDefaultSearchEngine(Profile* source, const TemplateURLData& data) {
  if (source && source->IsOffTheRecord()) return;
  UpdateShared(base::BindOnce(
      [](base::DictValue engine, base::DictValue& shared) {
        shared.Set(kSearchEngine, std::move(engine));
      }, SearchEngineValue(data)));
  MirrorCanonicalToLoadedProfiles(/*exclude=*/nullptr,
                                  /*load_search_engines=*/true);
}

SharedBrowserSettingsService::SharedBrowserSettingsService(Profile* profile)
    : profile_(profile) {
  MoveAppPreviewSettings();
  CaptureFromDefaultProfile();
  ApplyCanonical();
  WatchSimplePrefs();
}

SharedBrowserSettingsService::~SharedBrowserSettingsService() = default;

void SharedBrowserSettingsService::MoveAppPreviewSettings() {
  // Web app previews' settings became each data group's own, as isolated
  // Spaces keep their own accounts (app-previews.md). What earlier builds
  // kept browser-wide is a seed every group that already existed takes on
  // its first load here (aux_app_preview_prefs.h); later groups start from
  // the defaults.
  auto* local_state = LocalState();
  auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!local_state || !manager || !profile_->IsRegularProfile() || profile_->IsOffTheRecord())
    return;
  // The switch leaves the record, so it is no longer applied to every group.
  std::optional<bool> enabled;
  auto shared = Shared();
  if (auto* simple = shared.FindDict(kSimplePrefs)) {
    if (auto value = simple->Extract(app_preview::kEnabledPref)) {
      enabled = value->GetIfBool();
      WriteShared(std::move(shared));
    }
  }
  const std::string group = profile_->GetPath().BaseName().AsUTF8Unsafe();
  std::set<std::string> groups = {group};
  for (const auto* entry : manager->GetProfileAttributesStorage().GetAllProfilesAttributes())
    groups.insert(entry->GetPath().BaseName().AsUTF8Unsafe());
  app_preview::UpdateSeed(*local_state, enabled, groups);
  const bool main = IsDefaultGroup(profile_);
  if (!app_preview::TakeSeed(*local_state, group, main, *profile_->GetPrefs()))
    return;
  // Local State lets go of this group only once its copy is on disk.
  profile_->GetPrefs()->CommitPendingWrite(base::BindOnce(
      [](std::string group, bool main) {
        if (auto* state = LocalState())
          app_preview::SeedTaken(*state, group, main);
      },
      group, main));
}

void SharedBrowserSettingsService::CaptureFromDefaultProfile() {
  // Do not let a stock isolated group invent any of the migration's choices.
  // The Default data group is the only pre-existing authoritative source;
  // explicit later writes remain browser-wide in every group.
  if (!IsDefaultGroup(profile_)) return;
  auto shared = Shared();
  const bool fresh = !shared.FindInt(kVersion).has_value();
  auto* prefs = profile_->GetPrefs();
  if (!shared.contains(kSimplePrefs)) shared.Set(kSimplePrefs, base::DictValue());
  auto* simple = shared.FindDict(kSimplePrefs);
  for (const auto key : kSimplePrefKeys) {
    const std::string key_str(key);
    if (!simple->contains(key_str) && !prefs->IsManagedPreference(key_str)) {
      if (const auto* preference = prefs->FindPreference(key_str)) {
        simple->Set(key_str, preference->GetValue()->Clone());
      }
    }
  }
  CaptureSharedVerticalTabs(*prefs, prefs::kVerticalTabsEnabled, shared);
  if (!shared.contains(kColorScheme) &&
      !prefs->IsManagedPreference(prefs::kBrowserColorScheme)) {
    if (auto* theme = ThemeServiceFactory::GetForProfile(profile_)) {
      shared.Set(kColorScheme, SchemeName(theme->GetBrowserColorScheme()));
    }
  }
  if (!shared.contains(kDefaultZoomFactor)) {
    if (auto* zoom_prefs = profile_->GetZoomLevelPrefs()) {
      shared.Set(kDefaultZoomFactor, zoom_prefs->GetDefaultZoomFactor());
    }
  }
  if (!shared.contains(kAutoPip)) {
    if (auto* map = HostContentSettingsMapFactory::GetForProfile(profile_)) {
      shared.Set(kAutoPip,
                 map->GetDefaultContentSetting(
                     ContentSettingsType::AUTO_PICTURE_IN_PICTURE, nullptr) !=
                     CONTENT_SETTING_BLOCK);
    }
  }
  if (!shared.contains(kPreferredLanguages) && !AreLanguagesManaged(prefs)) {
    std::vector<std::string> codes;
    for (const auto& tag :
         language::LanguagePrefs(prefs).GetAcceptLanguagesList()) {
      codes.emplace_back(tag.tag_string());
    }
    shared.Set(kPreferredLanguages, StringsValue(codes));
  }
  if (!shared.contains(kSearchEngine)) {
    if (auto* search = TemplateURLServiceFactory::GetForProfile(profile_)) {
      if (search->loaded()) {
        if (!search->is_default_search_managed()) {
          if (const auto* engine = search->GetDefaultSearchProvider()) {
            shared.Set(kSearchEngine, SearchEngineValue(engine->data()));
          }
        }
      } else {
        search_engine_capture_subscription_ = search->RegisterOnLoadedCallback(
            base::BindOnce(&SharedBrowserSettingsService::CaptureDefaultSearchEngine,
                           weak_.GetWeakPtr()));
      }
    }
  }
  shared.Set(kVersion, 1);
  // Only the Default profile creates a migration snapshot. Explicit later user
  // writes are never overwritten.
  if (fresh || Shared() != shared) WriteShared(std::move(shared));
}

void SharedBrowserSettingsService::WatchSimplePrefs() {
  // Settings is one writer of these; the address field's menu (Always Show
  // Full URLs), the View menu, the tab strip menu and a page's spelling menu
  // write the same prefs straight to this group. Each change becomes the
  // browser's, or the next launch would put back the last value Settings wrote.
  auto* prefs = profile_->GetPrefs();
  simple_prefs_.Init(prefs);
  for (const auto key : kSimplePrefKeys) {
    if (!prefs->FindPreference(key)) continue;
    simple_prefs_.Add(key, base::BindRepeating(&SharedBrowserSettingsService::SimplePrefChanged,
                                               base::Unretained(this)));
  }
  if (prefs->FindPreference(prefs::kVerticalTabsEnabled)) {
    simple_prefs_.Add(
        prefs::kVerticalTabsEnabled,
        base::BindRepeating(&SharedBrowserSettingsService::VerticalTabsChanged,
                            base::Unretained(this)));
  }
}

void SharedBrowserSettingsService::SimplePrefChanged(const std::string& key) {
  auto* prefs = profile_->GetPrefs();
  // A policy's value is the administrator's, not a choice to carry anywhere.
  if (prefs->IsManagedPreference(key)) return;
  const base::Value& value = prefs->GetValue(key);
  const auto shared = Shared();
  const auto* simple = shared.FindDict(kSimplePrefs);
  // Already the browser's: this group was just brought in line with it.
  if (const auto* recorded = simple ? simple->Find(key) : nullptr;
      recorded && *recorded == value) {
    return;
  }
  UpdateShared(base::BindOnce(
      [](std::string key, base::Value value, base::DictValue& shared) {
        if (!shared.contains(kSimplePrefs)) shared.Set(kSimplePrefs, base::DictValue());
        shared.FindDict(kSimplePrefs)->Set(key, std::move(value));
      }, key, value.Clone()));
  MirrorCanonicalToLoadedProfiles(profile_);
}

void SharedBrowserSettingsService::VerticalTabsChanged() {
  auto* local_state = LocalState();
  if (!local_state) return;
  if (RecordSharedVerticalTabs(*profile_->GetPrefs(),
                               prefs::kVerticalTabsEnabled, *local_state)) {
    MirrorCanonicalToLoadedProfiles(profile_);
  }
}

void SharedBrowserSettingsService::CaptureDefaultSearchEngine() {
  search_engine_capture_subscription_ = {};
  if (!IsDefaultGroup(profile_)) return;
  auto shared = Shared();
  if (shared.contains(kSearchEngine)) return;
  auto* search = TemplateURLServiceFactory::GetForProfile(profile_);
  if (!search || !search->loaded() || search->is_default_search_managed()) return;
  const auto* engine = search->GetDefaultSearchProvider();
  if (!engine) return;
  UpdateShared(base::BindOnce(
      [](base::DictValue engine_value, base::DictValue& dict) {
        if (!dict.contains(kSearchEngine)) {
          dict.Set(kSearchEngine, std::move(engine_value));
        }
      },
      SearchEngineValue(engine->data())));
  MirrorCanonicalToLoadedProfiles(profile_, /*load_search_engines=*/true);
}

void SharedBrowserSettingsService::ApplyCanonical(bool load_search_engines) {
  if (!profile_) return;
  const auto shared = Shared();
  ApplyImmediateSettings(profile_, shared);
  if (const auto* engine = shared.FindDict(kSearchEngine)) {
    ApplyCanonicalSearchEngine(engine->Clone(), load_search_engines);
  }
}

void SharedBrowserSettingsService::ApplyCanonicalSearchEngine(
    base::DictValue value,
    bool load_if_needed) {
  if (!profile_) return;
  search_engine_capture_subscription_ = {};
  auto data = SearchEngineData(value);
  if (!data) return;
  auto* service = TemplateURLServiceFactory::GetForProfile(profile_);
  if (!service) return;
  if (!service->loaded()) {
    // At profile startup do not force KeywordWebDataService open; when the
    // browser needs search engines (or an explicit browser-wide search-engine
    // change is propagated with `load_if_needed`), this callback applies the
    // canonical choice once loaded.
    search_engine_loaded_subscription_ = service->RegisterOnLoadedCallback(
        base::BindOnce(&SharedBrowserSettingsService::SearchEngineLoaded,
                       weak_.GetWeakPtr(), std::move(value)));
    if (load_if_needed) {
      service->Load();
    }
    return;
  }
  SearchEngineLoaded(std::move(value));
}

void SharedBrowserSettingsService::SearchEngineLoaded(base::DictValue value) {
  search_engine_loaded_subscription_ = {};
  if (!profile_) return;
  auto data = SearchEngineData(value);
  auto* service = TemplateURLServiceFactory::GetForProfile(profile_);
  if (!data || !service || !service->loaded() ||
      service->is_default_search_managed()) {
    return;
  }
  if (auto* engine = EnsureSearchEngine(service, std::move(*data));
      engine && service->CanMakeDefault(engine) &&
      service->GetDefaultSearchProvider() != engine) {
    service->SetUserSelectedDefaultSearchProvider(engine);
  }
}

void SharedBrowserSettingsService::Shutdown() {
  simple_prefs_.RemoveAll();
  search_engine_capture_subscription_ = {};
  search_engine_loaded_subscription_ = {};
  weak_.InvalidateWeakPtrs();
  profile_ = nullptr;
}

SharedBrowserSettingsServiceFactory::SharedBrowserSettingsServiceFactory()
    : ProfileKeyedServiceFactory("AuxSharedBrowserSettings",
          ProfileSelections::Builder()
              .WithRegular(ProfileSelection::kOriginalOnly)
              .Build()) {
  DependsOn(HostContentSettingsMapFactory::GetInstance());
  DependsOn(ThemeServiceFactory::GetInstance());
  DependsOn(TemplateURLServiceFactory::GetInstance());
}
SharedBrowserSettingsServiceFactory::~SharedBrowserSettingsServiceFactory() = default;

SharedBrowserSettingsServiceFactory*
SharedBrowserSettingsServiceFactory::GetInstance() {
  static base::NoDestructor<SharedBrowserSettingsServiceFactory> instance;
  return instance.get();
}

SharedBrowserSettingsService* SharedBrowserSettingsServiceFactory::GetForProfile(
    Profile* profile) {
  return static_cast<SharedBrowserSettingsService*>(
      GetInstance()->GetServiceForBrowserContext(profile, true));
}

std::unique_ptr<KeyedService>
SharedBrowserSettingsServiceFactory::BuildServiceInstanceForBrowserContext(
    content::BrowserContext* context) const {
  return std::make_unique<SharedBrowserSettingsService>(
      Profile::FromBrowserContext(context));
}

bool SharedBrowserSettingsServiceFactory::ServiceIsCreatedWithBrowserContext() const {
  // Early visual prefs are applied in PostProfileInit; the full service
  // (which depends on HostContentSettingsMap, ThemeService, and
  // TemplateURLService) starts via a posted task so profile init stays lean.
  return false;
}

}  // namespace aux::shared_browser_settings
