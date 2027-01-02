// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/import_service.h"
#include "chrome/browser/extensions/api/aux_browser_import/chromium_import_destination.h"

#include <algorithm>
#include <set>

#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/strings/escape.h"
#include "base/strings/string_util.h"
#include "base/barrier_closure.h"
#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/strcat.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/uuid.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/shared_browser_settings.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/api/aux_browser_import/migrator.h"
#include "chrome/browser/extensions/api/aux_browser_import/space_sources.h"
#include "chrome/browser/extensions/api/aux_browser_import/spaces_import.h"
#include "chrome/browser/extensions/api/aux_browser_import/extension_import.h"
#include "chrome/browser/extensions/api/aux_browser_import/encrypted_source_bytes.h"
#include "chrome/browser/extensions/api/aux_browser_import/password_import.h"
#include "chrome/browser/extensions/api/aux_browser_import/safari_archive.h"
#include "chrome/browser/extensions/api/aux_browser_import/safari_import.h"
#include "chrome/browser/extensions/api/aux_browser_import/firefox_import.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_avatar_icon_util.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/delete_profile_helper.h"
#include "chrome/browser/profiles/profile_metrics.h"
#include "base/functional/callback_helpers.h"
#include "chrome/browser/search_engines/template_url_service_factory.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_tabrestore.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/aux_primary_password_sheet.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/common/bookmark_pref_names.h"
#include "components/history/core/browser/history_service.h"
#include "components/history/core/browser/history_types.h"
#include "components/history/core/common/pref_names.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "components/search_engines/template_url.h"
#include "components/search_engines/template_url_data_util.h"
#include "components/search_engines/template_url_service.h"
#include "components/sessions/core/command_storage_backend.h"
#include "components/sessions/core/session_service_commands.h"
#include "components/sessions/core/serialized_user_agent_override.h"
#include "components/sessions/core/session_types.h"
#include "components/user_data_importer/common/importer_data_types.h"
#include "components/user_data_importer/mojom/bookmark_html_parser.mojom.h"
#include "content/public/browser/service_process_host.h"
#include "content/public/browser/storage_partition.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_access_result.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_util.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "third_party/boringssl/src/include/openssl/mem.h"
#include "ui/base/page_transition_types.h"
namespace aux_import {
namespace {
constexpr char kService[] = "aux.browser.import.service";
// The data imported into a profile, by source and source profile.
constexpr char kCompletedImports[] = "aux.browser.import.source_profiles";
// A bookmarks HTML file any browser exports (the Netscape bookmark file
// format), offered whatever browsers are installed.
constexpr char kBookmarksFile[] = "bookmarks-file";
// Sources read from a file the person exports and chooses.
bool IsFileSource(std::string_view source) {
  return source == "safari" || source == "orion" || source == kBookmarksFile;
}
// Raw reasons stay in the native job (and the log); people see these.
// `locked` names what the Keychain refusal held back.
std::string PlainError(std::string_view raw,
                       std::string_view locked = "sign-ins") {
  if (raw.find("Safe Storage") != std::string_view::npos)
    return base::StrCat({"macOS didn't let Aux read this browser's ", locked,
                         ". Try again and choose Always Allow."});
  if (raw.find("by policy") != std::string_view::npos)
    return "Your organization doesn't allow this import.";
  if (raw.starts_with("Destination"))
    return "Aux wasn't ready to import yet. Try again in a moment.";
  if (raw.starts_with("The source default search engine") ||
      raw.starts_with("Passwords ") || raw.starts_with("Spaces "))
    return std::string(raw);
  if (raw.starts_with("Bookmarks file has no"))
    return "That file has no bookmarks in it. Choose the HTML file your "
           "browser exported.";
  if (raw.starts_with("Bookmarks file"))
    return "That file couldn't be imported. Choose the bookmarks HTML file "
           "your browser exported.";
  if (raw.starts_with("Direct Safari bookmarks past"))
    return "Safari has more bookmarks than Aux can bring over.";
  if (raw.starts_with("Direct Safari bookmarks empty"))
    return "Safari has no bookmarks to bring over.";
  if (raw.starts_with("Direct Safari"))
    return "macOS didn't let Aux read Safari's bookmarks. In Safari, choose "
           "File › Export › Bookmarks…, then choose that file.";
  if (raw.starts_with("Safari"))
    return "That file couldn't be imported. In Safari, choose File › Export "
           "Browsing Data to File…, then choose the ZIP it saves.";
  return "Aux couldn't read everything from this browser. Quit it and try "
         "again.";
}
base::DictValue PublicJob(const base::DictValue& job) {
  // Four fields always, the rest only when set; bookkeeping stays private.
  base::DictValue result;
  result.Set("jobId", *job.FindString("jobId"));
  const auto& source = *job.FindString("sourceId");
  result.Set("sourceId", source == "atlas" ? "chatgpt-atlas" : source);
  result.Set("state", *job.FindString("status"));
  result.Set("progress", job.FindDouble("progress").value_or(0.0));
  if (const auto* kind = job.FindString("currentDataKind"); kind && !kind->empty())
    result.Set("currentDataKind", *kind);
  if (const auto* error = job.FindString("error"); error && !error->empty())
    result.Set("errorMessage", PlainError(*error));
  // Bookmarks past the import limit, which were not brought over.
  if (const int left_out = job.FindInt("leftOutBookmarks").value_or(0); left_out > 0)
    result.Set("leftOutBookmarkCount", left_out);
  // Partial success: these kinds were skipped; everything else committed.
  if (const auto* skipped = job.FindList("skippedDataKinds")) {
    result.Set("skippedDataKinds", skipped->Clone());
    if (const auto* reason = job.FindString("skippedReason")) {
      const bool bookmarks =
          std::ranges::contains(*skipped, base::Value("bookmarks"));
      const bool sign_ins = std::ranges::contains(*skipped, base::Value("passwords")) ||
                            std::ranges::contains(*skipped, base::Value("cookies"));
      result.Set("skippedMessage",
                 PlainError(*reason, !bookmarks  ? "sign-ins"
                                     : sign_ins ? "bookmarks and sign-ins"
                                                : "bookmarks"));
    }
  }
  return result;
}
const bookmarks::BookmarkNode* Root(bookmarks::BookmarkModel* model,
                                    std::string_view root) {
  return root == "bookmark_bar" ? model->bookmark_bar_node()
         : root == "synced"     ? model->mobile_node()
                                : model->other_node();
}
base::Time Timestamp(const base::DictValue& row,
                     std::string_view key,
                     bool unix_time) {
  int64_t number = 0;
  if (const auto* text = row.FindString(key)) {
    base::StringToInt64(*text, &number);
  }
  const auto micros = base::Microseconds(number);
  return unix_time ? base::Time::UnixEpoch() + micros
                   : base::Time::FromDeltaSinceWindowsEpoch(micros);
}
}  // namespace
namespace {
std::u16string ChromiumImportFolderName(std::string_view source) {
  // A bookmarks file names no browser.
  if (source == kBookmarksFile) return u"Imported bookmarks";
  // Each browser's own name, not the chooser's friendly label.
  const char* name = source == "arc"       ? "Arc"
                     : source == "brave" ? "Brave"
                     : source == "chrome" ? "Chrome"
                     : source == "comet" ? "Comet"
                     : source == "dia" ? "Dia"
                     : source == "aside" ? "Aside"
                     : source == "helium" ? "Helium"
                     : source == "atlas" ? "ChatGPT Atlas"
                     : source == "edge" ? "Microsoft Edge"
                     : source == "vivaldi" ? "Vivaldi"
                     : source == "opera" ? "Opera"
                     : source == "chromium" ? "Chromium"
                     : source == "orion" ? "Orion"
                     : source == "safari" ? "Safari"
                                        : "Browser";
  return u"Imported from " + base::UTF8ToUTF16(name);
}
// `space_folder`, when given, is the Space whose bookmarks these become: the
// source's bookmarks bar is that Space's own list, its other roots folders in it.
int AddCurrentProfileBookmarks(Profile* profile,
                                 bookmarks::BookmarkModel* model,
                                 const base::ListValue& entries,
                                 std::string_view source,
                                 const bookmarks::BookmarkNode* space_folder = nullptr) {
  auto admitted = [](const base::Value& entry) {
    const auto& row = entry.GetDict();
    const auto* title = row.FindString("title");
    if (!title || !row.FindString("root")) {
      return false;
    }
    if (row.FindBool("folder").value_or(false)) {
      return !title->empty() || row.FindBool("arcSidebar").value_or(false);
    }
    const auto* text = row.FindString("url");
    const GURL url(text ? *text : std::string());
    return url.is_valid() && !url.SchemeIs("chrome") &&
           !url.SchemeIs("chrome-extension") && !url.SchemeIs("devtools");
  };
  // Nothing to bring over: no folder is made.
  if (std::ranges::none_of(entries, admitted)) {
    return 0;
  }
  // A folder named for the source on the bar, or `space_folder`; importing
  // the same browser again fills in its folder.
  const auto* bar = model->account_bookmark_bar_node()
                        ? model->account_bookmark_bar_node()
                        : model->bookmark_bar_node();
  const auto name = ChromiumImportFolderName(source);
  model->BeginExtensiveChanges();
  const bookmarks::BookmarkNode* imported = space_folder;
  for (const auto& child : bar->children()) {
    if (!imported && child->is_folder() && child->GetTitle() == name) {
      imported = child.get();
    }
  }
  if (!imported) {
    imported = model->AddFolder(bar, bar->children().size(), name);
  }
  std::set<const bookmarks::BookmarkNode*> modified{imported};
  int count = 0;
  bool toolbar = false;
  for (const auto& entry : entries) {
    const auto& row = entry.GetDict();
    const auto* title = row.FindString("title");
    const auto* root = row.FindString("root");
    if (!admitted(entry)) {
      continue;
    }
    const bool folder = row.FindBool("folder").value_or(false);
    const auto* url_text = row.FindString("url");
    const GURL url(url_text ? *url_text : std::string());
    const bookmarks::BookmarkNode* parent = imported;
    auto descend = [&](std::u16string_view segment) {
      for (const auto& child : parent->children()) {
        if (child->is_folder() && child->GetTitle() == segment) {
          parent = child.get();
          return;
        }
      }
      parent = model->AddFolder(parent, parent->children().size(),
                                std::u16string(segment));
    };
    if (const auto* root_name = row.FindString("sourceRootName");
        root_name && !(space_folder && *root == "bookmark_bar")) {
      descend(base::UTF8ToUTF16(*root_name));
    }
    if (const auto* path = row.FindList("path")) {
      for (const auto& value : *path) {
        // Unnamed folders stay out of the path.
        if (!value.GetString().empty() || row.FindBool("arcSidebar").value_or(false)) {
          descend(base::UTF8ToUTF16(value.GetString()));
        }
      }
    }
    modified.insert(parent);
    toolbar |= *root == "bookmark_bar" && !space_folder;
    if (folder) {
      descend(base::UTF8ToUTF16(*title));
    } else if (std::ranges::none_of(model->GetNodesByURL(url), [&](const auto& node) {
                 return node->parent() == parent;
               })) {
      auto created = Timestamp(row, "createdWindowsMicros", false);
      if (created.is_null() || created <= base::Time::FromDeltaSinceWindowsEpoch(
                                             base::Microseconds(0))) {
        created = base::Time::Now();
      }
      model->AddURL(parent, parent->children().size(),
                    base::UTF8ToUTF16(title->empty() ? url.spec() : *title),
                    url, nullptr, created);
      ++count;
    }
  }
  for (const auto* folder : modified) {
    model->ResetDateFolderModified(folder);
  }
  model->EndExtensiveChanges();
  // The sidebar has its own Bookmarks.
  if (toolbar && !profile->GetPrefs()->GetBoolean("aux.sidebar_navigation_enabled")) {
    profile->GetPrefs()->SetBoolean(bookmarks::prefs::kShowBookmarkBar, true);
  }
  return count;
}
// The folder a file's bookmarks fill in `space`'s Bookmarks, named as the
// bookmarks bar's is for the home Space; null for the home Space, whose list
// is the model's own roots.
const bookmarks::BookmarkNode* SpaceImportFolder(Profile& profile,
                                                 bookmarks::BookmarkModel& model,
                                                 const std::string& space,
                                                 std::string_view source) {
  auto* owner = aux::organization::OrganizationProfileServiceFactory::
      GetForProfileIfExists(&profile);
  if (space.empty() || !owner || !owner->model() ||
      space == aux::SpaceBookmarksHome(profile)) {
    return nullptr;
  }
  const auto& spaces = owner->model()->snapshot().spaces;
  const auto found = spaces.find(space);
  if (found == spaces.end()) return nullptr;
  const auto* list = aux::EnsureSpaceBookmarkFolder(
      model, space, base::UTF8ToUTF16(found->second.name));
  if (!list) return nullptr;
  const auto name = ChromiumImportFolderName(source);
  for (const auto& child : list->children()) {
    if (child->is_folder() && child->GetTitle() == name) return child.get();
  }
  return model.AddFolder(list, list->children().size(), name);
}
// Parsed bookmarks as import rows, the reading list in a folder of its own.
// Generous per-entry bounds match Chromium's own URL limit; a single oversized
// or overly nested entry is skipped and counted rather than aborting the whole
// library, while the total decoded-size guard stays intact.
struct BookmarkBatch {
  base::ListValue rows;
  int skipped = 0;
  bool over_limit = false;
};

BookmarkBatch BookmarkRows(
    const std::vector<user_data_importer::ImportedBookmarkEntry>& bookmarks,
    const std::vector<user_data_importer::ImportedBookmarkEntry>& reading_list) {
  constexpr size_t kMaxDepth = 64;
  constexpr size_t kMaxTextChars = 64 * 1024;
  constexpr size_t kMaxUrlBytes = 2 * 1024 * 1024;
  constexpr size_t kMaxDecodedBytes = 64 * 1024 * 1024;

  BookmarkBatch batch;
  size_t decoded = 0;
  auto convert = [&](const user_data_importer::ImportedBookmarkEntry& bookmark,
                     bool in_reading_list) {
    const std::string spec = bookmark.url.spec();
    if (bookmark.path.size() > kMaxDepth ||
        bookmark.title.size() > kMaxTextChars || spec.size() > kMaxUrlBytes) {
      ++batch.skipped;
      return true;
    }
    size_t entry_bytes = bookmark.title.size() * 3 + spec.size() + 256;
    for (const auto& segment : bookmark.path) {
      if (segment.size() > kMaxTextChars) {
        ++batch.skipped;
        return true;
      }
      entry_bytes += segment.size() * 3;
    }
    if (decoded + entry_bytes > kMaxDecodedBytes) {
      batch.over_limit = true;
      return false;
    }
    decoded += entry_bytes;
    base::ListValue path;
    if (in_reading_list) {
      path.Append("Imported reading list");
    }
    for (const auto& segment : bookmark.path) {
      path.Append(base::UTF16ToUTF8(segment));
    }
    base::DictValue row;
    row.Set("root",
            bookmark.in_toolbar && !in_reading_list ? "bookmark_bar" : "other");
    row.Set("path", std::move(path));
    row.Set("folder", bookmark.is_folder);
    row.Set("title", base::UTF16ToUTF8(bookmark.title));
    row.Set("url", spec);
    row.Set(
        "createdWindowsMicros",
        base::NumberToString(bookmark.creation_time.ToDeltaSinceWindowsEpoch()
                                 .InMicroseconds()));
    batch.rows.Append(std::move(row));
    return true;
  };
  for (const auto& bookmark : bookmarks) {
    if (!convert(bookmark, false)) return batch;
  }
  for (const auto& bookmark : reading_list) {
    if (!convert(bookmark, true)) return batch;
  }
  return batch;
}
std::unique_ptr<net::CanonicalCookie> PrepareChromiumCookie(
    const base::DictValue& row, GURL& source) {
  auto text = [&](std::string_view name) {
    return std::string(*GetEncryptedSourceBytes(row, name));
  };
  // A bad partition or an unusable cookie skips the row, not the batch.
  auto partition = net::CookiePartitionKey::FromStorage(
      text("partition"), row.FindBool("crossSite").value_or(false));
  if (!partition.has_value()) {
    return nullptr;
  }
  const int raw_same_site = row.FindInt("sameSite").value_or(-1);
  const int same_site = raw_same_site >= 0 && raw_same_site <= 2
                            ? raw_same_site : -1;
  const int raw_priority = row.FindInt("priority").value_or(1);
  const int priority = raw_priority == 0 ? 0 : raw_priority == 2 ? 2 : 1;
  const int raw_scheme = row.FindInt("sourceScheme").value_or(0);
  const int source_scheme = raw_scheme >= 0 && raw_scheme <= 2 ? raw_scheme : 0;
  const int raw_type = row.FindInt("sourceType").value_or(3);
  const int source_type = raw_type == 1 ? 1 : raw_type == 2 ? 2 : 3;
  auto expiry = Timestamp(row, "expires", false);
  if (*row.FindString("expires") == "0") {
    expiry = base::Time();
  }
  const bool secure = row.FindBool("secure").value_or(false);
  auto cookie = net::CanonicalCookie::FromStorage(
      text("name"), text("secret"),
      text("host"), text("path"),
      Timestamp(row, "created", false), expiry,
      Timestamp(row, "accessed", false), Timestamp(row, "updated", false),
      secure, row.FindBool("httpOnly").value_or(false),
      static_cast<net::CookieSameSite>(same_site),
      static_cast<net::CookiePriority>(priority), std::move(partition.value()),
      static_cast<net::CookieSourceScheme>(source_scheme),
      row.FindInt("sourcePort").value_or(-1),
      static_cast<net::CookieSourceType>(source_type),
      net::CanonicalCookieFromStorageCallSite::kSqlitePersistentCookieStore);
  if (!cookie) {
    return nullptr;
  }
  // The cookie's own path, else the root.
  const bool https = secure || source_scheme == 2;
  source = net::cookie_util::CookieDomainAndPathToURL(
      cookie->Domain(), cookie->Path(), https);
  if (!source.is_valid()) {
    source = net::cookie_util::CookieDomainAndPathToURL(
        cookie->Domain(), "/", https);
  }
  return source.is_valid() ? std::move(cookie) : nullptr;
}
}  // namespace
std::unique_ptr<net::CanonicalCookie> BuildChromiumImportedCookie(
    const base::DictValue& row, GURL& source) {
  return PrepareChromiumCookie(row, source);
}
// Each open tab's current page in the source's newest session, in window order.
// Other tabs (its settings and extension pages) mean nothing here.
struct SessionPage {
  bool pinned = false;
  sessions::SerializedNavigationEntry page;
};
std::vector<SessionPage> ReadSessionPages(
    scoped_refptr<sessions::CommandStorageBackend> backend) {
  constexpr size_t kMaxTabs = 5000;
  const auto read = backend->ReadLastSessionCommandsPreservingFiles();
  std::vector<std::unique_ptr<sessions::SessionWindow>> windows;
  SessionID active_window = SessionID::InvalidValue();
  std::string platform_session_id;
  std::set<SessionID> discarded;
  sessions::RestoreSessionFromCommands(read.commands, &windows, &active_window,
                                       &platform_session_id, &discarded);
  std::vector<SessionPage> pages;
  for (const auto& window : windows) {
    if (window->type != sessions::SessionWindow::TYPE_NORMAL) {
      continue;
    }
    for (const auto& tab : window->tabs) {
      if (tab->navigations.empty() || pages.size() == kMaxTabs) {
        continue;
      }
      const auto& page = tab->navigations[tab->normalized_navigation_index()];
      if (page.virtual_url().SchemeIsHTTPOrHTTPS()) {
        pages.push_back({tab->pinned, page});
      }
    }
  }
  return pages;
}
std::vector<sessions::SerializedNavigationEntry> ReadSessionTabs(
    scoped_refptr<sessions::CommandStorageBackend> backend) {
  std::vector<sessions::SerializedNavigationEntry> tabs;
  for (auto& page : ReadSessionPages(std::move(backend))) {
    tabs.push_back(std::move(page.page));
  }
  return tabs;
}
// The same session as one Space's items: its pinned tabs as the Space's pins,
// and its other tabs too when `open`.
base::DictValue ReadSessionSpaceTabs(
    scoped_refptr<sessions::CommandStorageBackend> backend, bool open) {
  base::ListValue pins, tabs;
  for (const auto& tab : ReadSessionPages(std::move(backend))) {
    if (!tab.pinned && !open) continue;
    const auto url = tab.page.virtual_url().spec();
    const auto title = base::UTF16ToUTF8(tab.page.title());
    (tab.pinned ? pins : tabs)
        .Append(base::DictValue().Set("url", url).Set("title", title.empty() ? url : title));
  }
  return base::DictValue().Set("pins", std::move(pins)).Set("tabs", std::move(tabs));
}
// Firefox stores the chosen normal-mode engine in search.json.mozlz4. Its
// header is followed by the uncompressed byte count and a raw LZ4 block.
base::DictValue ReadFirefoxSearchEngine(const base::FilePath& profile_path) {
  constexpr size_t kMaxSettingsSize = 8 * 1024 * 1024;
  std::string encoded;
  if (!base::ReadFileToStringWithMaxSize(
          profile_path.AppendASCII("search.json.mozlz4"), &encoded,
          kMaxSettingsSize)) {
    return {};
  }
  const auto decoded = DecodeMozLz4(encoded, kMaxSettingsSize);
  if (!decoded) {
    return {};
  }
  auto settings = base::JSONReader::ReadDict(*decoded, base::JSON_PARSE_RFC);
  const auto* metadata = settings ? settings->FindDict("metaData") : nullptr;
  const auto* engines = settings ? settings->FindList("engines") : nullptr;
  if (!metadata || !engines) {
    return {};
  }
  const auto* id = metadata->FindString("defaultEngineId");
  if (!id || id->empty()) {
    id = metadata->FindString("appDefaultEngineId");
  }
  const auto* legacy_name = metadata->FindString("current");
  if ((!id || id->empty()) && (!legacy_name || legacy_name->empty())) {
    return {};
  }
  for (const auto& item : *engines) {
    const auto* engine = item.GetIfDict();
    const auto* engine_id = engine ? engine->FindString("id") : nullptr;
    const auto* name = engine ? engine->FindString("_name") : nullptr;
    if ((id && !id->empty()) ? engine_id && *engine_id == *id
                            : name && *name == *legacy_name) {
      return engine->Clone();
    }
  }
  return {};
}

// App-provided engines store identity and metadata only. Prefer Aux's
// corresponding prepopulated provider, which includes its regional URL.
TemplateURL* FirefoxBuiltinEngine(TemplateURLService& service,
                                        const base::DictValue& engine) {
  const auto* id = engine.FindString("id");
  const auto* name = engine.FindString("_name");
  constexpr std::pair<std::string_view, std::string_view> kKeywords[] = {
      {"google", "google.com"}, {"bing", "bing.com"},
      {"ddg", "duckduckgo.com"}, {"ecosia", "ecosia.org"},
      {"brave", "search.brave.com"},
  };
  for (TemplateURL* candidate : service.GetTemplateURLs()) {
    if (candidate->prepopulate_id() <= 0) {
      continue;
    }
    if (name && base::EqualsCaseInsensitiveASCII(
                    base::UTF16ToUTF8(candidate->short_name()), *name)) {
      return candidate;
    }
    if (id && std::ranges::any_of(kKeywords, [&](const auto& entry) {
          return (*id == entry.first ||
                  id->starts_with(std::string(entry.first) + "-")) &&
                 base::UTF16ToUTF8(candidate->keyword()) == entry.second;
        })) {
      return candidate;
    }
  }
  return nullptr;
}

std::optional<TemplateURLData> FirefoxCustomEngine(
    const base::DictValue& engine) {
  const auto* name = engine.FindString("_name");
  const auto* urls = engine.FindList("_urls");
  if (!name || name->empty() || !urls) {
    return std::nullopt;
  }
  for (const auto& item : *urls) {
    const auto* url = item.GetIfDict();
    if (!url) {
      continue;
    }
    const auto* type = url->FindString("type");
    const auto* method = url->FindString("method");
    const auto* endpoint = url->FindString("template");
    if (!endpoint || (type && *type != "text/html") ||
        (method && *method != "GET" && *method != "POST")) {
      continue;
    }
    GURL parsed(*endpoint);
    if (!parsed.is_valid() || !parsed.SchemeIsHTTPOrHTTPS() ||
        parsed.has_username() || parsed.has_password()) {
      continue;
    }
    const bool post = method && *method == "POST";
    std::string template_url = *endpoint;
    std::string form;
    const auto* params = url->FindList("params");
    if (params) {
      for (const auto& entry : *params) {
        const auto* param = entry.GetIfDict();
        const auto* key = param ? param->FindString("name") : nullptr;
        const auto* value = param ? param->FindString("value") : nullptr;
        if (!key || !value || param->contains("condition")) {
          continue;
        }
        std::string encoded = base::EscapeQueryParamValue(*value, true);
        base::ReplaceSubstringsAfterOffset(&encoded, 0, "%7BsearchTerms%7D",
                                           "{searchTerms}");
        if (!form.empty()) {
          form += post ? "," : "&";
        }
        form += base::EscapeQueryParamValue(*key, true) + "=" + encoded;
      }
    }
    if (!post && !form.empty()) {
      const size_t fragment = template_url.find('#');
      const bool has_query = parsed.has_query();
      template_url.insert(fragment == std::string::npos ? template_url.size()
                                                        : fragment,
                          (has_query ? "&" : "?") + form);
    }
    if (!template_url.contains("{searchTerms}") &&
        !(post && form.contains("{searchTerms}"))) {
      continue;
    }
    TemplateURLData data;
    data.SetShortName(base::UTF8ToUTF16(*name));
    data.SetKeyword(base::UTF8ToUTF16(parsed.host()));
    data.SetURL(template_url);
    if (post) {
      data.search_url_post_params = std::move(form);
    }
    return data;
  }
  return std::nullopt;
}

namespace {
// Neither policy nor an extension holds the default search engine. Checked
// before an import adds any engine, so a held default gains nothing.
bool PersonChoosesDefaultSearch(const TemplateURLService& service) {
  return service.loaded() && !service.is_default_search_managed() &&
         service.CanDefaultSearchProviderBeModifiedByUser();
}
// `selected` becomes the default here and in every Space, as Settings makes
// it: Aux keeps one engine for all of them, and applying that shared choice
// later would otherwise put the old engine back.
bool UseAsDefaultSearchEngine(Profile* profile, TemplateURLService& service,
                              TemplateURL* selected) {
  if (!selected || !PersonChoosesDefaultSearch(service)) {
    return false;
  }
  if (service.GetDefaultSearchProvider() != selected) {
    if (!service.CanMakeDefault(selected)) {
      return false;
    }
    service.SetUserSelectedDefaultSearchProvider(selected);
  }
  aux::shared_browser_settings::SetDefaultSearchEngine(profile, selected->data());
  return true;
}
}  // namespace

struct ImportService::Job {
  base::DictValue state;
  std::string extension, source, archive;
  std::string source_profile;
  std::set<std::string> requested_kinds;
  mojo::Remote<user_data_importer::mojom::BookmarkHtmlParser> parser;
  bool firefox = false, cancelled = false;
  bool firefox_search_read = false;
  base::DictValue firefox_search;
  base::CallbackListSubscription search_service_loaded;
  bool native_webui = false;
  mutable base::OnceCallback<void(bool)> native_completed;
  uint16_t firefox_items = user_data_importer::ALL;
  bool safari_passwords = false;
  bool safari_passwords_done = false;
  std::string safari_passwords_archive;
  bool skip_bookmarks = false;
  bool skip_spaces = false;
  // Firefox-family passwords, read with the primary password when one is set.
  bool firefox_passwords = false;
  bool firefox_passwords_done = false;
  // The primary password sheet is open; its answer still decides the job.
  // Running `close_primary_password` closes it unanswered.
  bool asking_primary_password = false;
  base::OnceClosure close_primary_password;
  // Zen's workspaces: as Spaces, with their open tabs when `zen_tabs`.
  bool zen_spaces = false;
  bool zen_create_spaces = false;
  bool zen_tabs = false;
  // The Space an Aside profile became: its bookmarks become that Space's.
  std::string bookmark_space;
  bool new_group = false;
  // This job made the Space group it imports into.
  bool created_group = false;
  bool open_tabs = false;
  base::WeakPtr<Profile> report_profile;
  std::unique_ptr<SafariImport> safari_import;
  std::unique_ptr<FirefoxImport> firefox_import;
  // Bookmarks alone, from a bookmarks HTML file (`archive`), or from Safari's
  // own bookmarks read where Safari keeps them.
  bool bookmarks_html = false;
  bool safari_direct = false;
  std::unique_ptr<SafariBookmarks> safari_bookmarks;
  // The Space of the window the import was started from: those bookmarks go
  // to its list.
  std::string caller_space;
  base::FilePath path;
  std::vector<std::string> categories;
  size_t category = 0, row = 0;
  int imported = 0;
  base::ListValue rows;
  base::ListValue snapshots;
  bool chromium_staged = false;
  bool import_extensions = false;
  bool chromium_secrets_started = false;
  bool chromium_secrets_completed = false;
  // A job that ends (cancelled, or its service gone) takes its sheet along.
  ~Job() {
    if (close_primary_password) std::move(close_primary_password).Run();
  }
};
ImportService* ImportService::Get(Profile* profile) {
  auto* service = static_cast<ImportService*>(profile->GetUserData(kService));
  if (service) {
    return service;
  }
  auto owned = std::make_unique<ImportService>(profile);
  auto* result = owned.get();
  profile->SetUserData(kService, std::move(owned));
  return result;
}
ImportService::ImportService(Profile* profile)
    : profile_(profile->GetWeakPtr()) {}
ImportService::~ImportService() = default;
base::ListValue ImportService::PublicSources() const {
  auto result = sources_.Clone();
  for (auto& source : result) {
    const auto* id = source.GetDict().FindString("id");
    const bool file_import = id && IsFileSource(*id);
    if (id && *id == "atlas")
      source.GetDict().Set("id", "chatgpt-atlas");
    if (file_import)
      source.GetDict().Set("requiresFileImport", true);
    else
      source.GetDict().Remove("requiresFileImport");
    // What the importer actually brings over. Safari's export is a file.
    const bool firefox = source.GetDict().FindBool("nativeFirefox").value_or(false);
    const auto* categories = source.GetDict().FindList("categories");
    const bool passwords = categories &&
        std::ranges::find(*categories, base::Value("passwords")) != categories->end();
    base::ListValue supported;
    // Orion's export and a bookmarks file hold bookmarks alone.
    if (!id || (*id != "orion" && *id != kBookmarksFile)) {
      supported.Append("history");
    }
    supported.Append("bookmarks");
    if (!file_import) supported.Append("cookies");
    if (passwords) supported.Append("passwords");
    if (!file_import && !firefox) {
      supported.Append("extensions");
      supported.Append("tabs");
    }
    // Zen's open tabs come with its workspaces, each into its own Space.
    if (id && *id == "zen") supported.Append("tabs");
    // Arc's Spaces, Zen's workspaces and Aside's profiles become Spaces.
    if (id && (*id == "arc" || *id == "aside" || *id == "zen")) {
      supported.Append("spaces");
    }
    // The source's default search engine: a Chromium browser's own category,
    // plus the saved default of Firefox and Zen, which keep it alike.
    const bool search_engine = categories &&
        std::ranges::find(*categories, base::Value("searchEngine")) != categories->end();
    if (search_engine || firefox) supported.Append("searchEngine");
    source.GetDict().Set("supportedDataKinds", std::move(supported));
    source.GetDict().Remove("nativeFirefox");
    source.GetDict().Remove("nativeFixture");
    if (auto* profiles = source.GetDict().FindList("profiles")) {
      for (auto& profile : *profiles) {
        profile.GetDict().Remove("nativePath");
      }
    }
  }
  return result;
}
void ImportService::DidDiscover(Reply reply, base::ListValue sources) {
  // Any browser's bookmarks, exported as an HTML file: read by Chromium's
  // bookmark file parser, whatever is installed here.
  sources.Append(base::DictValue()
                     .Set("id", kBookmarksFile)
                     .Set("name", "Bookmarks file (HTML)")
                     .Set("installed", true)
                     .Set("profiles", base::ListValue())
                     .Set("categories", base::ListValue().Append("bookmarks")));
  sources_ = std::move(sources);
  discovered_ = true;
  std::move(reply).Run(base::Value(PublicSources()), "");
}
std::string ImportService::StartChromiumWebUIImport(
    std::string source, const base::DictValue& selected,
    base::OnceCallback<void(bool)> completed) {
  const auto* path = selected.FindString("nativePath");
  if (!profile_ || !path) return {};
  auto job = std::make_unique<Job>();
  job->source = std::move(source);
  job->path = base::FilePath(*path);
  if (const auto* id = selected.FindString("id")) job->source_profile = *id;
  // A full current-profile import, without preferences.
  job->categories = {"bookmarks", "history", "cookies"};
  job->requested_kinds = {"bookmarks", "history", "cookies", "extensions"};
  job->import_extensions = true;
  job->native_webui = true;
  job->native_completed = std::move(completed);
  const auto id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  job->state.Set("jobId", id);
  job->state.Set("sourceId", job->source);
  job->state.Set("status", "queued");
  job->state.Set("completed", 0);
  job->state.Set("total", static_cast<int>(job->categories.size()));
  jobs_.emplace(id, std::move(job));
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&ImportService::Next, weak_.GetWeakPtr(), id));
  return id;
}
void ImportService::CancelChromiumWebUIImport(const std::string& id) {
  const auto found = jobs_.find(id);
  if (found == jobs_.end() || !found->second->native_webui) return;
  auto& job = *found->second;
  job.native_completed.Reset();
  job.cancelled = true;
  job.rows.clear();
  job.snapshots.clear();
  job.parser.reset();
}
void ImportService::Invoke(std::string method,
                           base::ListValue args,
                           std::string extension,
                           std::string space,
                           Reply reply) {
  auto error = [&](std::string reason) {
    std::move(reply).Run(std::nullopt, std::move(reason));
  };
  if (!profile_ || profile_->IsOffTheRecord()) {
    error("Import is unavailable in private browsing");
    return;
  }
  if (method == "getImportSources") {
    if (!args.empty()) {
      error("This method takes no arguments");
      return;
    }
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock()}, base::BindOnce(&DiscoverSources),
        base::BindOnce(&ImportService::DidDiscover, weak_.GetWeakPtr(),
                       std::move(reply)));
    return;
  }
  if (method == "getCompletedImports") {
    if (!args.empty()) {
      error("This method takes no arguments");
      return;
    }
    // Each as the pages name an import target: the public source id, then the
    // source profile where the source has profiles.
    base::ListValue completed;
    const auto* prefs = profile_->GetPrefs();
    const base::ListValue none;
    for (const auto& row : prefs->FindPreference(kCompletedImports)
                               ? prefs->GetList(kCompletedImports)
                               : none) {
      const auto* source = row.is_dict() ? row.GetDict().FindString("sourceId") : nullptr;
      const auto* source_profile = row.is_dict() ? row.GetDict().FindString("profileId") : nullptr;
      if (!source || source->empty()) continue;
      const auto* kinds = row.GetDict().FindList("dataKinds");
      if (!kinds || kinds->empty()) {
        // Old receipts never distinguished a partial import from a full one.
        continue;
      }
      std::string target = *source == "atlas" ? "chatgpt-atlas" : *source;
      if (source_profile && !source_profile->empty()) target += ":" + *source_profile;
      completed.Append(base::DictValue()
                           .Set("targetId", std::move(target))
                           .Set("dataKinds", kinds->Clone()));
    }
    std::move(reply).Run(base::Value(std::move(completed)), "");
    return;
  }
  if (method == "getImportProgress" || method == "cancelImport") {
    if (args.size() == 1 && args[0].is_string()) {
      if (const auto group = group_jobs_.find(args[0].GetString());
          group != group_jobs_.end() && group->second) {
        group->second->Invoke(std::move(method), std::move(args), std::move(extension),
                              std::move(space), std::move(reply));
        return;
      }
    }
    if (args.size() != 1 || !args[0].is_string() ||
        !jobs_.contains(args[0].GetString()) ||
        jobs_.at(args[0].GetString())->extension != extension) {
      error("Import job was not found for this caller");
      return;
    }
    auto& job = *jobs_.at(args[0].GetString());
    if (method == "cancelImport") {
      if (job.state.FindString("status") &&
          (*job.state.FindString("status") == "running" ||
           *job.state.FindString("status") == "queued")) {
        job.cancelled = true;
        job.asking_primary_password = false;
        if (job.close_primary_password) std::move(job.close_primary_password).Run();
        if (job.safari_import) {
          job.safari_import->Cancel();
          std::move(reply).Run(base::Value(), "");
          return;
        }
        if (job.firefox_import) {
          job.firefox_import->Cancel();
          std::move(reply).Run(base::Value(), "");
          return;
        }
        job.rows.clear();
        job.snapshots.clear();
        job.parser.reset();
        job.safari_bookmarks.reset();
        job.archive.clear();
        job.state.Set("status", "cancelled");
        job.state.Set("importedRows", job.imported);
        Emit(job);
      }
      std::move(reply).Run(base::Value(), "");
    } else {
      std::move(reply).Run(base::Value(extension == "native-import-webui"
          ? job.state.Clone() : PublicJob(job.state)), "");
    }
    return;
  }
  if (method != "startImport" || args.size() != 1 || !args[0].is_dict() ||
      !discovered_) {
    error("Choose a discovered source before starting an import");
    return;
  }
  const auto& options = args[0].GetDict();
  const auto *source_id = options.FindString("sourceId"),
             *profile_id = options.FindString("sourceProfileId");
  std::string internal_source_id;
  if (source_id && *source_id == "chatgpt-atlas") {
    internal_source_id = "atlas";
    source_id = &internal_source_id;
  }
  // No dataKinds means a full import; a list means a partial one.
  const bool has_kinds = options.Find("dataKinds") != nullptr;
  const bool has_categories = options.Find("categories") != nullptr;
  const auto* categories = has_kinds ? options.FindList("dataKinds")
                                   : options.FindList("categories");
  // Omitting dataKinds is a full import; a list names what the person ticked.
  // The old categories alias is for the internal import page only.
  const bool internal_categories = extension == "native-import-webui";
  std::set<std::string> kinds;
  if (has_kinds && categories) {
    for (const auto& value : *categories) {
      if (value.is_string()) kinds.insert(value.GetString());
    }
  }
  const auto* destination = options.FindString("destination");
  const bool kinds_valid =
      !kinds.empty() && kinds.size() == categories->size() &&
      std::ranges::all_of(kinds, [](const std::string& kind) {
        return kind == "bookmarks" || kind == "history" || kind == "cookies" ||
               kind == "passwords" || kind == "extensions" || kind == "spaces" ||
               kind == "searchEngine" || kind == "tabs";
      });
  if (!source_id || (has_kinds && has_categories) ||
      (has_categories && !internal_categories) ||
      (has_kinds && !kinds_valid) ||
      (destination && *destination != "merge" && *destination != "group") ||
      (has_categories &&
       (!categories || categories->empty() || categories->size() > 6))) {
    error(internal_categories
              ? "Choose a source and an unambiguous supported data-kind list"
              : "Invalid import options");
    return;
  }
  const base::DictValue *source = nullptr, *selected = nullptr;
  for (const auto& row : sources_) {
    if (row.GetDict().FindString("id") &&
        *row.GetDict().FindString("id") == *source_id) {
      source = &row.GetDict();
    }
  }
  if (!profile_id && source) {
    if (const auto* profiles = source->FindList("profiles");
        profiles && profiles->size() == 1) {
      profile_id = (*profiles)[0].GetDict().FindString("id");
    }
  }
  const bool file_source = IsFileSource(*source_id);
  if (!profile_id && !file_source) {
    const auto* reason = source ? source->FindString("unsupportedReason") : nullptr;
    error(reason ? *reason : "Choose a source profile before importing");
    return;
  }
  if (source && profile_id && source->FindBool("installed").value_or(false)) {
    if (const auto* profiles = source->FindList("profiles")) {
      for (const auto& row : *profiles) {
        if (row.GetDict().FindString("id") &&
            *row.GetDict().FindString("id") == *profile_id) {
          selected = &row.GetDict();
        }
      }
    }
  }
  if (!source || !source->FindBool("installed").value_or(false) ||
      (!file_source && (!selected || !selected->FindString("nativePath")))) {
    error("Selected source profile is unavailable");
    return;
  }
  const bool list_kinds = has_kinds;
  if (!has_categories) categories = source->FindList("categories");
  if (!categories || categories->empty() || categories->size() > 6) {
    error("No supported data kinds are available for this source");
    return;
  }
  auto job = std::make_unique<Job>();
  if (const auto* file = options.FindDict("bookmarksFile")) {
    // A bookmarks HTML file: any browser's export, Orion's, or Safari's
    // File › Export › Bookmarks.
    const auto* data = file->Find("data");
    if (!file_source || options.Find("safariArchive")) {
      error("A bookmarks file is only valid for a file import");
      return;
    }
    if (!data || !data->is_blob() || data->GetBlob().empty()) {
      error("Choose a bookmarks file to import");
      return;
    }
    job->archive.assign(reinterpret_cast<const char*>(data->GetBlob().data()),
                        data->GetBlob().size());
    job->bookmarks_html = true;
  } else if (*source_id == "safari" && !options.Find("safariArchive") &&
             source->FindBool("readsBookmarks").value_or(false)) {
    // No export: Safari's bookmarks are read where Safari keeps them.
    job->safari_direct = true;
  } else if (*source_id == "orion" || *source_id == kBookmarksFile) {
    error("Choose a bookmarks file to import");
    return;
  } else if (*source_id == "safari") {
    const auto* archive = options.FindDict("safariArchive");
    // Only nonempty binary data; fileName is optional.
    const auto* data = archive ? archive->Find("data") : nullptr;
    if (!data) {
      error("Safari import requires safariArchive.data");
      return;
    }
    if (data->is_blob() && !data->GetBlob().empty()) {
      job->archive.assign(reinterpret_cast<const char*>(data->GetBlob().data()),
                          data->GetBlob().size());
    } else if (internal_categories && data->is_list() &&
               !data->GetList().empty()) {
      job->archive.reserve(data->GetList().size());
      for (const auto& byte : data->GetList()) {
        if (!byte.is_int() || byte.GetInt() < 0 || byte.GetInt() > 255) {
          error("Safari ZIP contains invalid binary data");
          return;
        }
        job->archive.push_back(static_cast<char>(byte.GetInt()));
      }
    } else {
      error("Safari import requires safariArchive.data");
      return;
    }
  } else {
    if (options.Find("safariArchive")) {
      error("Archive data is only valid for Safari import");
      return;
    }
    job->path = base::FilePath(*selected->FindString("nativePath"));
  }
  if (job->path == profile_->GetPath()) {
    error("Source and destination profiles must differ");
    return;
  }
  // A bookmarks file, and Safari read without its export, hold bookmarks alone.
  const bool bookmarks_only = job->bookmarks_html || job->safari_direct;
  if (bookmarks_only && list_kinds &&
      (kinds.size() != 1 || !kinds.contains("bookmarks"))) {
    error(job->bookmarks_html
              ? "A bookmarks file brings over bookmarks only"
              : "Without its export file, only Safari's bookmarks come over");
    return;
  }
  job->caller_space = std::move(space);
  job->firefox = source->FindBool("nativeFirefox").value_or(false);
  if (list_kinds) {
    job->firefox_items = user_data_importer::NONE;
    if (kinds.contains("history")) job->firefox_items |= user_data_importer::HISTORY;
    if (kinds.contains("bookmarks")) job->firefox_items |= user_data_importer::FAVORITES;
    if (kinds.contains("cookies")) job->firefox_items |= user_data_importer::COOKIES;
  }
  job->extension = extension;
  job->import_extensions =
      !internal_categories && (!list_kinds || kinds.contains("extensions"));
  job->new_group = destination && *destination == "group";
  job->skip_bookmarks = list_kinds && !kinds.contains("bookmarks");
  job->skip_spaces = list_kinds && !kinds.contains("spaces");
  job->open_tabs = kinds.contains("tabs") && !file_source && !job->firefox;
  if (job->firefox && !internal_categories) {
    const auto* offered = source->FindList("categories");
    job->firefox_passwords =
        (!list_kinds || kinds.contains("passwords")) && offered &&
        std::ranges::contains(*offered, base::Value("passwords"));
    if (*source_id == "zen") {
      job->zen_create_spaces = !job->skip_spaces;
      job->zen_tabs = kinds.contains("tabs");
      job->zen_spaces = job->zen_create_spaces || job->zen_tabs;
    }
  }
  if (*source_id == "safari" && !bookmarks_only &&
      (!list_kinds || kinds.contains("passwords")) && !internal_categories) {
    job->safari_passwords = true;
    job->safari_passwords_archive = job->archive;
  }
  job->source = *source_id;
  if (profile_id) job->source_profile = *profile_id;
  for (const auto& category : *categories) {
    if (!internal_categories && category.is_string() &&
        category.GetString() == "preferences") {
      continue;
    }
    if (bookmarks_only && category.is_string() &&
        category.GetString() != "bookmarks") {
      continue;
    }
    // A list narrows the source's own order; Arc's Spaces arrive with its
    // bookmarks. Preferences aren't ticked.
    if (category.is_string() && list_kinds && !internal_categories) {
      const auto& name = category.GetString();
      if (!kinds.contains(name) &&
          !(name == "bookmarks" && kinds.contains("spaces"))) {
        continue;
      }
    }
    if (!category.is_string() ||
        std::ranges::find(*source->FindList("categories"), category) ==
            source->FindList("categories")->end()) {
      error(
          "Selected category requires a native migrator unavailable in this "
          "build");
      return;
    }
    if (std::ranges::find(job->categories, category.GetString()) ==
        job->categories.end()) {
      job->categories.push_back(category.GetString());
    }
  }
  job->requested_kinds = list_kinds
                             ? kinds
                             : std::set<std::string>(job->categories.begin(),
                                                     job->categories.end());
  if (job->import_extensions && !list_kinds && !file_source && !job->firefox) {
    job->requested_kinds.insert("extensions");
  }
  if (!list_kinds && !internal_categories &&
      (*source_id == "arc" || *source_id == "aside" || *source_id == "zen")) {
    job->requested_kinds.insert("spaces");
  }
  if (!job->safari_passwords && job->source == "safari") {
    job->requested_kinds.erase("passwords");
  }
  const auto id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  job->state.Set("jobId", id);
  job->state.Set("sourceId", *source_id);
  if (profile_id && !profile_id->empty())
    job->state.Set("sourceProfileId", *profile_id);
  job->state.Set("status", "queued");
  if (*source_id == "safari") job->state.Set("progress", 0.0);
  job->state.Set("completed", 0);
  job->state.Set("total", static_cast<int>(job->categories.size()));
  // startImport answers with the job id alone.
  auto result = internal_categories ? job->state.Clone()
      : base::DictValue().Set("jobId", id);
  const bool new_group = job->new_group;
  const auto name = base::UTF8ToUTF16(*source->FindString("name"));
  jobs_.emplace(id, std::move(job));
  std::move(reply).Run(base::Value(std::move(result)), "");
  if (new_group) {
    ProfileManager::CreateMultiProfileAsync(
        name, profiles::GetPlaceholderAvatarIndex(), false,
        base::BindOnce(&ImportService::DidCreateGroup, weak_.GetWeakPtr(), id));
    return;
  }
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&ImportService::Next, weak_.GetWeakPtr(), id));
}
// Its own Space group is a profile of its own: the job moves there, and keeps
// reporting to the page that started it.
void ImportService::DidCreateGroup(std::string id, Profile* profile) {
  if (!profile_ || !jobs_.contains(id)) {
    return;
  }
  if (!profile) {
    FailJob(id, "Destination group could not be created");
    return;
  }
  auto* target = Get(profile);
  auto job = std::move(jobs_.extract(id).mapped());
  job->created_group = true;
  job->report_profile = profile_;
  group_jobs_.emplace(id, target->weak_.GetWeakPtr());
  target->jobs_.emplace(id, std::move(job));
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&ImportService::Next, target->weak_.GetWeakPtr(), id));
}
void ImportService::Emit(const Job& job) {
  if (job.native_webui) {
    const auto* state = job.state.FindString("status");
    if (job.native_completed && state &&
        (*state == "succeeded" || *state == "failed")) {
      const bool succeeded = *state == "succeeded";
      auto completed = std::move(job.native_completed);
      std::move(completed).Run(succeeded);
    }
    return;  // The real completion may retire this native owner/profile.
  }
  if (!profile_ || job.extension.empty() ||
      job.extension == "native-import-webui") {
    return;
  }
  base::ListValue args;
  args.Append(PublicJob(job.state));
  auto* report = job.report_profile ? job.report_profile.get() : profile_.get();
  auto event = std::make_unique<extensions::Event>(
      extensions::events::AUXBROWSERIMPORT_PROGRESS,
      "auxBrowserImport.onImportProgress",
      base::MakeRefCounted<extensions::EventArgs>(std::move(args)), report);
  extensions::EventRouter::Get(report)
      ->DispatchEventToExtension(job.extension, std::move(event));
  const auto* status = job.state.FindString("status");
  if (job.created_group && status && (*status == "failed" || *status == "cancelled")) {
    // Posted: callers still hold this job.
    if (const auto* id = job.state.FindString("jobId")) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(&ImportService::RetireEmptyGroup,
                                    weak_.GetWeakPtr(), *id));
    }
  }
}
// An import into its own Space group that failed or was cancelled with
// nothing brought over leaves no empty group behind: the job goes
// back to the profile that started it, which still answers for it, and the
// group this job made is deleted. A group that received anything stays, and
// so does one a whole-browser importer (Safari, Firefox) had begun writing
// to, since what those landed is not counted here.
void ImportService::RetireEmptyGroup(std::string id) {
  const auto found = jobs_.find(id);
  if (!profile_ || found == jobs_.end()) return;
  auto& job = *found->second;
  const auto* status = job.state.FindString("status");
  if (!job.created_group || !job.report_profile || job.imported != 0 ||
      job.safari_import || job.firefox_import || !status ||
      (*status != "failed" && *status != "cancelled")) {
    return;
  }
  auto* origin = Get(job.report_profile.get());
  auto node = jobs_.extract(found);
  node.mapped()->created_group = false;
  node.mapped()->report_profile = nullptr;
  origin->group_jobs_.erase(id);
  origin->jobs_.insert(std::move(node));
  g_browser_process->profile_manager()->GetDeleteProfileHelper()
      .MaybeScheduleProfileForDeletion(profile_->GetPath(), base::DoNothing(),
                                       ProfileMetrics::DELETE_PROFILE_USER_MANAGER);
}
void ImportService::Next(std::string id) {
  if (!profile_ || !jobs_.contains(id)) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (job.cancelled) {
    return;
  }
  // Safari's export ZIP, through Chromium's Safari data importer.
  if (job.source == "safari" && !job.bookmarks_html && !job.safari_direct) {
    if (job.safari_passwords && !job.safari_passwords_done) {
      job.safari_passwords_done = true;
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE, {base::MayBlock()},
          base::BindOnce(&ReadSafariArchive, std::move(job.safari_passwords_archive),
                         "passwords"),
          base::BindOnce(&ImportService::DidReadSafariPasswords, weak_.GetWeakPtr(), id));
      return;
    }
    const bool import_bookmarks =
        std::ranges::contains(job.categories, "bookmarks");
    const bool import_history = std::ranges::contains(job.categories, "history");
    if (!import_bookmarks && !import_history) {
      DidUpdateNativeImport(id, "succeeded", "", 1.0, "");
    } else if (!job.safari_import) {
      job.safari_import = std::make_unique<SafariImport>(
          profile_.get(), import_bookmarks, import_history,
          base::BindRepeating(&ImportService::DidUpdateNativeImport,
                              weak_.GetWeakPtr(), id));
      job.safari_import->Start(std::move(job.archive));
    }
    return;
  }
  // Every Firefox-family source (Firefox, Zen): the same profile format, so
  // the same importer and the same cookie worker.
  if (job.firefox && job.extension != "native-import-webui") {
    if (job.firefox_passwords && !job.firefox_passwords_done) {
      job.firefox_passwords_done = true;
      job.state.Set("status", "running");
      job.state.Set("currentDataKind", "passwords");
      Emit(job);
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE, {base::MayBlock()},
          base::BindOnce(
              [](base::FilePath path) { return ReadFirefoxPasswords(path, {}); },
              job.path),
          base::BindOnce(&ImportService::DidReadFirefoxPasswords,
                         weak_.GetWeakPtr(), id));
      return;
    }
    if (job.zen_spaces) {
      job.zen_spaces = false;
      job.state.Set("status", "running");
      job.state.Set("currentDataKind", "spaces");
      Emit(job);
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE, {base::MayBlock()},
          base::BindOnce(&ReadZenSpaces, job.path, job.zen_tabs),
          base::BindOnce(&ImportService::DidReadZenSpaces, weak_.GetWeakPtr(), id));
      return;
    }
    if (!job.firefox_search_read &&
        std::ranges::contains(job.requested_kinds, "searchEngine")) {
      job.firefox_search_read = true;
      Emit(job);
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE, {base::MayBlock()},
          base::BindOnce(&ReadFirefoxSearchEngine, job.path),
          base::BindOnce(&ImportService::DidReadFirefoxSearchEngine,
                         weak_.GetWeakPtr(), id));
      return;
    }
    if (job.firefox_items == user_data_importer::NONE) {
      DidUpdateNativeImport(id, "succeeded", "", 1.0, "");
      return;
    }
    if (!job.firefox_import) {
      job.firefox_import = std::make_unique<FirefoxImport>(
          profile_.get(), std::optional<base::FilePath>(job.path),
          job.firefox_items,
          base::BindRepeating(&ImportService::DidUpdateNativeImport,
                              weak_.GetWeakPtr(), id));
      job.firefox_import->Start();
    }
    return;
  }
  if (job.category == job.categories.size()) {
    if (job.open_tabs) {
      job.open_tabs = false;
      auto runner = base::ThreadPool::CreateSequencedTaskRunner({base::MayBlock()});
      runner->PostTaskAndReplyWithResult(
          FROM_HERE,
          base::BindOnce(&ReadSessionTabs,
                         base::MakeRefCounted<sessions::CommandStorageBackend>(
                             runner, job.path,
                             sessions::CommandStorageManager::SessionType::kSessionRestore,
                             nullptr)),
          base::BindOnce(&ImportService::DidReadTabs, weak_.GetWeakPtr(), id));
      return;
    }
    job.archive.clear();
    job.snapshots.clear();
    RecordCompleted(job);
    job.state.Set("status", "succeeded");
    job.state.Set("progress", 1.0);
    job.state.Remove("currentDataKind");
    job.state.Set("importedRows", job.imported);
    Emit(job);
    return;
  }
  job.state.Set("status", "running");
  job.state.Set("category", job.categories[job.category]);
  if (!job.firefox && !job.chromium_staged) {
    // Starting, then reading: 0.02 and 0.1, with no per-row progress.
    job.state.Set("progress", 0.02);
    Emit(job);
    job.state.Set("progress", 0.1);
  }
  if (job.bookmarks_html || job.safari_direct) {
    job.state.Set("currentDataKind", "bookmarks");
  }
  Emit(job);
  if (job.bookmarks_html) {
    job.chromium_staged = true;
    DidRead(id, base::DictValue().Set("bookmarkHTML", std::move(job.archive)));
    return;
  }
  if (job.safari_direct) {
    job.chromium_staged = true;
    job.safari_bookmarks = std::make_unique<SafariBookmarks>(
        profile_.get(), base::BindOnce(&ImportService::DidReadSafariBookmarks,
                                       weak_.GetWeakPtr(), id));
    job.safari_bookmarks->Start();
    return;
  }
  if (!job.firefox && job.source != "safari") {
    if (!job.chromium_staged) {
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE, {base::MayBlock()},
          base::BindOnce(&ReadChromiumMigrationSnapshot, job.path, job.source,
                         job.categories, job.import_extensions,
                         !job.skip_bookmarks),
          base::BindOnce(&ImportService::DidStageChromium, weak_.GetWeakPtr(), id));
    } else if (job.extension != "native-import-webui" &&
               job.categories[job.category] == "cookies") {
      if (!job.chromium_secrets_started) {
        ApplyChromiumCookies(id);
      }
    } else {
      auto data = std::move(job.snapshots[job.category].GetDict());
      DidRead(id, std::move(data));
    }
    return;
  }
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock()},
      base::BindOnce(&ReadAuthorizedCategory, job.path, job.firefox, job.source,
                     job.categories[job.category]),
      base::BindOnce(&ImportService::DidRead, weak_.GetWeakPtr(), id));
}
// They load when opened, like a restored session: 200 pages stay quiet. A new
// Space group has no window yet.
void ImportService::DidReadTabs(
    std::string id,
    std::vector<sessions::SerializedNavigationEntry> tabs) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (!tabs.empty()) {
    BrowserWindowInterface* browser =
        ProfileBrowserCollection::GetForProfile(profile_.get())
            ->FindTabbedBrowser();
    if (!browser) {
      browser = chrome::OpenEmptyWindow(profile_.get(), false);
    }
    for (const auto& tab : tabs) {
      chrome::AddRestoredTab(browser, base::span_from_ref(tab),
                             browser->GetTabStripModel()->count(), 0,
                             std::string(), std::nullopt, /*select=*/false,
                             /*pin=*/false, base::TimeTicks(), base::Time(),
                             nullptr, sessions::SerializedUserAgentOverride(),
                             {}, /*from_session_restore=*/false, std::nullopt);
    }
    job.imported += static_cast<int>(tabs.size());
  }
  Next(std::move(id));
}
// A finished import is remembered by its source and source profile, in the
// profile it landed in and, for a new Space group, the one that started it:
// getCompletedImports answers from the profile of the page that asks.
void ImportService::RecordCompleted(const Job& job) {
  for (Profile* profile : {profile_.get(), job.report_profile.get()}) {
    if (!profile || !profile->GetPrefs()->FindPreference(kCompletedImports)) {
      continue;
    }
    ScopedListPrefUpdate update(profile->GetPrefs(), kCompletedImports);
    auto previous = std::ranges::find_if(*update, [&](const base::Value& row) {
      const auto* entry = row.GetIfDict();
      const auto* source = entry ? entry->FindString("sourceId") : nullptr;
      const auto* target = entry ? entry->FindString("profileId") : nullptr;
      return source && target && *source == job.source &&
             *target == job.source_profile;
    });
    const auto* skipped = job.state.FindList("skippedDataKinds");
    base::ListValue completed;
    if (previous != update->end()) {
      if (const auto* kinds = previous->GetDict().FindList("dataKinds")) {
        completed = kinds->Clone();
      }
    }
    for (const auto& kind : job.requested_kinds) {
      const base::Value value(kind);
      if ((!skipped || !std::ranges::contains(*skipped, value)) &&
          !std::ranges::contains(completed, value)) {
        completed.Append(kind);
      }
    }
    if (completed.empty()) {
      continue;
    }
    if (previous != update->end()) {
      previous->GetDict().Set("dataKinds", std::move(completed));
    } else if (update->size() < 128) {
      update->Append(base::DictValue()
                         .Set("sourceId", job.source)
                         .Set("profileId", job.source_profile)
                         .Set("dataKinds", std::move(completed)));
    }
  }
}
void ImportService::DidUpdateNativeImport(std::string id, std::string state,
                                    std::string current_data_kind,
                                    double progress, std::string error) {
  if (!profile_ || !jobs_.contains(id)) return;
  auto& job = *jobs_.at(id);
  if (job.cancelled && state != "cancelled") return;
  // Safari's and Firefox's importers end here.
  if (state == "succeeded" && job.firefox && job.firefox_search_read) {
    auto* service = TemplateURLServiceFactory::GetForProfile(profile_.get());
    if (service && !service->loaded()) {
      job.search_service_loaded = service->RegisterOnLoadedCallback(
          base::BindOnce(&ImportService::DidUpdateNativeImport,
                         weak_.GetWeakPtr(), id, std::move(state),
                         std::move(current_data_kind), progress,
                         std::move(error)));
      service->Load();
      return;
    }
    auto& engine = job.firefox_search;
    TemplateURL* selected = nullptr;
    if (service && PersonChoosesDefaultSearch(*service) && !engine.empty()) {
      if (!engine.FindList("_urls") ||
          engine.FindBool("_isAppProvided").value_or(false) ||
          engine.FindBool("_isConfigEngine").value_or(false)) {
        selected = FirefoxBuiltinEngine(*service, engine);
      }
      if (!selected) {
        if (auto custom = FirefoxCustomEngine(engine)) {
          // An installed keyword can already point somewhere different.
          for (TemplateURL* existing : service->GetTemplateURLs()) {
            if (existing->url() == custom->url() &&
                existing->search_url_post_params() ==
                    custom->search_url_post_params) {
              selected = existing;
              break;
            }
          }
          if (!selected) {
            // Its keyword is the host, which an engine here may already use.
            selected = aux::shared_browser_settings::AddSearchEngineWithAvailableKeyword(
                service, std::move(*custom));
          }
        }
      }
    }
    if (!service || !UseAsDefaultSearchEngine(profile_.get(), *service, selected)) {
      SkipSearchEngine(id);
    }
  }
  if (state == "succeeded") RecordCompleted(job);
  job.state.Set("status", std::move(state));
  job.state.Set("progress", progress);
  if (current_data_kind.empty()) job.state.Remove("currentDataKind");
  else job.state.Set("currentDataKind", std::move(current_data_kind));
  if (error.empty()) job.state.Remove("error");
  else job.state.Set("error", std::move(error));
  Emit(job);
}
void ImportService::DidStageChromium(std::string id, base::DictValue data) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  if (const auto* error = data.FindString("error")) {
    FailJob(id, *error);
    return;
  }
  auto& job = *jobs_.at(id);
  auto* snapshots = data.FindList("snapshots");
  if (!snapshots || snapshots->size() != job.categories.size() ||
      !std::ranges::all_of(*snapshots, [](const base::Value& value) {
        return value.is_dict();
      })) {
    FailJob(id, "Source snapshot did not complete");
    return;
  }
  job.snapshots = std::move(*snapshots);
  // A category the source couldn't hand over (sign-ins when the Keychain
  // prompt is denied) is skipped; the rest of the import still commits.
  base::ListValue skipped;
  for (size_t index = 0; index < job.categories.size(); ++index) {
    if (const auto* reason = job.snapshots[index].GetDict().FindString("skipped")) {
      skipped.Append(job.categories[index]);
      job.state.Set("skippedReason", *reason);
    }
  }
  if (!skipped.empty()) {
    job.state.Set("skippedDataKinds", std::move(skipped));
  }
  if (job.import_extensions) {
    if (const auto* imports = data.FindList("extensions")) {
      InstallChromiumExtensions(profile_.get(), *imports);
    }
  }
  job.chromium_staged = true;
  Next(id);
}
void ImportService::DidRead(std::string id, base::DictValue data) {
  if (!profile_ || !jobs_.contains(id)) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (job.cancelled) {
    return;
  }
  auto fail = [&](std::string error) { FailJob(id, std::move(error)); };
  if (const auto* error = data.FindString("error")) {
    fail(*error);
    return;
  }
  if (auto* passwords = data.FindList("passwords")) {
    WritePasswords(profile_.get(), std::move(*passwords),
                   base::BindOnce(&ImportService::DidWritePasswords, weak_.GetWeakPtr(), id));
    return;
  }
  if (const auto* engine = data.FindDict("searchEngine")) {
    // The source had none of the person's own: already reported skipped.
    if (data.FindString("skipped")) {
      CompleteCategory(id);
      return;
    }
    // Engines load on first use, as on the Firefox path.
    auto* service = TemplateURLServiceFactory::GetForProfile(profile_.get());
    if (service && !service->loaded()) {
      job.search_service_loaded = service->RegisterOnLoadedCallback(base::BindOnce(
          &ImportService::DidRead, weak_.GetWeakPtr(), id, std::move(data)));
      service->Load();
      return;
    }
    if (!ApplySearchEngine(*engine)) {
      SkipSearchEngine(id);
    }
    CompleteCategory(id);
    return;
  }
  if (job.skip_spaces) {
    data.Remove("spaces");
    data.Remove("arcSidebarBookmarks");
  }
  if (job.skip_bookmarks) {
    if (auto* bookmarks = data.FindList("bookmarks")) {
      bookmarks->clear();
    }
  }
  if (const auto* html = data.FindString("bookmarkHTML")) {
    job.parser = content::ServiceProcessHost::Launch<
        user_data_importer::mojom::BookmarkHtmlParser>(
        content::ServiceProcessHost::Options()
            .WithDisplayName(u"Aux bookmark import")
            .Pass());
    job.parser.set_disconnect_handler(
        base::BindOnce(&ImportService::FailJob, weak_.GetWeakPtr(), id,
                       "Bookmarks file parser process disconnected"));
    job.parser->Parse(*html, base::BindOnce(&ImportService::DidParseBookmarks,
                                            weak_.GetWeakPtr(), id));
    return;
  }
  if (auto* cookies = data.FindList("cookies");
      cookies && job.categories[job.category] == "cookies") {
    if (const int skipped = data.FindInt("skippedRows").value_or(0); skipped > 0) {
      job.state.Set("skippedRows",
                    job.state.FindInt("skippedRows").value_or(0) + skipped);
    }
    job.rows = std::move(*cookies);
    job.row = 0;
    ApplySecret(id);
    return;
  }
  if (auto* visits = data.FindList("visits")) {
    job.rows = std::move(*visits);
    job.row = 0;
    ApplyHistory(id);
    return;
  }
  if (auto* prefs = data.FindDict("preferences")) {
    auto* target = profile_->GetPrefs();
    for (auto [key, value] : *prefs) {
      const auto* preference = target->FindPreference(key);
      if (preference && !preference->IsManaged() &&
          preference->GetType() == value.type()) {
        if (key == "homepage" &&
            (!value.is_string() ||
             !GURL(value.GetString()).SchemeIsHTTPOrHTTPS())) {
          continue;
        }
        target->Set(key, value);
        ++job.imported;
      }
    }
    CompleteCategory(id);
    return;
  }
  if (auto* found = data.FindDict("spaces")) {
    auto spaces = std::move(*found);
    data.Remove("spaces");
    if (!job.chromium_staged || job.extension == "native-import-webui") {
      DidImportSpaces(id, std::move(data), std::nullopt);
    } else if (job.source == "aside") {
      // An Aside profile's pinned tabs are its Space's pins; its open tabs,
      // when asked for, open in that Space.
      auto runner = base::ThreadPool::CreateSequencedTaskRunner({base::MayBlock()});
      runner->PostTaskAndReplyWithResult(
          FROM_HERE,
          base::BindOnce(&ReadSessionSpaceTabs,
                         base::MakeRefCounted<sessions::CommandStorageBackend>(
                             runner, job.path,
                             sessions::CommandStorageManager::SessionType::kSessionRestore,
                             nullptr),
                         job.open_tabs),
          base::BindOnce(&ImportService::DidReadSpaceTabs, weak_.GetWeakPtr(), id,
                         std::move(spaces), std::move(data)));
    } else {
      ImportSpaces(profile_.get(), std::move(spaces), /*create_spaces=*/true,
                   base::BindOnce(&ImportService::DidImportSpaces, weak_.GetWeakPtr(),
                                  id, std::move(data)));
    }
    return;
  }
  if (profile_->GetPrefs()->FindPreference(
          bookmarks::prefs::kEditBookmarksEnabled) &&
      !profile_->GetPrefs()->GetBoolean(
          bookmarks::prefs::kEditBookmarksEnabled)) {
    fail("Bookmark editing is disabled by policy");
    return;
  }
  auto* model = BookmarkModelFactory::GetForBrowserContext(profile_.get());
  if (!model || !model->loaded()) {
    fail(
        "Destination bookmark model is not ready; retry after the profile has "
        "loaded");
    return;
  }
  if (const auto* entries = data.FindList("bookmarks")) {
    if (const int left_out = data.FindInt("leftOutBookmarks").value_or(0);
        left_out > 0) {
      job.state.Set("leftOutBookmarks",
                    job.state.FindInt("leftOutBookmarks").value_or(0) + left_out);
      job.state.Set("skippedRows",
                    job.state.FindInt("skippedRows").value_or(0) + left_out);
    }
    if (job.chromium_staged && job.extension != "native-import-webui") {
      const bookmarks::BookmarkNode* space_folder = nullptr;
      if (auto* owner = aux::organization::OrganizationProfileServiceFactory::
              GetForProfileIfExists(profile_.get());
          !job.bookmark_space.empty() && owner && owner->model() &&
          job.bookmark_space != aux::SpaceBookmarksHome(*profile_)) {
        const auto& spaces = owner->model()->snapshot().spaces;
        if (const auto space = spaces.find(job.bookmark_space); space != spaces.end()) {
          space_folder = aux::EnsureSpaceBookmarkFolder(
              *model, job.bookmark_space, base::UTF8ToUTF16(space->second.name));
        }
      }
      // A file's bookmarks, and Safari's read in place, go to the Space the
      // import was started from.
      if (job.bookmarks_html || job.safari_direct) {
        space_folder =
            SpaceImportFolder(*profile_, *model, job.caller_space, job.source);
      }
      job.imported += AddCurrentProfileBookmarks(profile_.get(), model, *entries,
                                                  job.source, space_folder);
      CompleteCategory(id);
      return;
    }
    for (const auto& entry : *entries) {
      const auto& row = entry.GetDict();
      const auto *root = row.FindString("root"),
                 *title = row.FindString("title");
      if (!root || !title) {
        continue;
      }
      const auto* parent = Root(model, *root);
      if (const auto* path = row.FindList("path")) {
        for (const auto& segment : *path) {
          const auto text = base::UTF8ToUTF16(segment.GetString());
          const bookmarks::BookmarkNode* found = nullptr;
          for (const auto& child : parent->children()) {
            if (child->is_folder() && child->GetTitle() == text) {
              found = child.get();
              break;
            }
          }
          parent =
              found ? found
                    : model->AddFolder(parent, parent->children().size(), text);
        }
      }
      const auto time = Timestamp(row, "createdWindowsMicros", false);
      if (row.FindBool("folder").value_or(false)) {
        model->AddFolder(parent, parent->children().size(),
                         base::UTF8ToUTF16(*title), nullptr, time);
      } else if (const auto* url = row.FindString("url");
                 url && GURL(*url).is_valid()) {
        model->AddURL(parent, parent->children().size(),
                      base::UTF8ToUTF16(*title), GURL(*url), nullptr, time);
        ++job.imported;
      }
    }
    CompleteCategory(id);
    return;
  }
  if (const auto* entries = data.FindList("firefoxBookmarks")) {
    // Past the row limit the reader keeps the first rows in tree order and
    // counts the bookmarks it left out; the job reports them.
    if (const int left_out = data.FindInt("leftOutBookmarks").value_or(0); left_out > 0) {
      job.state.Set("leftOutBookmarks",
                    job.state.FindInt("leftOutBookmarks").value_or(0) + left_out);
      job.state.Set("skippedRows",
                    job.state.FindInt("skippedRows").value_or(0) + left_out);
    }
    // The toolbar is the bookmark bar; the menu and unfiled go to Other
    // Bookmarks; mobile to Mobile. Tags are not bookmarks (each tag is a
    // folder holding a copy of every bookmark it marks) and are left out with
    // everything under them.
    std::map<int64_t, const bookmarks::BookmarkNode*> nodes;
    std::set<int64_t> left_out;
    std::vector<const base::DictValue*> pending;
    for (const auto& entry : *entries) {
      const auto& row = entry.GetDict();
      const auto* root = row.FindString("root");
      if (!root) {
        pending.push_back(&row);
        continue;
      }
      const int64_t node = row.FindDouble("id").value_or(0);
      if (*root == "tags") left_out.insert(node);
      else nodes[node] = *root == "toolbar" ? model->bookmark_bar_node()
                         : *root == "mobile" ? model->mobile_node() : model->other_node();
    }
    for (int pass = 0; pass < 64 && !pending.empty(); ++pass) {
      size_t progress = 0;
      std::erase_if(pending, [&](const base::DictValue* row) {
        const int64_t node = row->FindDouble("id").value_or(0),
                      parent = row->FindDouble("parent").value_or(0);
        if (nodes.contains(node)) {
          ++progress;
          return true;
        }
        if (left_out.contains(parent)) {
          left_out.insert(node);
          ++progress;
          return true;
        }
        if (!nodes.contains(parent)) {
          return false;
        }
        const auto *title = row->FindString("title"),
                   *url = row->FindString("url");
        const auto* folder = nodes.at(parent);
        const auto time = Timestamp(*row, "createdUnixMicros", true);
        if (row->FindInt("type") == 2) {
          nodes[node] = model->AddFolder(
              folder, folder->children().size(),
              base::UTF8ToUTF16(title ? *title : "Imported folder"), nullptr,
              time);
        } else if (row->FindInt("type") == 1 && url && GURL(*url).is_valid() &&
                   !GURL(*url).SchemeIs("javascript")) {
          model->AddURL(folder, folder->children().size(),
                        base::UTF8ToUTF16(title ? *title : *url), GURL(*url),
                        nullptr, time);
          ++job.imported;
        }
        ++progress;
        return true;
      });
      if (progress == 0) {
        break;
      }
    }
    if (!pending.empty()) {
      fail(
          "Firefox bookmarks contain orphaned or cyclic hierarchy; imported "
          "valid rows were retained");
      return;
    }
    CompleteCategory(id);
    return;
  }
  fail("Source category did not produce valid migration records");
}

void ImportService::DidReadFirefoxSearchEngine(std::string id,
                                               base::DictValue data) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  jobs_.at(id)->firefox_search = std::move(data);
  Next(id);
}

void ImportService::DidReadSafariPasswords(std::string id, base::DictValue data) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto* rows = data.FindList("passwords");
  if (!rows) {
    // No CSV in this export: its bookmarks and history still land.
    auto& job = *jobs_.at(id);
    job.state.Set("skippedDataKinds", base::ListValue().Append("passwords"));
    if (const auto* reason = data.FindString("error")) {
      job.state.Set("skippedReason", *reason);
    }
    Next(id);
    return;
  }
  WritePasswords(profile_.get(), std::move(*rows),
                 base::BindOnce(&ImportService::DidWritePasswords, weak_.GetWeakPtr(), id));
}
void ImportService::DidWritePasswords(std::string id, int written) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto& job = *jobs_.at(id);
  job.imported += written;
  if (job.source == "safari" || job.firefox) {
    Next(id);
  } else {
    CompleteCategory(id);
  }
}
// A Chromium source's default, as Chromium stores it. Aux's own engine of the
// same prepopulated kind is used where there is one (it carries the regional
// URL), else one with the same search URL; only an engine Aux lacks is added,
// as the person's own.
bool ImportService::ApplySearchEngine(const base::DictValue& data) {
  auto* service = TemplateURLServiceFactory::GetForProfile(profile_.get());
  if (data.empty() || !service || !PersonChoosesDefaultSearch(*service)) {
    return false;
  }
  auto engine = TemplateURLDataFromDictionary(data);
  if (!engine || !TemplateURL(*engine).url_ref().SupportsReplacement(
                     service->search_terms_data())) {
    return false;
  }
  TemplateURL* selected = nullptr;
  for (TemplateURL* candidate : service->GetTemplateURLs()) {
    if (candidate->type() != TemplateURL::NORMAL) {
      continue;
    }
    if (engine->prepopulate_id > 0 &&
        candidate->prepopulate_id() == engine->prepopulate_id) {
      selected = candidate;
      break;
    }
    if (!selected && candidate->url() == engine->url() &&
        candidate->search_url_post_params() == engine->search_url_post_params) {
      selected = candidate;
    }
  }
  if (!selected) {
    // A new engine here: not the source's row, not a prepopulated one that a
    // regional list update could take away, and not replaceable.
    engine->id = kInvalidTemplateURLID;
    engine->prepopulate_id = 0;
    engine->safe_for_autoreplace = false;
    engine->GenerateSyncGUID();
    selected = aux::shared_browser_settings::AddSearchEngineWithAvailableKeyword(
        service, std::move(*engine));
  }
  return UseAsDefaultSearchEngine(profile_.get(), *service, selected);
}
void ImportService::SkipSearchEngine(const std::string& id) {
  Skip(*jobs_.at(id), "searchEngine", kSearchEngineNotTransferred);
}
void ImportService::DidReadSpaceTabs(std::string id, base::DictValue spaces,
                                     base::DictValue data, base::DictValue tabs) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  if (auto* list = spaces.FindList("spaces"); list && !list->empty()) {
    if (auto* open = tabs.FindList("tabs")) {
      list->front().GetDict().Set("tabs", std::move(*open));
    }
    if (auto* pins = tabs.FindList("pins")) spaces.Set("pins", std::move(*pins));
  }
  ImportSpaces(profile_.get(), std::move(spaces), /*create_spaces=*/true,
               base::BindOnce(&ImportService::DidImportSpaces, weak_.GetWeakPtr(), id,
                              std::move(data)));
}
void ImportService::DidImportSpaces(std::string id, base::DictValue data,
                                    std::optional<SpacesImported> imported) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto& job = *jobs_.at(id);
  auto sidebar = data.Extract("arcSidebarBookmarks");
  if (imported) {
    job.imported += imported->pages;
    if (job.source == "aside" && !imported->space_ids.empty()) {
      // Its tabs are in its Space now, not a window of their own.
      job.open_tabs = false;
      job.bookmark_space = imported->space_ids.front();
    }
  } else if (auto* bookmarks = data.FindList("bookmarks");
             bookmarks && sidebar && sidebar->is_list()) {
    // Not every Space could be written: keep Arc's sidebar as bookmark folders.
    for (auto& row : sidebar->GetList()) {
      bookmarks->Append(std::move(row));
    }
  }
  DidRead(std::move(id), std::move(data));
}
void ImportService::FailJob(std::string id, std::string error) {
  if (!profile_ || !jobs_.contains(id)) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (job.cancelled) {
    return;
  }
  job.archive.clear();
  job.rows.clear();
  job.snapshots.clear();
  job.parser.reset();
  LOG(WARNING) << "Browser import failed: " << error;
  job.state.Set("status", "failed");
  job.state.Set("error", std::move(error));
  job.state.Set("importedRows", job.imported);
  Emit(job);
}
void ImportService::DidParseBookmarks(
    std::string id,
    user_data_importer::BookmarkParser::ParsedBookmarks parsed) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  jobs_.at(id)->parser.reset();
  if (parsed.bookmarks.empty() && parsed.reading_list.empty()) {
    FailJob(id, "Bookmarks file has no bookmarks");
    return;
  }
  // As many as the history import keeps (migrator.cc): far past a real
  // library, short of a file built to exhaust memory.
  if (parsed.bookmarks.size() + parsed.reading_list.size() > 200000) {
    FailJob(id, "Bookmarks file row limit exceeded");
    return;
  }
  auto batch = BookmarkRows(parsed.bookmarks, parsed.reading_list);
  if (batch.over_limit || batch.rows.empty()) {
    FailJob(id,
            "Bookmarks file hierarchy or decoded size exceeds supported limits");
    return;
  }
  base::DictValue payload;
  payload.Set("bookmarks", std::move(batch.rows));
  if (batch.skipped > 0) {
    payload.Set("leftOutBookmarks", batch.skipped);
  }
  DidRead(id, std::move(payload));
}
void ImportService::DidReadSafariBookmarks(
    std::string id,
    std::optional<std::vector<user_data_importer::ImportedBookmarkEntry>>
        bookmarks) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  // macOS took back Full Disk Access.
  if (!bookmarks) {
    FailJob(id, "Direct Safari bookmarks unreadable");
    return;
  }
  if (bookmarks->empty()) {
    FailJob(id, "Direct Safari bookmarks empty");
    return;
  }
  if (bookmarks->size() > 200000) {
    FailJob(id, "Direct Safari bookmarks past supported limits");
    return;
  }
  auto batch = BookmarkRows(*bookmarks, {});
  if (batch.over_limit || batch.rows.empty()) {
    FailJob(id, "Direct Safari bookmarks past supported limits");
    return;
  }
  base::DictValue payload;
  payload.Set("bookmarks", std::move(batch.rows));
  if (batch.skipped > 0) {
    payload.Set("leftOutBookmarks", batch.skipped);
  }
  DidRead(id, std::move(payload));
}
void ImportService::ApplyChromiumCookies(std::string id) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto& job = *jobs_.at(id);
  using PreparedCookie = std::pair<std::unique_ptr<net::CanonicalCookie>, GURL>;
  std::vector<PreparedCookie> cookies;
  for (size_t index = job.category; index < job.categories.size(); ++index) {
    if (job.categories[index] != "cookies") {
      FailJob(id, "Source destination order changed");
      return;
    }
    auto* rows = job.snapshots[index].GetDict().FindList("cookies");
    if (!rows) {
      FailJob(id, "Source encrypted snapshot is incomplete");
      return;
    }
    for (auto& value : *rows) {
      auto& row = value.GetDict();
      GURL source;
      for (auto name : {"secret", "host", "name", "path", "partition"}) {
        if (!GetEncryptedSourceBytes(row, name)) {
          FailJob(id, "Source encrypted snapshot is incomplete");
          return;
        }
      }
      auto cookie = PrepareChromiumCookie(row, source);
      row.Remove("secret");
      if (cookie) {
        cookies.emplace_back(std::move(cookie), std::move(source));
      }
    }
  }
  auto* manager = cookies.empty() ? nullptr
      : profile_->GetDefaultStoragePartition()->GetCookieManagerForBrowserProcess();
  job.chromium_secrets_started = true;
  if (!manager) {
    DidApplyChromiumCookies(id);
    return;
  }
  auto barrier = base::BarrierClosure(
      cookies.size(), base::BindOnce(&ImportService::DidApplyChromiumCookies,
                                     weak_.GetWeakPtr(), id));
  for (auto& [cookie, source] : cookies) {
    manager->SetCanonicalCookie(
        *cookie, source, net::CookieOptions::MakeAllInclusive(),
        base::BindOnce(
            [](base::WeakPtr<ImportService> self, std::string id,
               base::RepeatingClosure barrier, net::CookieAccessResult result) {
              if (self && self->profile_ && self->jobs_.contains(id) &&
                  !self->jobs_.at(id)->cancelled && result.status.IsInclude()) {
                ++self->jobs_.at(id)->imported;
              }
              // Counted whatever the result.
              barrier.Run();
            }, weak_.GetWeakPtr(), id, barrier));
  }
}
void ImportService::DidApplyChromiumCookies(std::string id) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (job.chromium_secrets_completed) {
    return;
  }
  job.chromium_secrets_completed = true;
  job.category = job.categories.size();
  job.snapshots.clear();
  job.state.Set("completed", static_cast<int>(job.category));
  Next(id);
}
void ImportService::ApplySecret(std::string id) {
  if (!profile_ || !jobs_.contains(id)) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (job.cancelled) {
    job.rows.clear();
    return;
  }
  if (job.row >= job.rows.size()) {
    job.rows.clear();
    CompleteCategory(id);
    return;
  }
  auto& row = job.rows[job.row].GetDict();
  auto* secret = row.FindString("secret");
  if (!secret) {
    DidWriteSecret(id, false);
    return;
  }
  std::string host = *row.FindString("host");
  if (host.starts_with('.')) {
    host.erase(0, 1);
  }
  const bool secure = row.FindBool("secure").value_or(false);
  GURL source(std::string(secure ? "https://" : "http://") + host + "/");
  auto partition = net::CookiePartitionKey::FromStorage(
      *row.FindString("partition"), row.FindBool("crossSite").value_or(false));
  const int same_site = row.FindInt("sameSite").value_or(-2),
            priority = row.FindInt("priority").value_or(-1);
  if (!source.is_valid() || !partition.has_value() || same_site < -1 ||
      same_site > 2 || priority < 0 || priority > 2) {
    DidWriteSecret(id, false);
    return;
  }
  auto expiry = Timestamp(row, "expires", false);
  if (*row.FindString("expires") == "0") {
    expiry = base::Time();
  }
  if (!expiry.is_null() && expiry <= base::Time::Now()) {
    row.Remove("secret");
    DidWriteSecret(id, true, true);
    return;
  }
  const int source_scheme = row.FindInt("sourceScheme").value_or(-1),
            source_port = row.FindInt("sourcePort").value_or(-2),
            source_type = row.FindInt("sourceType").value_or(0);
  if (source_scheme < 0 || source_scheme > 2 || source_port < -1 ||
      source_port > 65535 || source_type < 1 || source_type > 3 ||
      row.FindString("name")->size() + secret->size() > 4096 ||
      host.size() > 253 || row.FindString("path")->size() > 1024) {
    DidWriteSecret(id, false);
    return;
  }
  source = GURL(std::string(source_scheme == 2 || (source_scheme == 0 && secure)
                                ? "https://"
                                : "http://") +
                host +
                (source_port >= 0 ? ":" + base::NumberToString(source_port)
                                  : std::string()) +
                "/");
  if (!source.is_valid()) {
    DidWriteSecret(id, false);
    return;
  }
  auto cookie = net::CanonicalCookie::FromStorage(
      *row.FindString("name"), *secret, *row.FindString("host"),
      *row.FindString("path"), Timestamp(row, "created", false), expiry,
      Timestamp(row, "accessed", false), Timestamp(row, "updated", false),
      secure, row.FindBool("httpOnly").value_or(false),
      static_cast<net::CookieSameSite>(same_site),
      static_cast<net::CookiePriority>(priority), std::move(partition.value()),
      static_cast<net::CookieSourceScheme>(source_scheme), source_port,
      static_cast<net::CookieSourceType>(source_type),
      net::CanonicalCookieFromStorageCallSite::kSqlitePersistentCookieStore);
  row.Remove("secret");
  if (!cookie) {
    DidWriteSecret(id, false);
    return;
  }
  profile_->GetDefaultStoragePartition()
      ->GetCookieManagerForBrowserProcess()
      ->SetCanonicalCookie(
          *cookie, source, net::CookieOptions::MakeAllInclusive(),
          base::BindOnce(
              [](base::WeakPtr<ImportService> self, std::string id,
                 net::CookieAccessResult result) {
                if (self) {
                  self->DidWriteSecret(id, result.status.IsInclude());
                }
              },
              weak_.GetWeakPtr(), id));
}
void ImportService::DidWriteSecret(std::string id,
                                   bool accepted,
                                   bool skipped) {
  if (!profile_ || !jobs_.contains(id)) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (job.cancelled) {
    job.rows.clear();
    return;
  }
  // One cookie the destination will not take (a value it refuses, a field
  // outside what it stores) is left out and counted. Failing here lost every
  // cookie after it, and reported the whole import as failed.
  if (!accepted) {
    if (job.row < job.rows.size()) job.rows[job.row].GetDict().Remove("secret");
    skipped = true;
  }

  ++job.row;
  if (!skipped) {
    ++job.imported;
  } else {
    job.state.Set("skippedRows",
                  job.state.FindInt("skippedRows").value_or(0) + 1);
  }
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(&ImportService::ApplySecret, weak_.GetWeakPtr(), id));
}
void ImportService::ApplyHistory(std::string id) {
  if (!profile_ || !jobs_.contains(id)) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (job.cancelled) {
    return;
  }
  if (profile_->GetPrefs()->FindPreference(
          prefs::kSavingBrowserHistoryDisabled) &&
      profile_->GetPrefs()->GetBoolean(prefs::kSavingBrowserHistoryDisabled)) {
    job.state.Set("status", "failed");
    job.state.Set("error", "History saving is disabled by policy");
    Emit(job);
    return;
  }
  auto* history = HistoryServiceFactory::GetForProfile(
      profile_.get(), ServiceAccessType::EXPLICIT_ACCESS);
  if (!history) {
    job.state.Set("status", "failed");
    job.state.Set("error", "Destination history service is unavailable");
    Emit(job);
    return;
  }
  const bool chromium_summary = !job.rows.empty() &&
      job.rows.front().GetDict().FindBool("chromiumSummary").value_or(false);
  // A slice per task: one batch of every row parsed 200,000 addresses on the
  // UI thread in one go and froze the window. The history service
  // takes each slice as its own batch, in order.
  const size_t end =
      std::min(job.row + (chromium_summary ? 2000 : 200), job.rows.size());
  history::URLRows pages;
  for (; job.row < end; ++job.row) {
    const auto& row = job.rows[job.row].GetDict();
    const auto* url = row.FindString("url");
    const GURL source_url(url ? *url : std::string());
    if (!source_url.is_valid() ||
        (chromium_summary
             ? (source_url.SchemeIs("chrome") ||
                source_url.SchemeIs("chrome-extension") ||
                source_url.SchemeIs("devtools"))
             : !source_url.SchemeIsHTTPOrHTTPS())) {
      continue;
    }
    const bool unix_time = row.FindBool("unixTime").value_or(false);
    const auto time = Timestamp(row, "timeMicros", unix_time);
    if (chromium_summary) {
      history::URLRow page(source_url);
      const auto* title = row.FindString("title");
      page.set_title(base::UTF8ToUTF16(title ? *title : std::string()));
      page.set_visit_count(row.FindInt("visitCount").value_or(0));
      page.set_typed_count(row.FindInt("typedCount").value_or(0));
      page.set_last_visit(time);
      page.set_hidden(row.FindBool("hidden").value_or(false));
      pages.push_back(std::move(page));
      ++job.imported;
      continue;
    }
    if (row.FindBool("summaryOnly").value_or(false)) {
      const auto* title = row.FindString("title");
      history->AddPageWithDetails(
          GURL(*url), base::UTF8ToUTF16(title ? *title : std::string()),
          row.FindInt("visitCount").value_or(1),
          row.FindInt("typedCount").value_or(0), time, false,
          history::SOURCE_SAFARI_IMPORTED);
      ++job.imported;
      continue;
    }
    const int transition = row.FindInt("transition").value_or(0);
    const auto page_transition =
        unix_time ? (transition == 2 ? ui::PAGE_TRANSITION_TYPED
                                     : ui::PAGE_TRANSITION_LINK)
                  : ui::PageTransitionFromInt(transition);
    history->AddPage(GURL(*url), time, 0, 0, GURL(), {}, page_transition,
                     job.firefox ? history::SOURCE_FIREFOX_IMPORTED
                                 : history::SOURCE_OS_MIGRATION_IMPORTED,
                     history::VisitResponseCodeCategory::kNot404, false);
    if (const auto* title = row.FindString("title")) {
      history->SetPageTitle(GURL(*url), base::UTF8ToUTF16(*title));
    }
    ++job.imported;
  }
  if (!pages.empty()) {
    // As Chromium's own importer writes them.
    history->AddPagesWithDetails(pages, history::SOURCE_BROWSED);
  }
  if (job.row < job.rows.size()) {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&ImportService::ApplyHistory, weak_.GetWeakPtr(), id));
  } else {
    job.rows.clear();
    CompleteCategory(id);
  }
}
void ImportService::Skip(Job& job, std::string_view kind, std::string reason) {
  auto skipped = job.state.FindList("skippedDataKinds")
                     ? job.state.FindList("skippedDataKinds")->Clone()
                     : base::ListValue();
  if (!std::ranges::contains(skipped, base::Value(kind))) skipped.Append(kind);
  job.state.Set("skippedDataKinds", std::move(skipped));
  job.state.Set("skippedReason", std::move(reason));
}
void ImportService::SkipZenSpaces(Job& job, std::string reason) {
  if (job.zen_create_spaces) Skip(job, "spaces", reason);
  if (job.zen_tabs) Skip(job, "tabs", reason);
}
void ImportService::DidReadFirefoxPasswords(std::string id, base::DictValue data) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (data.FindBool("primaryPassword").value_or(false)) {
    const auto source = std::ranges::find_if(sources_, [&](const base::Value& row) {
      const auto* source_id = row.GetDict().FindString("id");
      return source_id && *source_id == job.source;
    });
    const auto* name = source != sources_.end() ? source->GetDict().FindString("name")
                                                : nullptr;
    auto* window_profile = job.report_profile ? job.report_profile.get() : profile_.get();
    job.asking_primary_password = true;
    job.close_primary_password = aux::AskPrimaryPassword(
        *window_profile, base::UTF8ToUTF16(name ? *name : job.source),
        base::BindRepeating(&ImportService::TryPrimaryPassword, weak_.GetWeakPtr(), id),
        base::BindOnce(&ImportService::SkipPrimaryPassword, weak_.GetWeakPtr(), id));
    return;
  }
  if (auto* rows = data.FindList("passwords")) {
    if (const int skipped = data.FindInt("skippedRows").value_or(0); skipped > 0) {
      job.state.Set("skippedRows", job.state.FindInt("skippedRows").value_or(0) + skipped);
    }
    WritePasswords(profile_.get(), std::move(*rows),
                   base::BindOnce(&ImportService::DidWritePasswords, weak_.GetWeakPtr(), id));
    return;
  }
  const auto* reason = data.FindString("skipped");
  const auto* error = data.FindString("error");
  Skip(job, "passwords", reason ? *reason : error ? *error : std::string());
  Next(id);
}
void ImportService::TryPrimaryPassword(std::string id,
                                       CapturedSourcePassword password,
                                       base::OnceCallback<void(bool)> answer) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    std::move(answer).Run(true);
    return;
  }
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock()},
      base::BindOnce(
          [](base::FilePath path, CapturedSourcePassword password) {
            return ReadFirefoxPasswords(path, password.view());
          },
          jobs_.at(id)->path, std::move(password)),
      base::BindOnce(&ImportService::DidTryPrimaryPassword, weak_.GetWeakPtr(), id,
                     std::move(answer)));
}
void ImportService::DidTryPrimaryPassword(std::string id,
                                          base::OnceCallback<void(bool)> answer,
                                          base::DictValue data) {
  // A wrong one: the sheet says so and asks again, or it has closed already
  // and the job went on without passwords.
  const bool wrong = data.FindBool("primaryPassword").value_or(false);
  std::move(answer).Run(!wrong);
  if (wrong || !profile_ || !jobs_.contains(id)) return;
  auto& job = *jobs_.at(id);
  if (!std::exchange(job.asking_primary_password, false)) return;
  job.close_primary_password.Reset();
  DidReadFirefoxPasswords(id, std::move(data));
}
void ImportService::SkipPrimaryPassword(std::string id) {
  if (!profile_ || !jobs_.contains(id)) return;
  auto& job = *jobs_.at(id);
  job.close_primary_password.Reset();
  if (!std::exchange(job.asking_primary_password, false) || job.cancelled) return;
  Skip(job, "passwords", "Passwords were skipped: the primary password wasn’t entered.");
  Next(id);
}
void ImportService::DidReadZenSpaces(std::string id, base::DictValue spaces) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto& job = *jobs_.at(id);
  const auto* list = spaces.FindList("spaces");
  if (!list || list->empty()) {
    SkipZenSpaces(job,
                  "Spaces weren’t found in this profile. Open it in Zen once, then try again.");
    Next(id);
    return;
  }
  ImportSpaces(profile_.get(), std::move(spaces), job.zen_create_spaces,
               base::BindOnce(&ImportService::DidImportZenSpaces, weak_.GetWeakPtr(), id));
}
void ImportService::DidImportZenSpaces(std::string id,
                                       std::optional<SpacesImported> imported) {
  if (!profile_ || !jobs_.contains(id) || jobs_.at(id)->cancelled) {
    return;
  }
  auto& job = *jobs_.at(id);
  if (imported) {
    job.imported += imported->pages;
  } else {
    SkipZenSpaces(job, "Spaces couldn’t all be added. Try the import again.");
  }
  Next(id);
}
void ImportService::CompleteCategory(std::string id) {
  auto& job = *jobs_.at(id);
  if (job.cancelled) {
    return;
  }
  ++job.category;
  job.state.Set("completed", static_cast<int>(job.category));
  job.state.Set("importedRows", job.imported);
  Emit(job);
  Next(id);
}
}  // namespace aux_import
