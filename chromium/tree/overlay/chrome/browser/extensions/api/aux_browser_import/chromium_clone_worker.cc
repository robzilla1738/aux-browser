// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/chromium_clone_worker.h"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/string_number_conversions.h"
#include "base/time/time.h"
#include "base/uuid.h"
#include "chrome/browser/extensions/api/aux_browser_import/chromium_profile_clone.h"
#include "chrome/browser/extensions/api/aux_browser_import/migrator.h"
#include "chrome/browser/extensions/api/aux_browser_import/source_crypto.h"

namespace aux_import {
namespace {

constexpr char kBookmarkBarGuid[] = "0bc5d13f-2cba-5d74-951f-3f233fe6c908";
constexpr char kOtherBookmarksGuid[] = "82b081ec-3dd3-529c-8475-ab6c344590dd";
constexpr char kMobileBookmarksGuid[] = "4cf2e351-0e85-532b-bb37-df045d8f8d0f";

struct SourceMeta {
  std::string_view id;
  std::string_view display_name;
  bool uses_cookies;
};

SourceMeta DescribeSource(ChromiumCloneSource source) {
  switch (source) {
    case ChromiumCloneSource::kArc:
      return {"arc", "Arc", true};
    case ChromiumCloneSource::kBrave:
      return {"brave", "Brave", true};
    case ChromiumCloneSource::kAtlas:
      return {"atlas", "ChatGPT Atlas", false};
    case ChromiumCloneSource::kChrome:
      return {"chrome", "Chrome", true};
    case ChromiumCloneSource::kComet:
      return {"comet", "Comet", true};
    case ChromiumCloneSource::kDia:
      return {"dia", "Dia", true};
    case ChromiumCloneSource::kEdge:
      return {"edge", "Microsoft Edge", true};
    case ChromiumCloneSource::kHelium:
      return {"helium", "Helium", true};
  }
}

std::string WindowsNowMicros() {
  return base::NumberToString(
      base::Time::Now().ToDeltaSinceWindowsEpoch().InMicroseconds());
}

void TrackMaxBookmarkId(const base::Value& node, int64_t& max_id);

void TrackMaxBookmarkIdDict(const base::DictValue& dict, int64_t& max_id) {
  if (const auto* id_str = dict.FindString("id")) {
    int64_t parsed = 0;
    if (base::StringToInt64(*id_str, &parsed) && parsed > max_id) {
      max_id = parsed;
    }
  }
  for (const auto [key, value] : dict) {
    TrackMaxBookmarkId(value, max_id);
  }
}

void TrackMaxBookmarkId(const base::Value& node, int64_t& max_id) {
  if (const auto* dict = node.GetIfDict()) {
    TrackMaxBookmarkIdDict(*dict, max_id);
  } else if (const auto* list = node.GetIfList()) {
    for (const auto& item : *list) {
      TrackMaxBookmarkId(item, max_id);
    }
  }
}

base::DictValue MakeBookmarkRoot(int id,
                                 std::string_view name,
                                 std::string_view guid) {
  base::DictValue root;
  root.Set("children", base::ListValue());
  root.Set("date_added", WindowsNowMicros());
  root.Set("date_last_used", "0");
  root.Set("date_modified", "0");
  root.Set("guid", guid);
  root.Set("id", base::NumberToString(id));
  root.Set("name", name);
  root.Set("type", "folder");
  return root;
}

base::DictValue MakeEmptyBookmarksDocument() {
  base::DictValue roots;
  roots.Set("bookmark_bar",
            MakeBookmarkRoot(1, "Bookmarks Bar", kBookmarkBarGuid));
  roots.Set("other",
            MakeBookmarkRoot(2, "Other Bookmarks", kOtherBookmarksGuid));
  roots.Set("synced",
            MakeBookmarkRoot(3, "Mobile Bookmarks", kMobileBookmarksGuid));
  base::DictValue doc;
  doc.Set("roots", std::move(roots));
  doc.Set("version", 1);
  return doc;
}

void AppendArcNodes(const base::ListValue& rows,
                    size_t& index,
                    size_t min_depth,
                    int64_t& next_id,
                    base::ListValue& out) {
  while (index < rows.size()) {
    const base::DictValue* row = rows[index].GetIfDict();
    if (!row) {
      ++index;
      continue;
    }
    const base::ListValue* path = row->FindList("path");
    const size_t depth = path ? path->size() : 0;
    if (depth < min_depth) {
      break;
    }
    ++index;

    const std::string title =
        row->FindString("title") ? *row->FindString("title") : std::string();
    const bool is_folder = row->FindBool("folder").value_or(false);
    if (is_folder) {
      const std::string now = WindowsNowMicros();
      base::ListValue children;
      AppendArcNodes(rows, index, depth + 1, next_id, children);
      base::DictValue folder;
      folder.Set("children", std::move(children));
      folder.Set("date_added", now);
      folder.Set("date_last_used", "0");
      folder.Set("date_modified", now);
      folder.Set("guid", base::Uuid::GenerateRandomV4().AsLowercaseString());
      folder.Set("id", base::NumberToString(next_id++));
      folder.Set("name", title);
      folder.Set("type", "folder");
      out.Append(std::move(folder));
    } else {
      const std::string url =
          row->FindString("url") ? *row->FindString("url") : std::string();
      base::DictValue item;
      item.Set("date_added", WindowsNowMicros());
      item.Set("date_last_used", "0");
      item.Set("guid", base::Uuid::GenerateRandomV4().AsLowercaseString());
      item.Set("id", base::NumberToString(next_id++));
      item.Set("name", title);
      item.Set("type", "url");
      item.Set("url", url);
      out.Append(std::move(item));
    }
  }
}

void MergeArcSidebarBookmarks(const base::FilePath& source_profile,
                              const base::FilePath& target_profile) {
  base::ListValue rows = ReadArcSidebarBookmarksForClone(source_profile);
  if (rows.empty()) {
    return;
  }
  const base::FilePath bookmarks_path = target_profile.AppendASCII("Bookmarks");
  base::DictValue doc;
  if (base::PathExists(bookmarks_path)) {
    std::string raw;
    if (!base::ReadFileToString(bookmarks_path, &raw)) {
      return;
    }
    auto parsed = base::JSONReader::ReadDict(raw, base::JSON_PARSE_RFC);
    if (!parsed) {
      return;
    }
    doc = std::move(*parsed);
  } else {
    doc = MakeEmptyBookmarksDocument();
  }

  base::DictValue* roots = doc.FindDict("roots");
  base::DictValue* bar = roots ? roots->FindDict("bookmark_bar") : nullptr;
  base::ListValue* children = bar ? bar->FindList("children") : nullptr;
  if (!children) {
    return;
  }

  int64_t max_id = 0;
  TrackMaxBookmarkIdDict(doc, max_id);
  int64_t next_id = max_id + 1;

  size_t index = 0;
  AppendArcNodes(rows, index, 0, next_id, *children);
  bar->Set("date_modified", WindowsNowMicros());

  doc.Remove("checksum");
  std::string serialized;
  if (base::JSONWriter::Write(doc, &serialized)) {
    base::WriteFile(bookmarks_path, serialized);
  }
}

std::optional<ChromiumClonePhoto> ReadAndPersistChromeProfilePhoto(
    const base::FilePath& source_profile,
    const base::FilePath& target_profile) {
  const std::string dir_name = source_profile.BaseName().AsUTF8Unsafe();
  base::FilePath picture_path;

  std::string local_state_raw;
  if (base::ReadFileToString(source_profile.DirName().AppendASCII("Local State"),
                             &local_state_raw)) {
    if (auto local_state = base::JSONReader::ReadDict(local_state_raw,
                                                      base::JSON_PARSE_RFC)) {
      if (const auto* cache =
              local_state->FindDictByDottedPath("profile.info_cache")) {
        if (const auto* entry = cache->FindDict(dir_name)) {
          if (const auto* file_name =
                  entry->FindString("gaia_picture_file_name");
              file_name && !file_name->empty()) {
            const base::FilePath rel =
                base::FilePath::FromUTF8Unsafe(*file_name);
            if (!rel.IsAbsolute()) {
              const base::FilePath candidate = source_profile.Append(rel);
              if (base::PathExists(candidate)) {
                picture_path = candidate;
              }
            }
          }
        }
      }
    }
  }

  if (picture_path.empty()) {
    const base::FilePath fallback =
        source_profile.AppendASCII("Google Profile Picture.png");
    if (base::PathExists(fallback)) {
      picture_path = fallback;
    }
  }
  if (picture_path.empty()) {
    return std::nullopt;
  }

  std::string bytes;
  if (!base::ReadFileToString(picture_path, &bytes) || bytes.empty()) {
    return std::nullopt;
  }
  if (!base::WriteFile(target_profile.AppendASCII("Google Profile Picture.png"),
                       bytes)) {
    return std::nullopt;
  }
  ChromiumClonePhoto photo;
  photo.url = "migrated-chromium-profile-photo://" + dir_name;
  photo.bytes = std::move(bytes);
  return photo;
}

}  // namespace

ChromiumCloneWorkerResult PrepareChromiumNewTarget(
    ChromiumCloneRequest request) {
  ChromiumCloneWorkerResult result;
  result.target_profile = request.target_profile;
  result.profile_name = request.profile_name;

  if (request.source_profile.empty() || request.target_profile.empty() ||
      !base::DirectoryExists(request.source_profile)) {
    request.captured_source_password.reset();
    return result;
  }

  const SourceMeta meta = DescribeSource(request.source);
  const bool has_cookies =
      meta.uses_cookies &&
      (base::PathExists(request.source_profile.AppendASCII("Network")
                            .AppendASCII("Cookies")) ||
       base::PathExists(request.source_profile.AppendASCII("Cookies")));

  std::optional<SourceKey> key;
  if (has_cookies) {
    if (!request.captured_source_password.has_value()) {
      result.error =
          "Could not access " + std::string(meta.display_name) +
          " encrypted data";
      return result;
    }
    key = DeriveSourceKey(request.captured_source_password->view());
  }
  request.captured_source_password.reset();

  ChromiumCloneFilesResult files = PrepareChromiumCloneFiles(
      request.source_profile, request.target_profile, std::string(meta.id),
      request.profile_name);
  if (!files.success) {
    if (key) {
      ClearSourceKey(*key);
    }
    base::DeletePathRecursively(request.target_profile);
    return result;
  }

  if (request.source == ChromiumCloneSource::kArc) {
    MergeArcSidebarBookmarks(request.source_profile, request.target_profile);
  }

  if (!InitializeChromiumCloneTrackedPreferences(request.target_profile)) {
    if (key) {
      ClearSourceKey(*key);
    }
    base::DeletePathRecursively(request.target_profile);
    return result;
  }

  if (has_cookies) {
    base::DictValue cookies = ReadEncryptedCategoryForClone(
        request.source_profile, "cookies", *key);
    ClearSourceKey(*key);
    if (cookies.FindString("error")) {
      result.cookies = std::move(cookies);
      result.error =
          "Could not read " + std::string(meta.display_name) + " cookies";
      base::DeletePathRecursively(request.target_profile);
      return result;
    }
    result.cookies = std::move(cookies);
  } else {
    result.cookies.Set("cookies", base::ListValue());
  }

  if (request.source == ChromiumCloneSource::kChrome) {
    result.photo = ReadAndPersistChromeProfilePhoto(request.source_profile,
                                                    request.target_profile);
  }

  result.extensions = std::move(files.extensions);
  result.success = true;
  return result;
}

}  // namespace aux_import
