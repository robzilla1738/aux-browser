// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/migrator.h"

#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/environment.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/json/json_reader.h"
#include "base/memory/raw_ptr.h"
#include "base/path_service.h"
#include "base/strings/cstring_view.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversion_utils.h"
#include "base/strings/utf_string_conversions.h"
#include "base/threading/platform_thread.h"
#include "base/time/time.h"
#include "chrome/browser/extensions/api/aux_browser_import/encrypted_source_bytes.h"
#include "chrome/browser/extensions/api/aux_browser_import/firefox_logins.h"
#include "chrome/browser/extensions/api/aux_browser_import/space_sources.h"
#include "chrome/common/importer/firefox_importer_utils.h"
#include "chrome/common/importer/safari_importer_utils.h"
#include "chrome/common/ini_parser.h"
#include "crypto/hash.h"
#include "sql/database.h"
#include "sql/statement.h"
#include "third_party/boringssl/src/include/openssl/mem.h"
#include "third_party/sqlite/sqlite3.h"
#include "url/gurl.h"

namespace aux_import {
namespace {

constexpr char kFixtureReason[] =
    "Fixture inventory does not access real source Safe Storage credentials.";
constexpr char kUnreadableReason[] =
    "Aux cannot read this browser's profiles. Check its access to other apps' "
    "data in System Settings, then try again.";
constexpr char kSeparateMigrator[] =
    "This category requires a separately authorized native migrator";
constexpr char kDatabaseMissing[] =
    "Source database is missing, linked or exceeds the snapshot size limit";
constexpr char kSqliteUnavailable[] = "SQLite initialization failed";
constexpr char kDatabaseNotOpened[] =
    "Source database could not be opened read-only without following links";
constexpr char kSharedLockingFailed[] =
    "Source database could not enter shared read-only locking mode";
constexpr char kPageSizeUnreadable[] =
    "Source database page metadata could not be read";
constexpr char kPageSizeMissing[] =
    "Source database page metadata is unavailable";
constexpr char kPageSizeUnsupported[] =
    "Source database has an unsupported page size";
constexpr char kMemoryCopyFailed[] =
    "Temporary in-memory snapshot could not be created";
constexpr char kSnapshotNotStarted[] =
    "Source database snapshot could not be started";
constexpr char kSnapshotFailed[] =
    "Source database snapshot failed or exceeded its size/time budget";
constexpr char kEncryptedNotOpened[] = "Source database could not be opened";
constexpr char kEncryptedColumns[] =
    "Encrypted source database lacks required columns";
constexpr char kEncryptedRowsFailed[] =
    "Encrypted source snapshot failed while reading rows";
constexpr char kBookmarksNotRead[] = "Source bookmarks could not be read";
constexpr char kBookmarksNotDecrypted[] =
    "Source bookmarks could not be decrypted";
constexpr char kPreferencesInvalid[] =
    "Source preferences are missing or invalid";

// JSON files are read whole only below this size.
constexpr size_t kMaxJsonBytes = 32u << 20;
// A source database larger than this is not copied.
constexpr int64_t kMaxDatabaseBytes = int64_t{256} << 20;
// Backup steps of 256 pages before a snapshot gives up.
constexpr int kMaxSnapshotSteps = 4096;
// Zen's session file and what it decodes to.
constexpr size_t kMaxZenSessionBytes = 16u << 20;
constexpr size_t kMaxZenDecodedBytes = 64u << 20;
// Rows read from one of Zen's places.sqlite tables or key4.db.
constexpr size_t kMaxPlacesRows = 100000;
// Firefox stores microseconds since 1970; Chromium counts from 1601.
constexpr int64_t kUnixEpochInWindowsMicros = 11644473600000000;
// History rows a snapshot brings over at most, newest first.
constexpr char kHistoryLimit[] = "200000";
// What the newest Firefox visits may hold in text; older ones are cut.
constexpr size_t kMaxFirefoxHistoryBytes = 64u << 20;
// Rows a Firefox bookmark import brings over at most, and rows read.
constexpr size_t kMaxFirefoxBookmarks = 200000;
// Firefox cookies read, most recently used first, and their text in all.
constexpr size_t kMaxFirefoxCookieBytes = 32u << 20;
// A logins.json larger than this is not read.
constexpr int64_t kMaxLoginsBytes = int64_t{64} << 20;
// An Aside profile's Preferences is read only below this size.
constexpr size_t kMaxAsidePreferencesBytes = 64u << 20;
// A source text field longer than this is no real title, URL or cookie and is
// read as empty.
constexpr int kMaxSourceTextBytes = 8192;
// Colors kept for one Arc Space, and how deep its theme is searched.
constexpr size_t kMaxArcColors = 3;
constexpr size_t kMaxArcColorDepth = 24;
// Arc folders nested deeper than this are left out.
constexpr size_t kMaxArcDepth = 64;
// An Arc Space icon's text longer than this is no emoji.
constexpr size_t kMaxArcIconBytes = 64;

struct ChromiumSource {
  const char* id;
  const char* name;
  const char* directory;
};

// In the order they are looked for.
constexpr ChromiumSource kChromiumSources[] = {
    {"chrome", "Google Chrome", "Google/Chrome"},
    {"brave", "Brave", "BraveSoftware/Brave-Browser"},
    {"arc", "Arc", "Arc/User Data"},
    {"dia", "Dia", "Dia/User Data"},
    // Aux grew out of Aside; people coming from it bring their profile too.
    {"aside", "Aside", "Aside"},
    {"atlas", "ChatGPT Atlas", "com.openai.atlas/browser-data/host"},
    {"comet", "Comet", "Comet"},
    {"helium", "Helium", "net.imput.helium"},
    {"edge", "Microsoft Edge", "Microsoft Edge"},
    {"vivaldi", "Vivaldi", "Vivaldi"},
    {"opera", "Opera", "com.operasoftware.Opera"},
    {"chromium", "Chromium", "Chromium"},
};

struct FirefoxSource {
  const char* id;
  const char* name;
  const char* directory;
};

constexpr FirefoxSource kFirefoxSources[] = {
    {"firefox", "Firefox", "Firefox"},
    {"zen", "Zen", "zen"},
};

// The order sources are listed in.
constexpr auto kListOrder = std::to_array<std::string_view>(
    {"chrome", "brave", "safari", "firefox", "arc", "atlas", "comet", "dia",
     "aside", "helium", "edge", "vivaldi", "opera", "chromium", "zen",
     "orion"});

constexpr std::string_view kChromiumPreferences[] = {
    "intl.accept_languages",   "spellcheck.use_spelling_service",
    "spellcheck.dictionaries", "homepage",
    "homepage_is_newtabpage",  "bookmark_bar.show_on_all_tabs",
};

struct BookmarkRoot {
  const char* key;
  const char* name;
};

constexpr BookmarkRoot kBookmarkRoots[] = {
    {"bookmark_bar", "Bookmarks Bar"},
    {"other", "Other Bookmarks"},
    {"synced", "Mobile Bookmarks"},
};

struct FirefoxRoot {
  const char* guid;
  const char* root;
};

constexpr FirefoxRoot kFirefoxRoots[] = {
    {"root________", "root"},    {"menu________", "menu"},
    {"toolbar_____", "toolbar"}, {"tags________", "tags"},
    {"unfiled_____", "unfiled"}, {"mobile______", "mobile"},
};

constexpr char kTagsGuid[] = "tags________";
// moz_bookmarks.type of a bookmark, as opposed to a folder or separator.
constexpr int kFirefoxBookmarkType = 1;
constexpr char kEncryptedBookmarks[] = "EncryptedBookmarks2";

// The source's home: the signed-in user's, or a private fixture directory.
struct SourceHome {
  base::FilePath path;
  bool fixture = false;
};

base::DictValue Error(std::string_view message) {
  return base::DictValue().Set("error", message);
}

std::string NowWindowsMicros() {
  return base::NumberToString(
      base::Time::Now().ToDeltaSinceWindowsEpoch().InMicroseconds());
}

std::optional<SourceHome> GetSourceHome() {
#if !defined(OFFICIAL_BUILD)
  // Development builds can read a private fixture home under the temporary
  // directory instead of the person's own.
  if (const auto fixture =
          base::Environment::Create()->GetVar("AUX_IMPORT_FIXTURE_HOME")) {
    const base::FilePath requested(*fixture);
    if (!requested.IsAbsolute() || base::IsLink(requested)) {
      return std::nullopt;
    }
    const auto root = base::MakeAbsoluteFilePath(requested);
    base::FilePath temporary;
    if (base::GetTempDir(&temporary)) {
      temporary = base::MakeAbsoluteFilePath(temporary);
    }
    const bool inside_temp =
        (!temporary.empty() && temporary.IsParent(root)) ||
        base::FilePath("/private/tmp").IsParent(root);
    struct stat info;
    if (root.empty() || !inside_temp ||
        stat(root.value().c_str(), &info) != 0 || !S_ISDIR(info.st_mode) ||
        info.st_uid != geteuid() || (info.st_mode & 077) != 0) {
      return std::nullopt;
    }
    return SourceHome{root, true};
  }
#endif
  base::FilePath home;
  if (!base::PathService::Get(base::DIR_HOME, &home)) {
    return std::nullopt;
  }
  return SourceHome{home, false};
}

base::FilePath ApplicationSupport(const SourceHome& home) {
  return home.path.AppendASCII("Library").AppendASCII("Application Support");
}

std::optional<base::DictValue> ReadJsonDict(const base::FilePath& path,
                                            size_t max_bytes = kMaxJsonBytes) {
  std::string text;
  if (!base::ReadFileToStringWithMaxSize(path, &text, max_bytes)) {
    return std::nullopt;
  }
  return base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
}

// Preferences and manifests are never followed through a link.
std::optional<base::DictValue> ReadPreferencesFile(const base::FilePath& path) {
  if (base::IsLink(path)) {
    return std::nullopt;
  }
  return ReadJsonDict(path);
}

class Query {
 public:
  Query(sqlite3* db, const char* sql) {
    if (sqlite3_prepare_v2(db, sql, -1, &statement_, nullptr) != SQLITE_OK) {
      sqlite3_finalize(statement_);
      statement_ = nullptr;
    }
  }
  Query(const Query&) = delete;
  Query& operator=(const Query&) = delete;
  ~Query() { sqlite3_finalize(statement_); }

  bool valid() const { return statement_; }
  bool Step() {
    result_ = statement_ ? sqlite3_step(statement_) : SQLITE_MISUSE;
    return result_ == SQLITE_ROW;
  }
  // Whether stepping ended because every row was read, not on an error.
  bool Done() const { return result_ == SQLITE_DONE; }
  int Type(int column) { return sqlite3_column_type(statement_, column); }
  int Int(int column) { return sqlite3_column_int(statement_, column); }
  int64_t Int64(int column) { return sqlite3_column_int64(statement_, column); }
  double Double(int column) {
    return sqlite3_column_double(statement_, column);
  }
  bool Bool(int column) { return Int(column) != 0; }
  // Text past kMaxSourceTextBytes reads as empty.
  std::string Text(int column) {
    const auto* text = sqlite3_column_text(statement_, column);
    const int bytes = sqlite3_column_bytes(statement_, column);
    return text && bytes >= 0 && bytes <= kMaxSourceTextBytes
               ? std::string(reinterpret_cast<const char*>(text), bytes)
               : std::string();
  }
  std::string Blob(int column) {
    const auto* blob = sqlite3_column_blob(statement_, column);
    return blob ? std::string(static_cast<const char*>(blob),
                              sqlite3_column_bytes(statement_, column))
                : std::string();
  }
  int ColumnCount() { return sqlite3_column_count(statement_); }
  std::string ColumnName(int column) {
    const char* name = sqlite3_column_name(statement_, column);
    return name ? name : "";
  }

 private:
  RAW_PTR_EXCLUSION sqlite3_stmt* statement_ = nullptr;
  int result_ = SQLITE_OK;
};

// An in-memory snapshot of a live Firefox-family database, taken with
// SQLite's backup so a running browser's write-ahead log is read too. The
// source is opened read-only, without following links, and bounded in size.
class SourceDatabase {
 public:
  SourceDatabase() = default;
  SourceDatabase(const SourceDatabase&) = delete;
  SourceDatabase& operator=(const SourceDatabase&) = delete;
  ~SourceDatabase() { sqlite3_close(db_); }

  sqlite3* get() const { return db_; }

  // Returns the reason it failed, or null.
  const char* Snapshot(const base::FilePath& path) {
    const auto size = base::GetFileSize(path);
    if (base::IsLink(path) || !size || *size > kMaxDatabaseBytes) {
      return kDatabaseMissing;
    }
    if (sqlite3_initialize() != SQLITE_OK) {
      return kSqliteUnavailable;
    }
    sqlite3* raw = nullptr;
    const int opened =
        sqlite3_open_v2(path.value().c_str(), &raw,
                        SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW, nullptr);
    std::unique_ptr<sqlite3, decltype(&sqlite3_close)> source(raw,
                                                              &sqlite3_close);
    if (opened != SQLITE_OK) {
      return kDatabaseNotOpened;
    }
    // SQLite here defaults to exclusive locking, which cannot share the
    // database with a running source browser.
    if (sqlite3_exec(source.get(), "PRAGMA locking_mode=NORMAL", nullptr,
                     nullptr, nullptr) != SQLITE_OK) {
      return kSharedLockingFailed;
    }
    Harden(source.get());
    int64_t page_size = 0;
    {
      Query page(source.get(), "PRAGMA page_size");
      if (!page.valid()) {
        return kPageSizeUnreadable;
      }
      if (!page.Step()) {
        return kPageSizeMissing;
      }
      page_size = page.Int64(0);
    }
    if (page_size < 512 || page_size > 65536) {
      return kPageSizeUnsupported;
    }
    if (sqlite3_open_v2(":memory:", &db_,
                        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE,
                        nullptr) != SQLITE_OK) {
      return kMemoryCopyFailed;
    }
    Harden(db_);
    sqlite3_backup* backup =
        sqlite3_backup_init(db_, "main", source.get(), "main");
    if (!backup) {
      return kSnapshotNotStarted;
    }
    int result = SQLITE_OK;
    int retries = 0;
    int steps = 0;
    do {
      result = sqlite3_backup_step(backup, 256);
      if (++steps > kMaxSnapshotSteps ||
          int64_t{sqlite3_backup_pagecount(backup)} * page_size >
              kMaxDatabaseBytes) {
        result = SQLITE_TOOBIG;
        break;
      }
      if (result == SQLITE_BUSY || result == SQLITE_LOCKED) {
        if (++retries > 100) {
          break;
        }
        base::PlatformThread::Sleep(base::Milliseconds(10));
      }
    } while (result == SQLITE_OK || result == SQLITE_BUSY ||
             result == SQLITE_LOCKED);
    sqlite3_backup_finish(backup);
    return result == SQLITE_DONE ? nullptr : kSnapshotFailed;
  }

 private:
  // The database carries another program's schema: never run code from it.
  static void Harden(sqlite3* db) {
    sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, nullptr);
    sqlite3_exec(db, "PRAGMA trusted_schema=OFF", nullptr, nullptr, nullptr);
  }

  // Owned; closed with the snapshot.
  RAW_PTR_EXCLUSION sqlite3* db_ = nullptr;
};

// A Chromium database read from a private copy, so the source browser's own
// file is only ever read; when no copy can be made, the source itself.
class ChromiumCopy {
 public:
  explicit ChromiumCopy(sql::Database::Tag tag) : db_(tag) {}
  ChromiumCopy(const ChromiumCopy&) = delete;
  ChromiumCopy& operator=(const ChromiumCopy&) = delete;
  ~ChromiumCopy() = default;

  bool Open(const base::FilePath& source) {
    base::FilePath selected = source;
    if (dir_.CreateUniqueTempDir()) {
      const auto copy = dir_.GetPath().Append(source.BaseName());
      if (base::CopyFile(source, copy)) {
        selected = copy;
      }
    }
    return db_.Open(selected);
  }

  sql::Statement Statement(base::cstring_view sql) {
    return sql::Statement(db_.GetUniqueStatement(sql));
  }

 private:
  // Declared first so the database closes before its copy is removed.
  base::ScopedTempDir dir_;
  sql::Database db_;
};

// Each row as {column: value}; NULL columns are left out, integers that fit
// stay integers.
base::ListValue Rows(sqlite3* db, const char* sql) {
  base::ListValue rows;
  Query query(db, sql);
  while (rows.size() < kMaxPlacesRows && query.Step()) {
    base::DictValue row;
    for (int column = 0; column < query.ColumnCount(); ++column) {
      const auto name = query.ColumnName(column);
      switch (query.Type(column)) {
        case SQLITE_INTEGER: {
          const int64_t value = query.Int64(column);
          if (value >= std::numeric_limits<int>::min() &&
              value <= std::numeric_limits<int>::max()) {
            row.Set(name, static_cast<int>(value));
          } else {
            row.Set(name, static_cast<double>(value));
          }
          break;
        }
        case SQLITE_FLOAT:
          row.Set(name, query.Double(column));
          break;
        case SQLITE_TEXT:
          if (auto text = query.Text(column); base::IsStringUTF8(text)) {
            row.Set(name, std::move(text));
          }
          break;
        case SQLITE_BLOB:
          if (const auto bytes = query.Blob(column);
              !bytes.empty() && bytes.size() <= 65536) {
            row.Set(name, base::Value(base::Value::BlobStorage(bytes.begin(),
                                                               bytes.end())));
          }
          break;
        default:
          break;
      }
    }
    rows.Append(std::move(row));
  }
  return rows;
}

std::string RowBytes(const base::DictValue& row, std::string_view column) {
  return std::string(
      GetEncryptedSourceBytes(row, column).value_or(std::string_view()));
}

// --- Discovery --------------------------------------------------------------

// Appends the profile `id` under `directory` when it is there. `info` is its
// entry in Local State's profile cache, or null when the cache was not read.
bool AppendChromiumProfile(base::ListValue& profiles,
                           const base::FilePath& directory,
                           const std::string& id,
                           const base::DictValue* info) {
  const auto path = directory.Append(base::FilePath::FromUTF8Unsafe(id));
  if (!base::DirectoryExists(path)) {
    return false;
  }
  std::string name = id;
  std::string subtitle;
  if (info) {
    if (const auto* own = info->FindString("name"); own && !own->empty()) {
      name = *own;
    }
    if (const auto* user = info->FindString("user_name");
        user && !user->empty()) {
      subtitle = *user;
    } else if (const auto* gaia = info->FindString("gaia_name");
               gaia && !gaia->empty()) {
      subtitle = *gaia;
    }
  }
  if (subtitle.empty() && name != id) {
    subtitle = id;
  }
  base::DictValue entry;
  entry.Set("id", id);
  entry.Set("name", name);
  if (!subtitle.empty()) {
    entry.Set("subtitle", subtitle);
  }
  entry.Set("nativePath", path.value());
  profiles.Append(std::move(entry));
  return true;
}

// A Chromium browser's profiles: those in its Local State, in its own menu
// order, else its profile directories by name. `unreadable` is set when
// nothing was found because macOS denied access.
base::ListValue ChromiumProfiles(const base::FilePath& root,
                                 bool atlas,
                                 std::string* unreadable = nullptr) {
  base::ListValue profiles;
  std::string local_state;
  const bool read =
      base::ReadFileToString(root.AppendASCII("Local State"), &local_state);
  const auto read_error =
      read ? base::File::FILE_OK : base::File::GetLastFileError();
  if (const auto state =
          read ? base::JSONReader::ReadDict(local_state, base::JSON_PARSE_RFC)
               : std::nullopt) {
    if (const auto* cache = state->FindDictByDottedPath("profile.info_cache")) {
      std::set<std::string, std::less<>> ordered;
      if (const auto* order =
              state->FindListByDottedPath("profile.profiles_order")) {
        for (const auto& value : *order) {
          const auto* id = value.GetIfString();
          if (!id) {
            continue;
          }
          if (const auto* info = cache->FindDict(*id);
              info && AppendChromiumProfile(profiles, root, *id, info)) {
            ordered.insert(*id);
          }
        }
      }
      for (const auto [id, value] : *cache) {
        if (!ordered.contains(id) && value.is_dict()) {
          AppendChromiumProfile(profiles, root, id, &value.GetDict());
        }
      }
    }
  }
  if (profiles.empty()) {
    // Atlas names its profiles user-<id>.
    std::set<std::string> names;
    base::FileEnumerator directories(root, false,
                                     base::FileEnumerator::DIRECTORIES);
    for (auto path = directories.Next(); !path.empty();
         path = directories.Next()) {
      const auto name = path.BaseName().value();
      if (base::IsStringASCII(name) &&
          (name == "Default" || name.starts_with("Profile ") ||
           (atlas && name.starts_with("user-")))) {
        names.insert(name);
      }
    }
    for (const auto& name : names) {
      AppendChromiumProfile(profiles, root, name, nullptr);
    }
  }
  if (unreadable && profiles.empty() &&
      read_error == base::File::FILE_ERROR_ACCESS_DENIED) {
    *unreadable = kUnreadableReason;
  }
  return profiles;
}

const ChromiumSource* FindChromiumSource(std::string_view id) {
  for (const auto& source : kChromiumSources) {
    if (id == source.id) {
      return &source;
    }
  }
  return nullptr;
}

// A Firefox-family browser's profiles from its profiles.ini, relative paths
// resolved against that file. A fixture home never reaches outside itself.
base::ListValue FirefoxProfiles(const base::FilePath& root,
                                const base::FilePath* fixture_home) {
  auto ini = root.AppendASCII("profiles.ini");
  if (!base::PathExists(ini)) {
    ini = base::FilePath();
  }
  if (fixture_home && !ini.empty()) {
    const auto resolved = base::MakeAbsoluteFilePath(ini);
    if (resolved.empty() || !fixture_home->IsParent(resolved)) {
      return {};
    }
  }
  std::string content;
  base::ReadFileToString(ini, &content);
  DictionaryValueINIParser parser;
  parser.Parse(content);
  auto sections = parser.root().Clone();
  for (int i = 0;; ++i) {
    const std::string section = "Profile" + base::NumberToString(i);
    if (!sections.Find(section)) {
      break;
    }
    const auto* relative =
        sections.FindStringByDottedPath(section + ".IsRelative");
    const auto* path = sections.FindStringByDottedPath(section + ".Path");
    if (relative && *relative == "1" && path) {
      const auto resolved =
          ini.DirName().Append(base::FilePath::FromUTF8Unsafe(*path));
      sections.SetByDottedPath(section + ".Path", resolved.value());
      sections.SetByDottedPath(section + ".IsRelative", "0");
    }
  }
  base::ListValue profiles;
  for (const auto& details : GetFirefoxDetailsFromDictionary(sections, {})) {
    if (fixture_home) {
      if (!details.path.IsAbsolute() || details.path.ReferencesParent() ||
          !fixture_home->IsParent(details.path)) {
        continue;
      }
      const auto resolved = base::MakeAbsoluteFilePath(details.path);
      if (resolved.empty() || !fixture_home->IsParent(resolved)) {
        continue;
      }
    }
    if (!base::DirectoryExists(details.path)) {
      continue;
    }
    profiles.Append(base::DictValue()
                        .Set("id", details.path.value())
                        .Set("name", details.name.empty()
                                         ? "Default"
                                         : base::UTF16ToUTF8(details.name))
                        .Set("nativePath", details.path.value()));
  }
  return profiles;
}

base::ListValue Categories(std::initializer_list<const char*> names) {
  base::ListValue list;
  for (const char* name : names) {
    list.Append(name);
  }
  return list;
}

// Flags the profiles whose bookmarks need the source's key to read, so setup
// can say up front that macOS will ask.
void MarkEncryptedBookmarks(base::ListValue& profiles) {
  for (auto& profile : profiles) {
    auto& entry = profile.GetDict();
    if (const auto* path = entry.FindString("nativePath");
        path && BookmarksNeedSourceKey(base::FilePath(*path))) {
      entry.Set("encryptedBookmarks", true);
    }
  }
}

std::optional<base::DictValue> DiscoverChromium(const SourceHome& home,
                                                const ChromiumSource& source) {
  if (!home.fixture && !InstalledSourceApplication(source.id)) {
    return std::nullopt;
  }
  base::DictValue entry;
  entry.Set("id", source.id);
  entry.Set("name", source.name);
  auto root = ApplicationSupport(home).Append(source.directory);
  const auto canonical = base::MakeAbsoluteFilePath(root);
  const bool available =
      base::DirectoryExists(root) &&
      (!home.fixture || (!canonical.empty() && home.path.IsParent(canonical)));
  entry.Set("installed", available && (home.fixture ||
                                       InstalledSourceApplication(source.id)));
  entry.Set("nativeFixture", home.fixture);
  if (!available) {
    entry.Set("profiles", base::ListValue());
    entry.Set("categories", base::ListValue());
    return entry;
  }
  if (home.fixture) {
    root = canonical;
    entry.Set("unsupportedReason", kFixtureReason);
  }
  std::string unreadable;
  auto profiles =
      ChromiumProfiles(root, std::string_view(source.id) == "atlas",
                       &unreadable);
  if (!unreadable.empty()) {
    entry.Set("unsupportedReason", unreadable);
  }
  const bool keyed = !home.fixture && SupportsSourceKey(source.id);
  if (keyed) {
    MarkEncryptedBookmarks(profiles);
  }
  entry.Set("profiles", std::move(profiles));
  auto categories =
      Categories({"bookmarks", "history", "preferences", "searchEngine"});
  // Cookies stay last: their destination finishes the import.
  if (keyed) {
    categories.Append("passwords");
    categories.Append("cookies");
  }
  entry.Set("categories", std::move(categories));
  entry.Set("nativeFirefox", false);
  return entry;
}

std::optional<base::DictValue> DiscoverFirefox(const SourceHome& home,
                                               const FirefoxSource& source) {
  if (!home.fixture && !InstalledSourceApplication(source.id)) {
    return std::nullopt;
  }
  base::DictValue entry;
  entry.Set("id", source.id);
  entry.Set("name", source.name);
  entry.Set("installed", home.fixture || InstalledSourceApplication(source.id));
  entry.Set("nativeFixture", home.fixture);
  if (home.fixture) {
    entry.Set("unsupportedReason", kFixtureReason);
  }
  entry.Set("profiles",
            FirefoxProfiles(ApplicationSupport(home).Append(source.directory),
                            home.fixture ? &home.path : nullptr));
  // Passwords are read from logins.json and key4.db, with the primary
  // password if one is set.
  entry.Set("categories",
            home.fixture
                ? Categories({"bookmarks", "history", "cookies"})
                : Categories({"bookmarks", "history", "cookies", "passwords"}));
  entry.Set("nativeFirefox", true);
  return entry;
}

std::optional<base::DictValue> DiscoverSafari(const SourceHome& home) {
  if (!home.fixture && !InstalledSourceApplication("safari")) {
    return std::nullopt;
  }
  base::DictValue entry;
  entry.Set("id", "safari");
  entry.Set("name", "Safari");
  entry.Set("installed", true);
  // The archive Safari exports is the source; it has no profiles.
  entry.Set("profiles", base::ListValue());
  entry.Set("categories", Categories({"bookmarks", "history", "passwords"}));
  // With Full Disk Access, Chromium's Safari importer reads Safari's own
  // bookmarks where Safari keeps them, with no export.
  uint16_t services = 0;
  if (!home.fixture &&
      SafariImporterCanImport(home.path.AppendASCII("Library"), &services)) {
    entry.Set("readsBookmarks", true);
  }
  return entry;
}

// Orion's own files are no documented format; its bookmarks arrive as an
// exported HTML file.
std::optional<base::DictValue> DiscoverOrion(const SourceHome& home) {
  if (!home.fixture && !InstalledSourceApplication("orion")) {
    return std::nullopt;
  }
  return base::DictValue()
      .Set("id", "orion")
      .Set("name", "Orion")
      .Set("installed", true)
      .Set("profiles", base::ListValue())
      .Set("categories", Categories({"bookmarks"}));
}

// --- Chromium readers -------------------------------------------------------

bool ExcludedChromiumUrl(const GURL& url) {
  return url.SchemeIs("chrome") || url.SchemeIs("chrome-extension") ||
         url.SchemeIs("devtools");
}

base::DictValue ReadChromiumHistory(const base::FilePath& profile) {
  base::ListValue visits;
  const auto history = profile.AppendASCII("History");
  ChromiumCopy db("History");
  if (base::PathExists(history) && db.Open(history)) {
    // The newest addresses only: every row of a heavy profile is hundreds of
    // megabytes in one list.
    auto query = db.Statement(
        std::string("SELECT url, title, visit_count, typed_count, "
                    "last_visit_time, hidden FROM urls ORDER BY "
                    "last_visit_time DESC LIMIT ") +
        kHistoryLimit);
    while (query.Step()) {
      const GURL url(query.ColumnString(0));
      if (!url.is_valid() || ExcludedChromiumUrl(url)) {
        continue;
      }
      visits.Append(
          base::DictValue()
              .Set("url", url.spec())
              .Set("title", base::UTF16ToUTF8(query.ColumnString16(1)))
              .Set("visitCount", query.ColumnInt(2))
              .Set("typedCount", query.ColumnInt(3))
              .Set("timeMicros", base::NumberToString(query.ColumnInt64(4)))
              .Set("hidden", query.ColumnBool(5))
              .Set("chromiumSummary", true)
              .Set("unixTime", false));
    }
  }
  return base::DictValue().Set("visits", std::move(visits));
}

class ChromiumBookmarkReader {
 public:
  explicit ChromiumBookmarkReader(base::ListValue& rows) : rows_(rows) {}

  void Read(const base::DictValue& roots) {
    for (const auto& root : kBookmarkRoots) {
      const auto* node = roots.FindDict(root.key);
      if (!node) {
        continue;
      }
      const auto* name = node->FindString("name");
      root_ = root.key;
      root_name_ = name && !name->empty() ? *name : root.name;
      if (const auto* children = node->FindList("children")) {
        ReadChildren(*children, base::ListValue());
      }
    }
  }

 private:
  static std::string Created(const base::DictValue& node) {
    int64_t created = 0;
    if (const auto* text = node.FindString("date_added");
        text && base::StringToInt64(*text, &created) && created > 0) {
      return base::NumberToString(created);
    }
    return NowWindowsMicros();
  }

  base::DictValue Row(const base::DictValue& node,
                      const base::ListValue& path,
                      bool folder) const {
    return base::DictValue()
        .Set("root", root_)
        .Set("sourceRootName", root_name_)
        .Set("path", path.Clone())
        .Set("folder", folder)
        .Set("createdWindowsMicros", Created(node));
  }

  // Bookmarklets are kept. A malformed node is skipped, never a reason to
  // refuse the rest.
  void ReadChildren(const base::ListValue& children,
                    const base::ListValue& path) {
    for (const auto& child : children) {
      const auto* node = child.GetIfDict();
      if (!node) {
        continue;
      }
      const auto* type = node->FindString("type");
      if (!type) {
        continue;
      }
      if (*type == "url") {
        const auto* spec = node->FindString("url");
        if (!spec) {
          continue;
        }
        const GURL url(*spec);
        if (!url.is_valid() || ExcludedChromiumUrl(url)) {
          continue;
        }
        const auto* title = node->FindString("name");
        rows_->Append(
            Row(*node, path, false)
                .Set("title", title && !title->empty() ? *title : url.spec())
                .Set("url", url.spec()));
      } else if (*type == "folder") {
        const auto* name = node->FindString("name");
        const bool named = name && !name->empty();
        if (named) {
          rows_->Append(Row(*node, path, true).Set("title", *name));
        }
        if (const auto* nested = node->FindList("children")) {
          ReadChildren(*nested,
                       named ? path.Clone().Append(*name) : path.Clone());
        }
      }
    }
  }

  const raw_ref<base::ListValue> rows_;
  std::string root_;
  std::string root_name_;
};

// A Chromium Bookmarks document as import rows, or nothing when `json` is not
// one (a missing file, or an encrypted one opened with the wrong key).
std::optional<base::ListValue> ChromiumBookmarkRows(std::string_view json) {
  const auto document = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  const auto* roots = document ? document->FindDict("roots") : nullptr;
  if (!roots) {
    return std::nullopt;
  }
  base::ListValue rows;
  ChromiumBookmarkReader(rows).Read(*roots);
  return rows;
}

// The plain file only: an encrypted one needs the source's key.
base::DictValue ReadPlainChromiumBookmarks(const base::FilePath& profile) {
  std::string json;
  base::ReadFileToString(profile.AppendASCII("Bookmarks"), &json);
  auto rows = ChromiumBookmarkRows(json);
  return base::DictValue().Set("bookmarks",
                               rows ? std::move(*rows) : base::ListValue());
}

base::DictValue ReadChromiumPreferences(const base::FilePath& profile) {
  const auto preferences =
      ReadPreferencesFile(profile.AppendASCII("Preferences"));
  if (!preferences) {
    return Error(kPreferencesInvalid);
  }
  base::DictValue values;
  for (const auto key : kChromiumPreferences) {
    if (const auto* value = preferences->FindByDottedPath(key)) {
      values.Set(key, value->Clone());
    }
  }
  return base::DictValue().Set("preferences", std::move(values));
}

// Chromium keeps the default search engine only once a person has changed it,
// as a protected preference: in Secure Preferences on macOS, where it is
// enforced, and in Preferences elsewhere. Neither holds it while the
// browser's own default is in use, so there is nothing of the person's to
// bring over.
base::DictValue ReadSearchEngine(const base::FilePath& profile) {
  for (const char* file : {"Secure Preferences", "Preferences"}) {
    const auto preferences = ReadPreferencesFile(profile.AppendASCII(file));
    if (const auto* engine =
            preferences ? preferences->FindDictByDottedPath(
                              "default_search_provider_data.template_url_data")
                        : nullptr;
        engine && !engine->empty()) {
      return base::DictValue().Set("searchEngine", engine->Clone());
    }
  }
  return base::DictValue()
      .Set("skipped", kSearchEngineNotTransferred)
      .Set("searchEngine", base::DictValue());
}

// The profile's extensions as {id, updateUrl}. Themes are left out, whether
// their unpacked manifest or the stored one says so; so is one whose update
// URL is not valid, or that has none and is not from the Web Store. Whether
// the rest install is the destination's call.
base::ListValue ReadExtensions(const base::FilePath& profile) {
  std::set<std::string, std::less<>> themes;
  base::FileEnumerator ids(profile.AppendASCII("Extensions"), false,
                           base::FileEnumerator::DIRECTORIES);
  for (auto id = ids.Next(); !id.empty(); id = ids.Next()) {
    base::FileEnumerator versions(id, false, base::FileEnumerator::DIRECTORIES);
    for (auto version = versions.Next(); !version.empty();
         version = versions.Next()) {
      const auto manifest =
          ReadPreferencesFile(version.AppendASCII("manifest.json"));
      if (manifest && manifest->FindDict("theme")) {
        themes.insert(id.BaseName().value());
        break;
      }
    }
  }
  base::ListValue extensions;
  const auto preferences =
      ReadPreferencesFile(profile.AppendASCII("Secure Preferences"));
  const auto* settings =
      preferences ? preferences->FindDictByDottedPath("extensions.settings")
                  : nullptr;
  if (!settings) {
    return extensions;
  }
  for (const auto [id, value] : *settings) {
    const auto* extension = value.GetIfDict();
    if (!extension || themes.contains(id) ||
        extension->FindDictByDottedPath("manifest.theme")) {
      continue;
    }
    GURL update_url;
    if (const auto* spec =
            extension->FindStringByDottedPath("manifest.update_url")) {
      update_url = GURL(*spec);
      if (!update_url.is_valid()) {
        continue;
      }
    } else if (!extension->FindBool("from_webstore").value_or(false)) {
      continue;
    }
    extensions.Append(
        base::DictValue().Set("id", id).Set("updateUrl", update_url.spec()));
  }
  return extensions;
}

// --- Encrypted Chromium stores ----------------------------------------------

constexpr char kLoginColumns[] =
    "origin_url, action_url, username_element, username_value, "
    "password_element, password_value, submit_element, signon_realm, "
    "date_created, blacklisted_by_user, scheme, password_type, times_used, "
    "display_name, icon_url, federation_url, skip_zero_click, "
    "generation_upload_status, date_last_used, date_password_modified, "
    "sender_email, sender_name, date_received, sharing_notification_displayed, "
    "sender_profile_image_url, date_last_filled, actor_login_approved";

constexpr char kCookieColumns[] =
    "creation_utc, host_key, top_frame_site_key, name, value, encrypted_value, "
    "path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires, "
    "is_persistent, priority, samesite, source_scheme, source_port, "
    "last_update_utc, source_type, has_cross_site_ancestor";

base::FilePath CookiesPath(const base::FilePath& profile) {
  const auto network = profile.AppendASCII("Network").AppendASCII("Cookies");
  return base::PathExists(network) ? network : profile.AppendASCII("Cookies");
}

bool EncryptedStoreExists(const base::FilePath& profile,
                          std::string_view category) {
  if (category == "passwords") {
    return base::PathExists(profile.AppendASCII("Login Data")) ||
           base::PathExists(profile.AppendASCII("Login Data For Account"));
  }
  return base::PathExists(CookiesPath(profile));
}

// Passwords from the profile's and then the account's login store, or the
// profile's cookies, decrypted with `key`. With `private_bytes` text that is
// not UTF-8 is kept as bytes for the new-profile worker; otherwise it fails
// the read.
base::DictValue ReadEncryptedStores(const base::FilePath& profile,
                                    std::string_view category,
                                    const SourceKey& key,
                                    bool private_bytes) {
  const bool cookies = category == "cookies";
  if (!cookies && category != "passwords") {
    return Error("Unknown encrypted category");
  }
  std::vector<base::FilePath> paths;
  if (cookies) {
    if (const auto path = CookiesPath(profile); base::PathExists(path)) {
      paths.push_back(path);
    }
  } else {
    for (const char* name : {"Login Data", "Login Data For Account"}) {
      if (auto path = profile.AppendASCII(name); base::PathExists(path)) {
        paths.push_back(std::move(path));
      }
    }
  }
  base::ListValue rows;
  if (paths.empty()) {
    return base::DictValue().Set(category, std::move(rows));
  }
  // The same login in both stores is brought over once.
  std::set<std::string> seen_passwords;
  size_t encrypted_values = 0;
  size_t decrypted_values = 0;
  for (const auto& path : paths) {
    ChromiumCopy db = cookies ? ChromiumCopy("Cookie")
                              : ChromiumCopy("Passwords");
    if (!db.Open(path)) {
      return Error(kEncryptedNotOpened);
    }
    auto query = db.Statement(std::string("SELECT ") +
                              (cookies ? kCookieColumns : kLoginColumns) +
                              (cookies ? " FROM cookies" : " FROM logins"));
    if (!query.is_valid()) {
      return Error(kEncryptedColumns);
    }
    while (query.Step()) {
      // A site the person said never to save for keeps no name or password.
      const bool blocked = !cookies && query.ColumnBool(9);
      const std::string encrypted = query.ColumnBlobAsString(5);
      const std::string host = cookies ? query.ColumnString(1) : std::string();
      // A cookie's plain value, when it has one, wins over its encrypted one.
      std::optional<std::string> secret =
          cookies ? std::optional<std::string>(query.ColumnString(4))
                  : std::nullopt;
      if (blocked) {
        secret = std::string();
      } else if (cookies && !secret->empty()) {
        // Kept as it is; it counts toward neither tally below.
      } else if (!encrypted.empty()) {
        ++encrypted_values;
        // Only "v10" values are encrypted; anything else is read as it is.
        secret = encrypted.starts_with("v10")
                     ? DecryptSourceValue(encrypted, key)
                     : std::optional<std::string>(encrypted);
        if (!secret) {
          continue;
        }
        if (cookies) {
          // Chromium binds each cookie value to its host with a SHA-256
          // prefix; one that does not match is left out.
          const auto digest = crypto::hash::Sha256(host);
          if (secret->size() < digest.size() ||
              !std::ranges::equal(std::string_view(*secret).substr(
                                      0, digest.size()),
                                  digest, [](char a, uint8_t b) {
                                    return static_cast<uint8_t>(a) == b;
                                  })) {
            continue;
          }
          secret->erase(0, digest.size());
        }
        ++decrypted_values;
      } else {
        secret = std::string();
      }
      if (!private_bytes && !base::IsStringUTF8(*secret)) {
        return Error(
            "Decoded category exceeds its bounds or contains invalid text");
      }
      base::DictValue row;
      const auto set_text = [&](std::string_view name, std::string text) {
        if (private_bytes) {
          SetEncryptedSourceBytes(row, name, std::move(text));
        } else {
          row.Set(name, std::move(text));
        }
      };
      set_text("secret", std::move(*secret));
      if (cookies) {
        set_text("host", host);
        set_text("name", query.ColumnString(3));
        set_text("path", query.ColumnString(6));
        set_text("partition", query.ColumnString(2));
        row.Set("created", base::NumberToString(query.ColumnInt64(0)));
        row.Set("expires", base::NumberToString(query.ColumnInt64(7)));
        row.Set("accessed", base::NumberToString(query.ColumnInt64(10)));
        row.Set("secure", query.ColumnBool(8));
        row.Set("httpOnly", query.ColumnBool(9));
        row.Set("sameSite", query.ColumnInt(14));
        row.Set("priority", query.ColumnInt(13));
        row.Set("crossSite", query.ColumnBool(19));
        row.Set("sourceScheme", query.ColumnInt(15));
        row.Set("sourcePort", query.ColumnInt(16));
        row.Set("sourceType", query.ColumnInt(18));
        row.Set("updated", base::NumberToString(query.ColumnInt64(17)));
      } else {
        for (const auto [field, column] :
             {std::pair{"url", 0},
              {"action", 1},
              {"usernameElement", 2},
              {"username", 3},
              {"passwordElement", 4},
              {"submitElement", 6},
              {"realm", 7},
              {"displayName", 13},
              {"iconUrl", 14},
              {"federationUrl", 15},
              {"senderEmail", 20},
              {"senderName", 21},
              {"senderProfileImageUrl", 24}}) {
          set_text(field, query.ColumnString(column));
        }
        for (const auto [field, column] :
             {std::pair{"created", 8},
              {"used", 18},
              {"modified", 19},
              {"received", 22},
              {"filled", 25}}) {
          row.Set(field, base::NumberToString(query.ColumnInt64(column)));
        }
        row.Set("timesUsed", query.ColumnInt(12));
        row.Set("scheme", query.ColumnInt(10));
        row.Set("passwordType", query.ColumnInt(11));
        row.Set("skipZeroClick", query.ColumnBool(16));
        row.Set("generationUploadStatus", query.ColumnInt(17));
        row.Set("sharingNotificationDisplayed", query.ColumnBool(23));
        row.Set("actorLoginApproved", query.ColumnBool(26));
        row.Set("blocked", blocked);
        if (blocked) {
          row.Set("username", "");
        }
        // One login per realm, name, password and blocked state; the first
        // kept. Name and password compare as their UTF-16 round trip.
        const auto text = [&](std::string_view name) {
          return std::string(*GetEncryptedSourceBytes(row, name));
        };
        const auto identity =
            text("realm") + "\n" +
            base::UTF16ToUTF8(base::UTF8ToUTF16(text("username"))) + "\n" +
            base::UTF16ToUTF8(base::UTF8ToUTF16(text("secret"))) + "\n" +
            (blocked ? "1" : "0");
        if (!seen_passwords.insert(identity).second) {
          continue;
        }
      }
      if (!private_bytes) {
        for (const auto [field, value] : row) {
          if (value.is_string() && !base::IsStringUTF8(value.GetString())) {
            return Error("Decoded source metadata contains invalid text");
          }
        }
      }
      rows.Append(std::move(row));
    }
    if (!query.Succeeded()) {
      return Error(kEncryptedRowsFailed);
    }
  }
  // A store whose every encrypted value failed is not read, though one value
  // that fails among others is only left out.
  if (encrypted_values && !decrypted_values) {
    return Error(cookies ? "Source cookies could not be decrypted"
                         : "Source passwords could not be decrypted");
  }
  return base::DictValue().Set(category, std::move(rows));
}

// --- Firefox readers --------------------------------------------------------

base::DictValue ReadFirefoxHistory(const base::FilePath& profile) {
  SourceDatabase db;
  if (const char* error = db.Snapshot(profile.AppendASCII("places.sqlite"))) {
    return Error(error);
  }
  Query query(db.get(),
              (std::string("SELECT p.url, p.title, v.visit_date, v.visit_type, "
                           "p.visit_count, p.typed FROM moz_historyvisits v "
                           "JOIN moz_places p ON p.id = v.place_id ORDER BY "
                           "v.visit_date DESC LIMIT ") +
               kHistoryLimit)
                  .c_str());
  if (!query.valid()) {
    return Error("Source history schema lacks required columns");
  }
  // The newest visits, and of those what fits: a long history is cut at its
  // old end, not refused whole.
  base::ListValue visits;
  size_t bytes = 0;
  bool full = false;
  while (query.Step()) {
    auto url = query.Text(0);
    auto title = query.Text(1);
    bytes += url.size() + title.size() + 128;
    if (bytes > kMaxFirefoxHistoryBytes) {
      full = true;
      break;
    }
    visits.Append(base::DictValue()
                      .Set("url", std::move(url))
                      .Set("title", std::move(title))
                      .Set("timeMicros", base::NumberToString(query.Int64(2)))
                      .Set("transition", query.Int(3))
                      .Set("visitCount", query.Int(4))
                      .Set("typedCount", query.Int(5))
                      .Set("unixTime", true));
  }
  if (!full && !query.Done()) {
    return Error("History snapshot failed during row reading");
  }
  return base::DictValue().Set("visits", std::move(visits));
}

struct FirefoxBookmark {
  int64_t id = 0;
  int64_t parent = 0;
  int type = 0;
  base::DictValue row;
  std::string guid;
  bool visited = false;
};

// The first rows in tree order: depth first from the root, each folder's
// children by position. A folder comes before anything in it, so what is kept
// is a whole tree cut at its end, and bookmarks past the limit are counted as
// left out. Tags are not walked into; the import leaves them out.
base::DictValue ReadFirefoxBookmarks(const base::FilePath& profile) {
  SourceDatabase db;
  if (const char* error = db.Snapshot(profile.AppendASCII("places.sqlite"))) {
    return Error(error);
  }
  Query query(db.get(),
              "SELECT b.id, b.type, b.parent, b.title, b.dateAdded, b.guid, "
              "p.url FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id = "
              "b.fk ORDER BY b.parent, b.position LIMIT 2000000");
  if (!query.valid()) {
    return Error("Firefox bookmark schema lacks required columns");
  }
  std::vector<FirefoxBookmark> nodes;
  // Rows come ordered by parent, so each parent's children are contiguous.
  std::map<int64_t, size_t> first_child;
  while (query.Step()) {
    FirefoxBookmark node;
    node.id = query.Int64(0);
    node.type = query.Int(1);
    node.parent = query.Int64(2);
    first_child.emplace(node.parent, nodes.size());
    node.guid = query.Text(5);
    node.row.Set("id", static_cast<double>(node.id));
    node.row.Set("type", node.type);
    node.row.Set("parent", static_cast<double>(node.parent));
    node.row.Set("title", query.Text(3));
    node.row.Set("createdUnixMicros", base::NumberToString(query.Int64(4)));
    node.row.Set("url", query.Text(6));
    // places.sqlite names its fixed roots by guid.
    for (const auto& root : kFirefoxRoots) {
      if (node.guid == root.guid) {
        node.row.Set("root", root.root);
      }
    }
    nodes.push_back(std::move(node));
  }
  if (!query.Done()) {
    return Error("Firefox bookmark reading failed");
  }
  base::ListValue rows;
  std::vector<size_t> stack;
  const auto push_children = [&](int64_t parent) {
    const auto found = first_child.find(parent);
    if (found == first_child.end()) {
      return;
    }
    size_t end = found->second;
    while (end < nodes.size() && nodes[end].parent == parent) {
      ++end;
    }
    for (size_t i = end; i > found->second; --i) {
      stack.push_back(i - 1);
    }
  };
  push_children(0);
  int left_out = 0;
  while (!stack.empty()) {
    auto& node = nodes[stack.back()];
    stack.pop_back();
    if (node.visited) {
      continue;
    }
    node.visited = true;
    if (rows.size() < kMaxFirefoxBookmarks) {
      rows.Append(node.row.Clone());
    } else if (node.type == kFirefoxBookmarkType) {
      ++left_out;
    }
    if (node.guid != kTagsGuid) {
      push_children(node.id);
    }
  }
  return base::DictValue()
      .Set("firefoxBookmarks", std::move(rows))
      .Set("leftOutBookmarks", left_out);
}

// The most recently used cookies. One this reader cannot carry is left out
// and counted, never failing the rest: nearly every real profile has
// container or partitioned cookies, which belong to a context Aux has no
// counterpart for here.
base::DictValue ReadFirefoxCookies(const base::FilePath& profile) {
  SourceDatabase db;
  if (const char* error = db.Snapshot(profile.AppendASCII("cookies.sqlite"))) {
    return Error(error);
  }
  Query query(db.get(),
              "SELECT host, name, path, value, creationTime, expiry, "
              "lastAccessed, isSecure, isHttpOnly, sameSite, originAttributes "
              "FROM moz_cookies ORDER BY lastAccessed DESC LIMIT 50000");
  if (!query.valid()) {
    return Error("Firefox cookie schema lacks required columns");
  }
  base::ListValue cookies;
  size_t bytes = 0;
  int skipped = 0;
  while (query.Step()) {
    if (!query.Text(10).empty()) {
      ++skipped;
      continue;
    }
    base::DictValue row;
    size_t row_bytes = 0;
    bool valid = true;
    for (const auto [field, column] :
         {std::pair{"host", 0}, {"name", 1}, {"path", 2}, {"secret", 3}}) {
      auto text = query.Text(column);
      row_bytes += text.size();
      valid &= base::IsStringUTF8(text);
      row.Set(field, std::move(text));
    }
    if (!valid || bytes + row_bytes > kMaxFirefoxCookieBytes) {
      ++skipped;
      continue;
    }
    bytes += row_bytes;
    constexpr int64_t kMax = std::numeric_limits<int64_t>::max();
    const int64_t created = query.Int64(4);
    const int64_t expiry = query.Int64(5);
    const int64_t accessed = query.Int64(6);
    if (created < 0 || accessed < 0 ||
        created > kMax - kUnixEpochInWindowsMicros ||
        accessed > kMax - kUnixEpochInWindowsMicros || expiry < 0 ||
        expiry > (kMax - kUnixEpochInWindowsMicros) /
                     base::Time::kMicrosecondsPerSecond) {
      ++skipped;
      continue;
    }
    // 0 none, 1 lax, 2 strict; Firefox writes 256 for "not set".
    const int same_site = query.Int(9);
    row.Set("created",
            base::NumberToString(created + kUnixEpochInWindowsMicros));
    row.Set("accessed",
            base::NumberToString(accessed + kUnixEpochInWindowsMicros));
    row.Set("expires",
            base::NumberToString(expiry ? expiry * base::Time::kMicrosecondsPerSecond +
                                              kUnixEpochInWindowsMicros
                                        : 0));
    row.Set("secure", query.Bool(7));
    row.Set("httpOnly", query.Bool(8));
    row.Set("sameSite", same_site >= 0 && same_site <= 2 ? same_site : -1);
    row.Set("priority", 1);
    row.Set("partition", "");
    row.Set("crossSite", false);
    row.Set("sourceScheme", 0);
    row.Set("sourcePort", -1);
    row.Set("sourceType", 3);
    row.Set("updated",
            base::NumberToString(accessed + kUnixEpochInWindowsMicros));
    cookies.Append(std::move(row));
  }
  if (!query.Done()) {
    return Error("Firefox cookie snapshot could not be read completely");
  }
  return base::DictValue()
      .Set("cookies", std::move(cookies))
      .Set("skippedRows", skipped);
}

// --- Arc ----------------------------------------------------------------------

constexpr char kUntitledSpace[] = "Untitled Space";
constexpr char kUntitledFolder[] = "Untitled Folder";

// Arc stores its sidebar as alternating id / value arrays; a value may wrap
// the item in {"value": ...}.
const base::DictValue& ArcValue(const base::DictValue& item) {
  if (const auto* value = item.FindDict("value")) {
    return *value;
  }
  return item;
}

// Items by id, looked up once per item of a sidebar that can hold thousands;
// the first of a repeated id wins.
class ArcItems {
 public:
  explicit ArcItems(const base::ListValue& items) {
    for (size_t i = 0; i + 1 < items.size(); i += 2) {
      if (!items[i].is_string()) {
        continue;
      }
      by_id_.emplace(items[i].GetString(),
                     items[i + 1].is_dict() ? &ArcValue(items[i + 1].GetDict())
                                            : nullptr);
    }
  }

  const base::DictValue* Find(std::string_view id) const {
    const auto found = by_id_.find(id);
    return found == by_id_.end() ? nullptr : found->second.get();
  }

 private:
  std::map<std::string, raw_ptr<const base::DictValue>, std::less<>> by_id_;
};

// Where the sidebar's items and Spaces are: the current layout's container,
// else an older sync state.
struct ArcLists {
  raw_ptr<const base::DictValue> container = nullptr;
  raw_ptr<const base::ListValue> items = nullptr;
  raw_ptr<const base::ListValue> spaces = nullptr;
};

ArcLists FindArcLists(const base::DictValue& document) {
  if (const auto* containers =
          document.FindListByDottedPath("sidebar.containers")) {
    for (const auto& value : *containers) {
      const auto* container = value.GetIfDict();
      const auto* items = container ? container->FindList("items") : nullptr;
      const auto* spaces = container ? container->FindList("spaces") : nullptr;
      if (items && spaces && !items->empty() && !spaces->empty()) {
        return {container, items, spaces};
      }
    }
  }
  ArcLists lists;
  lists.items = document.FindListByDottedPath("sidebarSyncState.items");
  lists.spaces = document.FindListByDottedPath("sidebarSyncState.spaceModels");
  if (!lists.items || !lists.spaces) {
    lists.items =
        document.FindListByDottedPath("firebaseSyncState.syncData.items");
    lists.spaces =
        document.FindListByDottedPath("firebaseSyncState.syncData.spaceModels");
  }
  return lists;
}

// Arc's sidebar sits beside its User Data, read-only like every source.
std::optional<base::DictValue> ReadArcDocument(const base::FilePath& profile) {
  return ReadJsonDict(
      profile.DirName().DirName().AppendASCII("StorableSidebar.json"));
}

// Whether a Space or Favorites descriptor belongs to the profile directory
// `selected`. Arc names its first profile only as "default".
bool ArcProfileMatches(const base::DictValue& descriptor,
                       std::string_view selected) {
  if (selected == "Default" && descriptor.FindBool("default").value_or(false)) {
    return true;
  }
  const auto* directory =
      descriptor.FindStringByDottedPath("custom._0.directoryBasename");
  return directory && *directory == selected;
}

// The item id a Space pins. Its container ids are (marker, id) pairs; the
// pinned marker is {"pinned": ...} in the current format and the string
// "pinned" in the one before it.
std::optional<std::string> ArcPinnedContainer(const base::DictValue& space) {
  if (const auto* current = space.FindList("newContainerIDs")) {
    for (size_t i = 0; i + 1 < current->size(); i += 2) {
      if ((*current)[i].is_dict() && (*current)[i + 1].is_string() &&
          (*current)[i].GetDict().contains("pinned")) {
        return (*current)[i + 1].GetString();
      }
    }
  }
  if (const auto* legacy = space.FindList("containerIDs")) {
    for (size_t i = 0; i + 1 < legacy->size(); i += 2) {
      if ((*legacy)[i].is_string() && (*legacy)[i + 1].is_string() &&
          (*legacy)[i].GetString() == "pinned") {
        return (*legacy)[i + 1].GetString();
      }
    }
  }
  return std::nullopt;
}

// Calls `visit` with each of the profile's Spaces, in sidebar order.
template <typename Visit>
void ForEachArcSpace(const ArcLists& lists,
                     std::string_view selected,
                     Visit visit) {
  for (size_t i = 1; i < lists.spaces->size(); i += 2) {
    if (!(*lists.spaces)[i].is_dict()) {
      continue;
    }
    const auto& space = ArcValue((*lists.spaces)[i].GetDict());
    const auto* profile = space.FindDict("profile");
    if (profile && ArcProfileMatches(*profile, selected)) {
      visit(space);
    }
  }
}

void AppendArcBookmark(base::ListValue& rows,
                       const std::string& title,
                       const base::ListValue& path,
                       const GURL* url) {
  base::DictValue row;
  row.Set("root", "other");
  row.Set("path", path.Clone());
  row.Set("title", url && title.empty() ? url->spec() : title);
  row.Set("folder", !url);
  row.Set("arcSidebar", true);
  row.Set("createdWindowsMicros", NowWindowsMicros());
  if (url) {
    row.Set("url", url->spec());
  }
  rows.Append(std::move(row));
}

void AppendArcItem(const ArcItems& items,
                   const std::string& id,
                   std::set<std::string>& visited,
                   const base::ListValue& path,
                   base::ListValue& rows) {
  // One call per nested folder: a sidebar nested without end would otherwise
  // run this worker out of stack.
  if (path.size() > kMaxArcDepth || !visited.insert(id).second) {
    return;
  }
  const auto* item = items.Find(id);
  if (!item) {
    return;
  }
  if (item->FindDictByDottedPath("data.list")) {
    const auto* custom = item->FindString("title");
    const std::string title = custom ? *custom : kUntitledFolder;
    AppendArcBookmark(rows, title, path, nullptr);
    const auto next = path.Clone().Append(title);
    if (const auto* children = item->FindList("childrenIds")) {
      for (const auto& child : *children) {
        if (child.is_string()) {
          AppendArcItem(items, child.GetString(), visited, next, rows);
        }
      }
    }
    return;
  }
  const auto* saved = item->FindStringByDottedPath("data.tab.savedURL");
  if (!saved) {
    return;
  }
  const GURL url(*saved);
  if (!url.is_valid() || ExcludedChromiumUrl(url)) {
    return;
  }
  const auto* title = item->FindString("title");
  if (!title) {
    title = item->FindStringByDottedPath("data.tab.savedTitle");
  }
  AppendArcBookmark(rows, title ? *title : url.spec(), path, &url);
}

// The profile's Spaces as bookmark folders under Other Bookmarks; a Space
// with nothing pinned that can be kept is left out.
void AppendArcSidebarBookmarks(const base::FilePath& profile,
                               base::ListValue& rows) {
  const auto document = ReadArcDocument(profile);
  const auto lists = document ? FindArcLists(*document) : ArcLists();
  if (!lists.items || !lists.spaces) {
    return;
  }
  const ArcItems items(*lists.items);
  ForEachArcSpace(lists, profile.BaseName().value(),
                  [&](const base::DictValue& space) {
                    const auto pinned = ArcPinnedContainer(space);
                    const auto* container =
                        pinned && !pinned->empty() ? items.Find(*pinned)
                                                   : nullptr;
                    const auto* children =
                        container ? container->FindList("childrenIds")
                                  : nullptr;
                    if (!children) {
                      return;
                    }
                    const auto* custom = space.FindString("title");
                    const std::string title = custom ? *custom : kUntitledSpace;
                    const auto path = base::ListValue().Append(title);
                    base::ListValue contents;
                    std::set<std::string> visited;
                    for (const auto& child : *children) {
                      if (child.is_string()) {
                        AppendArcItem(items, child.GetString(), visited, path,
                                      contents);
                      }
                    }
                    if (contents.empty()) {
                      return;
                    }
                    AppendArcBookmark(rows, title, base::ListValue(), nullptr);
                    for (auto& child : contents) {
                      rows.Append(std::move(child));
                    }
                  });
}

// Arc → Aux Spaces. A tab is {title, url, renamed?}; a folder is
// {title, children}. Only pages Aux can open again are kept.
std::optional<base::DictValue> ArcEntry(const ArcItems& items,
                                        const std::string& id,
                                        std::set<std::string>& visited,
                                        size_t depth) {
  if (depth > kMaxArcDepth || !visited.insert(id).second) {
    return std::nullopt;
  }
  const auto* item = items.Find(id);
  if (!item) {
    return std::nullopt;
  }
  const auto* title = item->FindString("title");
  if (item->FindDictByDottedPath("data.list")) {
    base::ListValue children;
    if (const auto* ids = item->FindList("childrenIds")) {
      for (const auto& child : *ids) {
        if (!child.is_string()) {
          continue;
        }
        if (auto entry =
                ArcEntry(items, child.GetString(), visited, depth + 1)) {
          children.Append(std::move(*entry));
        }
      }
    }
    return base::DictValue()
        .Set("title", title && !title->empty() ? *title : kUntitledFolder)
        .Set("children", std::move(children));
  }
  const auto* saved = item->FindStringByDottedPath("data.tab.savedURL");
  const GURL url(saved ? *saved : std::string());
  if (!url.is_valid() || (!url.SchemeIsHTTPOrHTTPS() && !url.SchemeIsFile())) {
    return std::nullopt;
  }
  base::DictValue entry;
  entry.Set("url", url.spec());
  // Arc sets `title` only when the person renamed the pin.
  if (title && !title->empty()) {
    entry.Set("title", *title);
    entry.Set("renamed", true);
  } else {
    const auto* saved_title = item->FindStringByDottedPath("data.tab.savedTitle");
    entry.Set("title",
              saved_title && !saved_title->empty() ? *saved_title : url.spec());
  }
  return entry;
}

std::optional<std::string> ArcColor(const base::DictValue& color) {
  const auto red = color.FindDouble("red");
  const auto green = color.FindDouble("green");
  const auto blue = color.FindDouble("blue");
  if (!red || !green || !blue) {
    return std::nullopt;
  }
  // Extended sRGB components may fall outside 0..1.
  const auto channel = [](double value) {
    return static_cast<int>(std::lround(std::clamp(value, 0.0, 1.0) * 255));
  };
  return base::StringPrintf("#%02X%02X%02X", channel(*red), channel(*green),
                            channel(*blue));
}

// Arc nests a theme's colors in kinds and gradients that vary by version:
// every color found, depth first and in key order, counts once.
void AddArcColors(const base::Value& value,
                  base::ListValue& colors,
                  size_t depth) {
  if (colors.size() >= kMaxArcColors || depth > kMaxArcColorDepth) {
    return;
  }
  if (const auto* dict = value.GetIfDict()) {
    if (auto color = ArcColor(*dict)) {
      if (std::ranges::find(colors, base::Value(*color)) == colors.end()) {
        colors.Append(std::move(*color));
      }
      return;
    }
    for (const auto [key, child] : *dict) {
      AddArcColors(child, colors, depth + 1);
    }
  } else if (const auto* list = value.GetIfList()) {
    for (const auto& item : *list) {
      AddArcColors(item, colors, depth + 1);
    }
  }
}

// The background's colors in order (one, or a two- or three-stop gradient),
// else the palette's mid tone.
base::ListValue ArcColors(const base::DictValue& space) {
  base::ListValue colors;
  const auto* theme = space.FindDictByDottedPath("customInfo.windowTheme");
  if (!theme) {
    return colors;
  }
  if (const auto* background = theme->Find("background")) {
    AddArcColors(*background, colors, 0);
  }
  if (const auto* mid =
          theme->FindDictByDottedPath("primaryColorPalette.midTone");
      colors.empty() && mid) {
    if (auto color = ArcColor(*mid)) {
      colors.Append(std::move(*color));
    }
  }
  return colors;
}

// A Space's emoji: text in either key, or in older files a code point.
std::string ArcIcon(const base::DictValue& space) {
  const auto* icon_type = space.FindDictByDottedPath("customInfo.iconType");
  if (!icon_type) {
    return std::string();
  }
  for (const char* key : {"emoji_v2", "emoji"}) {
    if (const auto* emoji = icon_type->FindString(key);
        emoji && !emoji->empty() && emoji->size() <= kMaxArcIconBytes) {
      return *emoji;
    }
  }
  std::string icon;
  if (const auto code_point = icon_type->FindInt("emoji");
      code_point && *code_point > ' ' && base::IsValidCharacter(*code_point)) {
    base::WriteUnicodeCharacter(*code_point, &icon);
  }
  return icon;
}

// The profile's Spaces and Favorites as ImportSpaces takes them. An item
// pinned in several places lands once, where it is first met.
base::DictValue ReadArcSpaces(const base::FilePath& profile) {
  const auto document = ReadArcDocument(profile);
  const auto lists = document ? FindArcLists(*document) : ArcLists();
  if (!lists.items || !lists.spaces) {
    return base::DictValue();
  }
  const auto selected = profile.BaseName().value();
  const ArcItems items(*lists.items);
  std::set<std::string> visited;
  const auto children_of = [&](std::string_view container_id) {
    base::ListValue entries;
    const auto* container = items.Find(container_id);
    const auto* ids = container ? container->FindList("childrenIds") : nullptr;
    if (!ids) {
      return entries;
    }
    for (const auto& child : *ids) {
      if (!child.is_string()) {
        continue;
      }
      if (auto entry = ArcEntry(items, child.GetString(), visited, 0)) {
        entries.Append(std::move(*entry));
      }
    }
    return entries;
  };
  base::ListValue spaces;
  ForEachArcSpace(lists, selected, [&](const base::DictValue& space) {
    base::DictValue entry;
    const auto* title = space.FindString("title");
    entry.Set("title", title && !title->empty() ? *title : kUntitledSpace);
    if (auto icon = ArcIcon(space); !icon.empty()) {
      entry.Set("icon", std::move(icon));
    }
    if (auto colors = ArcColors(space); !colors.empty()) {
      entry.Set("colors", std::move(colors));
    }
    const auto pinned = ArcPinnedContainer(space);
    entry.Set("entries", pinned ? children_of(*pinned) : base::ListValue());
    spaces.Append(std::move(entry));
  });
  // Favorites: alternating profile descriptor / container id, like Spaces.
  base::ListValue pins;
  const auto* top = lists.container
                        ? lists.container->FindList("topAppsContainerIDs")
                        : nullptr;
  for (size_t i = 0; top && i + 1 < top->size(); i += 2) {
    if ((*top)[i].is_dict() && (*top)[i + 1].is_string() &&
        ArcProfileMatches((*top)[i].GetDict(), selected)) {
      for (auto& entry : children_of((*top)[i + 1].GetString())) {
        pins.Append(std::move(entry));
      }
    }
  }
  return base::DictValue()
      .Set("spaces", std::move(spaces))
      .Set("pins", std::move(pins));
}

// --- Zen ----------------------------------------------------------------------

// A session with thousands of tabs decodes to a few MB; past the caps a file
// is broken or hostile.
std::optional<base::DictValue> ReadMozLz4Json(const base::FilePath& path) {
  if (base::IsLink(path)) {
    return std::nullopt;
  }
  std::string file;
  if (!base::ReadFileToStringWithMaxSize(path, &file, kMaxZenSessionBytes)) {
    return std::nullopt;
  }
  const auto json = DecodeMozLz4(file, kMaxZenDecodedBytes);
  if (!json) {
    return std::nullopt;
  }
  return base::JSONReader::ReadDict(*json, base::JSON_PARSE_RFC);
}

bool HasSpaces(const base::DictValue& sidebar) {
  const auto* spaces = sidebar.FindList("spaces");
  return spaces && !spaces->empty();
}

// Zen's sidebar, newest form first: its own session file and that file's
// backups, then Firefox's session file, then the workspaces and pins it kept
// in places.sqlite before that.
std::optional<base::DictValue> ZenSidebar(const base::FilePath& profile) {
  const auto backups = profile.AppendASCII("zen-sessions-backup");
  std::vector<base::FilePath> sidebars = {
      profile.AppendASCII("zen-sessions.jsonlz4"),
      backups.AppendASCII("clean.jsonlz4"),
      backups.AppendASCII("recovery.baklz4"),
  };
  // Dated backups, newest first.
  std::vector<base::FilePath> dated;
  base::FileEnumerator files(backups, false, base::FileEnumerator::FILES,
                             "zen-sessions-*.jsonlz4");
  for (auto path = files.Next(); !path.empty(); path = files.Next()) {
    dated.push_back(path);
  }
  std::ranges::sort(dated, std::greater<>());
  sidebars.insert(sidebars.end(), dated.begin(), dated.end());
  for (const auto& path : sidebars) {
    if (auto sidebar = ReadMozLz4Json(path); sidebar && HasSpaces(*sidebar)) {
      return sidebar;
    }
  }
  // Firefox's session store: the file written at shutdown, then the running
  // session's, then older ones. The first that holds a sidebar is used.
  const auto session_backups = profile.AppendASCII("sessionstore-backups");
  std::optional<base::DictValue> session;
  for (const auto& path : {profile.AppendASCII("sessionstore.jsonlz4"),
                           session_backups.AppendASCII("recovery.jsonlz4"),
                           session_backups.AppendASCII("recovery.baklz4"),
                           session_backups.AppendASCII("previous.jsonlz4")}) {
    if (const auto data = ReadMozLz4Json(path)) {
      session = ZenSidebarFromSession(*data);
      if (session) {
        break;
      }
    }
  }
  if (session && HasSpaces(*session)) {
    return session;
  }
  SourceDatabase db;
  if (db.Snapshot(profile.AppendASCII("places.sqlite"))) {
    return session;
  }
  auto sidebar = ZenSidebarFromPlaces(
      Rows(db.get(), "SELECT * FROM zen_workspaces ORDER BY created_at ASC"),
      Rows(db.get(), "SELECT * FROM zen_pins ORDER BY position ASC"));
  if (session) {
    // The pins came from places; the session adds what was open.
    if (const auto* tabs = session->FindList("tabs")) {
      auto* sidebar_tabs = sidebar.FindList("tabs");
      for (const auto& tab : *tabs) {
        if (sidebar_tabs && tab.is_dict() &&
            !tab.GetDict().FindBool("pinned").value_or(false)) {
          sidebar_tabs->Append(tab.Clone());
        }
      }
    }
    if (const auto* groups = session->FindList("groups")) {
      sidebar.Set("groups", groups->Clone());
    }
  }
  return sidebar;
}

}  // namespace

base::DictValue ReadCategory(const base::FilePath& profile,
                             bool firefox,
                             std::string category) {
  if (category == "searchEngine") {
    return ReadSearchEngine(profile);
  }
  if (firefox) {
    if (category == "history") {
      return ReadFirefoxHistory(profile);
    }
    if (category == "bookmarks") {
      return ReadFirefoxBookmarks(profile);
    }
    if (category == "cookies") {
      return ReadFirefoxCookies(profile);
    }
    if (category == "preferences") {
      return Error("Firefox preference migration is not supported");
    }
    return Error(kSeparateMigrator);
  }
  if (category == "history") {
    return ReadChromiumHistory(profile);
  }
  if (category == "bookmarks") {
    return ReadPlainChromiumBookmarks(profile);
  }
  if (category == "preferences") {
    return ReadChromiumPreferences(profile);
  }
  return Error(kSeparateMigrator);
}

base::ListValue DiscoverSources() {
  const auto home = GetSourceHome();
  if (!home) {
    return {};
  }
  // Entries by their place in kListOrder; an empty one was not found.
  std::vector<base::DictValue> found(kListOrder.size());
  const auto keep = [&](std::string_view id,
                        std::optional<base::DictValue> entry) {
    if (entry) {
      found[std::ranges::find(kListOrder, id) - kListOrder.begin()] =
          std::move(*entry);
    }
  };
  for (const auto& source : kChromiumSources) {
    keep(source.id, DiscoverChromium(*home, source));
  }
  for (const auto& source : kFirefoxSources) {
    keep(source.id, DiscoverFirefox(*home, source));
  }
  keep("safari", DiscoverSafari(*home));
  keep("orion", DiscoverOrion(*home));
  base::ListValue sources;
  for (size_t i = 0; i < found.size(); ++i) {
    if (found[i].empty()) {
      continue;
    }
    // Setup shows each browser by its own app icon; a fixture has none.
    if (!home->fixture) {
      if (auto icon = SourceApplicationIcon(kListOrder[i]); !icon.empty()) {
        found[i].Set("icon", std::move(icon));
      }
    }
    sources.Append(std::move(found[i]));
  }
  return sources;
}

base::ListValue DiscoverChromiumSourceProfiles(std::string source) {
  const auto home = GetSourceHome();
  const auto* chromium = FindChromiumSource(source);
  if (!home || !chromium) {
    return {};
  }
  return ChromiumProfiles(
      ApplicationSupport(*home).Append(chromium->directory),
      source == "atlas");
}

base::DictValue ReadChromiumMigrationSnapshot(
    const base::FilePath& profile,
    std::string source,
    std::vector<std::string> categories,
    bool include_extensions,
    bool read_bookmarks) {
  bool needs_key = false;
  for (const auto& category : categories) {
    if (((category == "passwords" || category == "cookies") &&
         EncryptedStoreExists(profile, category)) ||
        (category == "bookmarks" && read_bookmarks &&
         BookmarksNeedSourceKey(profile))) {
      needs_key = true;
    }
  }
  // The Keychain prompt is the one step the person can refuse. Refused or
  // unreadable, the encrypted categories are skipped and the rest still lands.
  std::optional<SourceKey> key;
  std::string key_error;
  if (needs_key) {
    key = AuthorizeSourceKey(source, key_error);
  }
  base::ListValue snapshots;
  for (const auto& category : categories) {
    const bool encrypted = category == "passwords" || category == "cookies";
    base::DictValue data;
    if (encrypted && !EncryptedStoreExists(profile, category)) {
      data.Set(category, base::ListValue());
    } else if (category == "bookmarks") {
      data = read_bookmarks
                 ? ReadChromiumBookmarks(profile, key ? &*key : nullptr)
                 : base::DictValue().Set("bookmarks", base::ListValue());
      if (const auto* error = data.FindString("error")) {
        data = base::DictValue()
                   .Set("skipped", key_error.empty() ? *error : key_error)
                   .Set("bookmarks", base::ListValue());
      }
    } else if (encrypted) {
      // A store that appeared after the key was asked for was never admitted.
      if (!key && key_error.empty()) {
        return Error("Source encrypted databases changed during snapshot");
      }
      data = key ? ReadEncryptedStores(profile, category, *key, true)
                 : Error(key_error);
      if (const auto* error = data.FindString("error")) {
        data = base::DictValue()
                   .Set("skipped", *error)
                   .Set(category, base::ListValue());
      }
    } else {
      data = ReadCategory(profile, false, category);
    }
    if (const auto* error = data.FindString("error")) {
      return Error(*error);
    }
    if (category == "bookmarks") {
      // Arc's sidebar becomes Spaces; its bookmark-folder form is the
      // fallback.
      if (source == "arc" && data.FindList("bookmarks")) {
        base::ListValue sidebar;
        AppendArcSidebarBookmarks(profile, sidebar);
        data.Set("arcSidebarBookmarks", std::move(sidebar));
        data.Set("spaces", ReadArcSpaces(profile));
      }
      // Each Aside profile is one of its Spaces.
      if (source == "aside") {
        data.Set("spaces", ReadAsideSpace(profile));
      }
    }
    snapshots.Append(std::move(data));
  }
  base::DictValue result;
  result.Set("snapshots", std::move(snapshots));
  if (include_extensions) {
    result.Set("extensions", ReadExtensions(profile));
  }
  return result;
}

bool BookmarksNeedSourceKey(const base::FilePath& profile) {
  const auto encrypted = profile.AppendASCII(kEncryptedBookmarks);
  base::File::Info encrypted_info;
  if (base::IsLink(encrypted) ||
      !base::GetFileInfo(encrypted, &encrypted_info) ||
      encrypted_info.is_directory) {
    return false;
  }
  base::File::Info plain_info;
  return !base::GetFileInfo(profile.AppendASCII("Bookmarks"), &plain_info) ||
         encrypted_info.last_modified >= plain_info.last_modified;
}

base::DictValue ReadChromiumBookmarks(const base::FilePath& profile,
                                      const SourceKey* key) {
  if (!BookmarksNeedSourceKey(profile)) {
    return ReadPlainChromiumBookmarks(profile);
  }
  if (!key) {
    return Error("Source Safe Storage credential is unavailable");
  }
  std::string encrypted;
  if (!base::ReadFileToString(profile.AppendASCII(kEncryptedBookmarks),
                              &encrypted)) {
    return Error(kBookmarksNotRead);
  }
  auto json = DecryptSourceValue(encrypted, *key);
  if (!json) {
    return Error(kBookmarksNotDecrypted);
  }
  auto rows = ChromiumBookmarkRows(*json);
  // The decrypted tree is the person's data; leave no copy behind.
  OPENSSL_cleanse(json->data(), json->size());
  // CBC padding alone can pass with the wrong key; only a document is right.
  if (!rows) {
    return Error(kBookmarksNotDecrypted);
  }
  return base::DictValue().Set("bookmarks", std::move(*rows));
}

base::DictValue ReadEncryptedCategory(const base::FilePath& profile,
                                      std::string category,
                                      const SourceKey& key) {
  return ReadEncryptedStores(profile, category, key, false);
}

base::DictValue ReadEncryptedCategoryForClone(const base::FilePath& profile,
                                              std::string category,
                                              const SourceKey& key) {
  return ReadEncryptedStores(profile, category, key, true);
}

base::ListValue ReadArcSidebarBookmarksForClone(const base::FilePath& profile) {
  base::ListValue rows;
  AppendArcSidebarBookmarks(profile, rows);
  return rows;
}

base::DictValue ReadZenSpaces(const base::FilePath& profile, bool open_tabs) {
  const auto sidebar = ZenSidebar(profile);
  return sidebar ? ZenSpaces(*sidebar, open_tabs) : base::DictValue();
}

base::DictValue ReadFirefoxPasswords(const base::FilePath& profile,
                                     std::string_view primary_password) {
  const auto logins_path = profile.AppendASCII("logins.json");
  const auto key4_path = profile.AppendASCII("key4.db");
  if (!base::PathExists(logins_path)) {
    return base::DictValue().Set("passwords", base::ListValue());
  }
  if (!base::PathExists(key4_path)) {
    return base::DictValue().Set(
        "skipped", "Passwords from a profile this old can\u2019t be read.");
  }
  Key4 key4;
  {
    SourceDatabase db;
    if (const char* error = db.Snapshot(key4_path)) {
      return Error(error);
    }
    const auto meta =
        Rows(db.get(), "SELECT item1, item2 FROM metaData WHERE id = 'password'");
    if (meta.empty() || !meta.front().is_dict()) {
      return base::DictValue().Set("passwords", base::ListValue());
    }
    key4.global_salt = RowBytes(meta.front().GetDict(), "item1");
    key4.password_check = RowBytes(meta.front().GetDict(), "item2");
    const std::string keys_sql = "SELECT a11, a102 FROM nssPrivate LIMIT " +
                                 base::NumberToString(kMaxKey4Keys);
    for (const auto& row : Rows(db.get(), keys_sql.c_str())) {
      if (row.is_dict()) {
        key4.keys.emplace_back(RowBytes(row.GetDict(), "a102"),
                               RowBytes(row.GetDict(), "a11"));
      }
    }
  }
  std::map<std::string, std::string> keys;
  switch (UnlockKey4(key4, primary_password, keys)) {
    case Key4Unlock::kWrongPassword:
      return base::DictValue().Set("primaryPassword", true);
    case Key4Unlock::kUnsupported:
      return base::DictValue().Set(
          "skipped",
          "Passwords in this profile use a format Aux can\u2019t read.");
    case Key4Unlock::kUnlocked:
      break;
  }
  // logins.json is read only once its key is unlocked, and never through a
  // link; one that cannot be read holds no logins.
  std::string logins;
  int skipped = 0;
  base::ListValue rows;
  if (!base::IsLink(logins_path) &&
      base::ReadFileToStringWithMaxSize(logins_path, &logins,
                                        kMaxLoginsBytes)) {
    rows = FirefoxLoginRows(logins, keys, skipped);
  }
  for (auto& [id, unlocked] : keys) {
    OPENSSL_cleanse(unlocked.data(), unlocked.size());
  }
  return base::DictValue()
      .Set("passwords", std::move(rows))
      .Set("skippedRows", skipped);
}

base::DictValue ReadAsideSpace(const base::FilePath& profile) {
  const std::string id = profile.BaseName().AsUTF8Unsafe();
  base::DictValue space;
  std::string title = id;
  const auto state = ReadJsonDict(profile.DirName().AppendASCII("Local State"));
  const auto* cache =
      state ? state->FindDictByDottedPath("profile.info_cache") : nullptr;
  if (const auto* info = cache ? cache->FindDict(id) : nullptr) {
    if (const auto* name = info->FindString("name"); name && !name->empty()) {
      title = *name;
    }
    if (const auto* icon = info->FindString("aside_profile_indicator_icon")) {
      if (auto glyph = AsideIcon(*icon); !glyph.empty()) {
        space.Set("icon", std::move(glyph));
      }
    }
  }
  // The profile's own theme color, when one was chosen.
  if (const auto preferences = ReadJsonDict(
          profile.AppendASCII("Preferences"), kMaxAsidePreferencesBytes)) {
    if (const auto color =
            preferences->FindIntByDottedPath("browser.theme.user_color")) {
      space.Set("colors", base::ListValue().Append(ArgbColor(*color)));
    }
  }
  space.Set("title", title);
  space.Set("entries", base::ListValue());
  return base::DictValue()
      .Set("spaces", base::ListValue().Append(std::move(space)))
      .Set("pins", base::ListValue());
}

base::DictValue ReadAuthorizedCategory(const base::FilePath& profile,
                                       bool firefox,
                                       std::string source,
                                       std::string category) {
  const bool passwords = category == "passwords";
  if (!passwords && !(category == "cookies" && !firefox)) {
    return ReadCategory(profile, firefox, std::move(category));
  }
  if (!EncryptedStoreExists(profile, category)) {
    return Error("Selected source database is unavailable");
  }
  std::string error;
  auto key = AuthorizeSourceKey(source, error);
  if (!key) {
    return Error(error);
  }
  auto data = ReadEncryptedCategory(profile, std::move(category), *key);
  ClearSourceKey(*key);
  return data;
}

}  // namespace aux_import
