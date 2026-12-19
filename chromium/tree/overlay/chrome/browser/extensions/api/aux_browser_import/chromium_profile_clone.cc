// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/chromium_profile_clone.h"

#include <array>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/prefs/chrome_pref_service_factory.h"
#include "url/gurl.h"

namespace aux_import {
namespace {

constexpr std::array<std::string_view, 7> kSkippedCacheDirs = {
    "Cache",
    "Code Cache",
    "GPUCache",
    "GrShaderCache",
    "DawnCache",
    "DawnGraphiteCache",
    "ShaderCache",
};

constexpr std::array<std::string_view, 12> kSkippedEncryptedStores = {
    "Cookies",
    "Cookies-journal",
    "Extension Cookies",
    "Extension Cookies-journal",
    "Login Data",
    "Login Data-journal",
    "Login Data-wal",
    "Login Data-shm",
    "Login Data For Account",
    "Login Data For Account-journal",
    "Login Data For Account-wal",
    "Login Data For Account-shm",
};

bool IsSkippedCacheDir(std::string_view component) {
  for (std::string_view dir : kSkippedCacheDirs) {
    if (component == dir) {
      return true;
    }
  }
  return false;
}

bool IsSkippedEncryptedStore(std::string_view name) {
  for (std::string_view file : kSkippedEncryptedStores) {
    if (name == file) {
      return true;
    }
  }
  return false;
}

std::set<std::string> ScanOnDiskThemeIds(const base::FilePath& source_profile) {
  std::set<std::string> themes;
  const base::FilePath ext_root = source_profile.AppendASCII("Extensions");
  if (!base::DirectoryExists(ext_root)) {
    return themes;
  }
  base::FileEnumerator ext_dirs(ext_root, false,
                                base::FileEnumerator::DIRECTORIES);
  for (base::FilePath id_dir = ext_dirs.Next(); !id_dir.empty();
       id_dir = ext_dirs.Next()) {
    const std::string ext_id = id_dir.BaseName().AsUTF8Unsafe();
    if (ext_id.empty()) {
      continue;
    }
    base::FileEnumerator ver_dirs(id_dir, false,
                                  base::FileEnumerator::DIRECTORIES);
    for (base::FilePath ver_dir = ver_dirs.Next(); !ver_dir.empty();
         ver_dir = ver_dirs.Next()) {
      std::string raw;
      if (!base::ReadFileToString(ver_dir.AppendASCII("manifest.json"), &raw)) {
        continue;
      }
      auto parsed = base::JSONReader::ReadDict(raw, base::JSON_PARSE_RFC);
      if (parsed && parsed->FindDict("theme")) {
        themes.insert(ext_id);
        break;
      }
    }
  }
  return themes;
}

bool ComponentMatchesThemeId(std::string_view component,
                             const std::set<std::string>& theme_ids) {
  for (const std::string& id : theme_ids) {
    if (component == id ||
        base::StartsWith(component, "chrome-extension_" + id,
                         base::CompareCase::SENSITIVE)) {
      return true;
    }
  }
  return false;
}

bool ShouldSkipRelativePath(const base::FilePath& relative_path,
                            bool is_directory,
                            const std::set<std::string>& on_disk_theme_ids,
                            const std::set<std::string>& reinstall_ids) {
  const std::vector<base::FilePath::StringType> parts =
      relative_path.GetComponents();
  if (parts.empty()) {
    return false;
  }
  const size_t dir_count = is_directory ? parts.size() : parts.size() - 1;
  for (size_t i = 0; i < dir_count; ++i) {
    if (IsSkippedCacheDir(parts[i])) {
      return true;
    }
  }
  if (!on_disk_theme_ids.empty()) {
    for (const auto& part : parts) {
      if (ComponentMatchesThemeId(part, on_disk_theme_ids)) {
        return true;
      }
    }
  }
  if (!is_directory) {
    if (parts.size() >= 2 && parts[0] == "Extensions" &&
        reinstall_ids.contains(parts[1])) {
      return true;
    }
    if (parts.size() == 1 && IsSkippedEncryptedStore(parts[0])) {
      return true;
    }
    if (parts.size() == 2 && parts[0] == "Network" &&
        IsSkippedEncryptedStore(parts[1])) {
      return true;
    }
  }
  return false;
}

bool CopyFilteredProfileTree(const base::FilePath& source_profile,
                             const base::FilePath& target_profile,
                             const std::set<std::string>& on_disk_theme_ids,
                             const std::set<std::string>& reinstall_ids) {
  base::FileEnumerator enumerator(
      source_profile, true,
      base::FileEnumerator::FILES | base::FileEnumerator::DIRECTORIES);
  for (base::FilePath current = enumerator.Next(); !current.empty();
       current = enumerator.Next()) {
    base::FilePath rel;
    if (!source_profile.AppendRelativePath(current, &rel)) {
      return false;
    }
    const bool is_dir = enumerator.GetInfo().IsDirectory();
    if (ShouldSkipRelativePath(rel, is_dir, on_disk_theme_ids, reinstall_ids)) {
      continue;
    }
    const base::FilePath dest = target_profile.Append(rel);
    if (is_dir) {
      if (!base::CreateDirectory(dest)) {
        return false;
      }
      continue;
    }
    if (!base::CreateDirectory(dest.DirName()) ||
        !base::CopyFile(current, dest)) {
      return false;
    }
  }
  return true;
}

bool IsCometHomeUrl(std::string_view raw) {
  const GURL url(raw);
  if (!url.is_valid() || !url.SchemeIsCryptographic()) {
    return false;
  }
  const std::string_view host = url.host();
  if (host != "perplexity.ai" && host != "www.perplexity.ai") {
    return false;
  }
  const std::string_view path = url.path();
  return path == "/b/home" || path == "/b/home/";
}

void SanitizeCometHomePrefs(base::DictValue& prefs) {
  if (const std::string* ntp =
          prefs.FindStringByDottedPath("newtab_page_location_override");
      ntp && IsCometHomeUrl(*ntp)) {
    prefs.RemoveByDottedPath("newtab_page_location_override");
  }
  if (base::ListValue* urls =
          prefs.FindListByDottedPath("session.startup_urls")) {
    for (auto it = urls->begin(); it != urls->end();) {
      if (it->is_string() && IsCometHomeUrl(it->GetString())) {
        it = urls->erase(it);
      } else {
        ++it;
      }
    }
    if (urls->empty() &&
        prefs.FindIntByDottedPath("session.restore_on_startup") == 4) {
      prefs.SetByDottedPath("session.restore_on_startup", 5);
    }
  }
  if (const std::string* homepage = prefs.FindStringByDottedPath("homepage");
      homepage && IsCometHomeUrl(*homepage)) {
    prefs.RemoveByDottedPath("homepage");
    prefs.SetByDottedPath("homepage_is_newtabpage", true);
  }
}

void StripThemePrefs(base::DictValue& prefs,
                     const std::set<std::string>& on_disk_theme_ids) {
  prefs.RemoveByDottedPath("extensions.theme.id");
  prefs.RemoveByDottedPath("extensions.theme.pack");
  if (on_disk_theme_ids.empty()) {
    return;
  }
  for (std::string_view dict_path :
       {"extensions.commands", "extensions.settings"}) {
    if (base::DictValue* dict = prefs.FindDictByDottedPath(dict_path)) {
      for (const std::string& id : on_disk_theme_ids) {
        dict->Remove(id);
      }
    }
  }
  for (std::string_view list_path :
       {"extensions.pinned_extensions", "extensions.toolbar"}) {
    if (base::ListValue* list = prefs.FindListByDottedPath(list_path)) {
      for (auto it = list->begin(); it != list->end();) {
        if (it->is_string() && on_disk_theme_ids.contains(it->GetString())) {
          it = list->erase(it);
        } else {
          ++it;
        }
      }
    }
  }
}

base::ListValue ExtractExtensions(
    const base::DictValue& secure_prefs,
    const std::set<std::string>& on_disk_theme_ids,
    std::set<std::string>& reinstall_ids) {
  base::ListValue out;
  const base::DictValue* settings =
      secure_prefs.FindDictByDottedPath("extensions.settings");
  if (!settings) {
    return out;
  }
  for (const auto [id, value] : *settings) {
    if (on_disk_theme_ids.contains(id)) {
      continue;
    }
    const base::DictValue* ext = value.GetIfDict();
    if (!ext) {
      continue;
    }
    if (const base::DictValue* manifest = ext->FindDict("manifest")) {
      if (manifest->FindDict("theme")) {
        continue;
      }
    }
    std::string update_url;
    if (const std::string* raw_url =
            ext->FindStringByDottedPath("manifest.update_url")) {
      const GURL parsed(*raw_url);
      if (!parsed.is_valid()) {
        continue;
      }
      update_url = parsed.spec();
    } else if (ext->FindBool("from_webstore").value_or(false)) {
      update_url.clear();
    } else {
      continue;
    }
    reinstall_ids.insert(id);
    out.Append(base::DictValue().Set("id", id).Set("updateUrl", update_url));
  }
  return out;
}

bool WriteJsonDict(const base::FilePath& path, const base::DictValue& dict) {
  std::string serialized;
  return base::JSONWriter::Write(dict, &serialized) &&
         base::WriteFile(path, serialized);
}

}  // namespace

ChromiumCloneFilesResult PrepareChromiumCloneFiles(
    const base::FilePath& source_profile,
    const base::FilePath& target_profile,
    const std::string& source_id,
    const std::u16string& profile_name) {
  ChromiumCloneFilesResult result;
  if (source_profile.empty() || target_profile.empty() ||
      !base::DirectoryExists(source_profile)) {
    return result;
  }

  const std::set<std::string> on_disk_theme_ids =
      ScanOnDiskThemeIds(source_profile);
  std::set<std::string> reinstall_ids;
  const base::FilePath source_secure_prefs =
      source_profile.AppendASCII("Secure Preferences");
  if (base::PathExists(source_secure_prefs)) {
    std::string raw;
    if (base::ReadFileToString(source_secure_prefs, &raw)) {
      if (auto parsed = base::JSONReader::ReadDict(raw, base::JSON_PARSE_RFC)) {
        result.extensions =
            ExtractExtensions(*parsed, on_disk_theme_ids, reinstall_ids);
      }
    }
  }

  base::DeletePathRecursively(target_profile);
  if (!base::CreateDirectory(target_profile) ||
      !CopyFilteredProfileTree(source_profile, target_profile,
                               on_disk_theme_ids, reinstall_ids)) {
    base::DeletePathRecursively(target_profile);
    result.extensions.clear();
    return result;
  }

  const base::FilePath prefs_path = target_profile.AppendASCII("Preferences");
  if (base::PathExists(prefs_path)) {
    std::string raw;
    if (!base::ReadFileToString(prefs_path, &raw)) {
      base::DeletePathRecursively(target_profile);
      result.extensions.clear();
      return result;
    }
    auto parsed = base::JSONReader::ReadDict(raw, base::JSON_PARSE_RFC);
    if (!parsed) {
      base::DeletePathRecursively(target_profile);
      result.extensions.clear();
      return result;
    }
    parsed->SetByDottedPath("profile.name", base::UTF16ToUTF8(profile_name));
    StripThemePrefs(*parsed, on_disk_theme_ids);
    if (source_id == "comet") {
      SanitizeCometHomePrefs(*parsed);
    }
    if (!WriteJsonDict(prefs_path, *parsed)) {
      base::DeletePathRecursively(target_profile);
      result.extensions.clear();
      return result;
    }
  }

  const base::FilePath secure_prefs_path =
      target_profile.AppendASCII("Secure Preferences");
  if (base::PathExists(secure_prefs_path)) {
    std::string raw;
    if (!base::ReadFileToString(secure_prefs_path, &raw)) {
      base::DeletePathRecursively(target_profile);
      result.extensions.clear();
      return result;
    }
    auto parsed = base::JSONReader::ReadDict(raw, base::JSON_PARSE_RFC);
    if (!parsed) {
      base::DeletePathRecursively(target_profile);
      result.extensions.clear();
      return result;
    }
    StripThemePrefs(*parsed, on_disk_theme_ids);
    if (source_id == "comet") {
      SanitizeCometHomePrefs(*parsed);
    }
    if (!WriteJsonDict(secure_prefs_path, *parsed)) {
      base::DeletePathRecursively(target_profile);
      result.extensions.clear();
      return result;
    }
  }

  result.success = true;
  return result;
}

bool InitializeChromiumCloneTrackedPreferences(
    const base::FilePath& target_profile) {
  const base::FilePath prefs_path = target_profile.AppendASCII("Preferences");
  std::string prefs_raw;
  if (!base::ReadFileToString(prefs_path, &prefs_raw)) {
    return false;
  }
  auto prefs = base::JSONReader::ReadDict(prefs_raw, base::JSON_PARSE_RFC);
  if (!prefs) {
    return false;
  }

  const base::FilePath secure_prefs_path =
      target_profile.AppendASCII("Secure Preferences");
  if (base::PathExists(secure_prefs_path)) {
    std::string secure_raw;
    if (!base::ReadFileToString(secure_prefs_path, &secure_raw)) {
      return false;
    }
    auto secure_prefs =
        base::JSONReader::ReadDict(secure_raw, base::JSON_PARSE_RFC);
    if (!secure_prefs) {
      return false;
    }
    prefs->Merge(std::move(*secure_prefs));
    base::DeleteFile(secure_prefs_path);
  }

  prefs->RemoveByDottedPath("protection.macs");
  prefs->RemoveByDottedPath("protection.super_mac");
  prefs->Remove("prefs.tracked_preferences_reset");
  prefs->Remove("prefs.preference_reset_time");
  prefs->Remove("schedule_to_flush_to_disk");

  return chrome_prefs::InitializePrefsFromMasterPrefs(
      target_profile, std::move(*prefs), nullptr);
}

}  // namespace aux_import
