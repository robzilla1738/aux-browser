// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include <iostream>
#include <optional>

#include <map>
#include <string>
#include <vector>
#include "base/check.h"
#include "base/command_line.h"
#include "base/environment.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/path_service.h"
#include "chrome/browser/extensions/api/aux_browser_import/migrator.h"
#include "third_party/sqlite/sqlite3.h"
namespace {
void SQLite(const base::FilePath& path, const char* sql) {
  sqlite3* db = nullptr;
  CHECK_EQ(sqlite3_open(path.value().c_str(), &db), SQLITE_OK);
  CHECK_EQ(sqlite3_exec(db, sql, nullptr, nullptr, nullptr), SQLITE_OK);
  CHECK_EQ(sqlite3_close(db), SQLITE_OK);
}
void CheckProfileDiscovery() {
  base::FilePath previous_home;
  CHECK(base::PathService::Get(base::DIR_HOME, &previous_home));
  base::ScopedTempDir discovery_home;
  CHECK(discovery_home.CreateUniqueTempDir());
  const auto chrome_root = discovery_home.GetPath().AppendASCII(
      "Library/Application Support/Google/Chrome");
  CHECK(base::CreateDirectory(chrome_root));
  CHECK(base::PathService::Override(base::DIR_HOME, discovery_home.GetPath()));
  const auto chrome_source = []() -> std::optional<base::DictValue> {
    for (const auto& entry : aux_import::DiscoverSources()) {
      if (entry.GetDict().FindString("id") &&
          *entry.GetDict().FindString("id") == "chrome") {
        return entry.GetDict().Clone();
      }
    }
    return std::nullopt;
  };
  if (auto source = chrome_source()) {
    CHECK(source->FindList("profiles")->empty());
    CHECK(!source->FindString("unsupportedReason"));
    CHECK(base::CreateDirectory(chrome_root.AppendASCII("Default")));
    CHECK(base::WriteFile(
        chrome_root.AppendASCII("Local State"),
        R"JSON({"profile":{"info_cache":{"Default":{"name":"Discovery fixture"}}}})JSON"));
    CHECK_EQ(chrome_source()->FindList("profiles")->size(), 1u);
    CHECK(base::SetPosixFilePermissions(chrome_root, 0000));
    const auto denied = chrome_source();
    CHECK(denied);
    CHECK(denied->FindList("profiles")->empty());
    const auto* reason = denied->FindString("unsupportedReason");
    CHECK(reason && reason->find("access") != std::string::npos);
    CHECK(base::SetPosixFilePermissions(chrome_root, 0700));
    const auto recovered = chrome_source();
    CHECK_EQ(recovered->FindList("profiles")->size(), 1u);
    CHECK(!recovered->FindString("unsupportedReason"));
    std::cout << "Native profile discovery: empty, access denied and recovery passed\n";
  } else {
    std::cout << "Native profile discovery fixture skipped: Chrome is not installed\n";
  }
  CHECK(base::PathService::Override(base::DIR_HOME, previous_home));
}
}  // namespace
int main(int argc, char** argv) {
  CHECK(base::CommandLine::Init(argc, argv));
  if (base::CommandLine::ForCurrentProcess()->HasSwitch("discovery-only")) {
    CheckProfileDiscovery();
    return 0;
  }
  CHECK_EQ(argc, 1);
  CHECK_EQ(sqlite3_initialize(), SQLITE_OK);
  base::ScopedTempDir temp;
  CHECK(temp.CreateUniqueTempDir());
  const auto profile = base::MakeAbsoluteFilePath(temp.GetPath());
  CHECK(!profile.empty());
  SQLite(
      profile.AppendASCII("History"),
      "CREATE TABLE urls(id INTEGER PRIMARY KEY,url TEXT,title "
      "TEXT,visit_count INTEGER,typed_count INTEGER,last_visit_time INTEGER,"
      "hidden INTEGER);CREATE TABLE visits(id "
      "INTEGER PRIMARY KEY,url INTEGER,visit_time INTEGER,transition "
      "INTEGER);INSERT INTO urls VALUES(1,'https://fixture.test/path','Fixture "
      "title',2,1,13200000000000002,0);INSERT INTO visits "
      "VALUES(1,1,13200000000000001,1),(2,1,13200000000000002,0);");
  auto history = aux_import::ReadCategory(profile, false, "history");
  CHECK(!history.FindString("error")) << history.FindString("error")->c_str();
  auto* visits = history.FindList("visits");
  CHECK(visits);
  // One summary row per address, as the shipped reader gives.
  CHECK_EQ(visits->size(), 1u);
  CHECK_EQ(*(*visits)[0].GetDict().FindString("timeMicros"),
           "13200000000000002");
  CHECK_EQ((*visits)[0].GetDict().FindInt("typedCount").value_or(-1), 1);
  CHECK_EQ(*(*visits)[0].GetDict().FindString("title"), "Fixture title");
  CHECK(base::WriteFile(
      profile.AppendASCII("Bookmarks"),
      R"JSON({"roots":{"bookmark_bar":{"children":[{"type":"folder","name":"Folder","children":[{"type":"url","name":"Child","url":"https://fixture.test/child","date_added":"13200000000000000"}]}]},"other":{"children":[{"type":"url","name":"Other","url":"https://fixture.test/other"}]},"synced":{"children":[{"type":"url","name":"Mobile","url":"https://fixture.test/mobile"}]}}})JSON"));
  auto bookmarks = aux_import::ReadCategory(profile, false, "bookmarks");
  CHECK(!bookmarks.FindString("error"));
  CHECK_EQ(bookmarks.FindList("bookmarks")->size(), 4u);
  CHECK_EQ(
      (*bookmarks.FindList("bookmarks"))[1].GetDict().FindList("path")->size(),
      1u);
  CHECK(base::WriteFile(
      profile.AppendASCII("Preferences"),
      R"JSON({"intl":{"accept_languages":"en-US,fr"},"homepage":"https://fixture.test/","os_crypt":{"encrypted_key":"never-import-this"},"aux":{"profile_lock":"never-copy"}})JSON"));
  auto preferences = aux_import::ReadCategory(profile, false, "preferences");
  CHECK(!preferences.FindString("error"));
  CHECK_EQ(preferences.FindDict("preferences")->size(), 2u);
  CHECK(!preferences.FindDict("preferences")->Find("os_crypt"));
  SQLite(profile.AppendASCII("places.sqlite"),
         "CREATE TABLE moz_places(id INTEGER PRIMARY KEY,url TEXT,title "
         "TEXT,visit_count INTEGER,typed INTEGER);CREATE TABLE "
         "moz_historyvisits(id INTEGER,place_id INTEGER,visit_date "
         "INTEGER,visit_type INTEGER);CREATE TABLE moz_bookmarks(id "
         "INTEGER,parent INTEGER,type INTEGER,title TEXT,fk INTEGER,dateAdded "
         "INTEGER,position INTEGER,guid TEXT);INSERT INTO moz_places "
         "VALUES(1,'https://firefox.fixture/','Firefox fixture',1,1);INSERT "
         "INTO moz_historyvisits VALUES(1,1,1700000000000123,2);INSERT INTO "
         "moz_bookmarks "
         "VALUES(1,0,2,'',NULL,1700000000000000,0,'root________'),"
         "(2,1,2,'menu',NULL,1700000000000000,0,'menu________'),"
         "(3,1,2,'toolbar',NULL,1700000000000000,1,'toolbar_____'),"
         "(4,1,2,'tags',NULL,1700000000000000,2,'tags________'),"
         "(5,1,2,'unfiled',NULL,1700000000000000,3,'unfiled_____'),"
         "(6,1,2,'mobile',NULL,1700000000000000,4,'mobile______'),"
         "(10,3,1,'Firefox fixture',1,1700000000000000,0,'aaaaaaaaaaaa'),"
         "(11,4,2,'a tag',NULL,1700000000000000,0,'bbbbbbbbbbbb');");
  auto firefox = aux_import::ReadCategory(profile, true, "history");
  CHECK(!firefox.FindString("error"));
  CHECK_EQ(*(*firefox.FindList("visits"))[0].GetDict().FindString("timeMicros"),
           "1700000000000123");
  CHECK((*firefox.FindList("visits"))[0]
            .GetDict()
            .FindBool("unixTime")
            .value_or(false));
  // NCR-5: the fixed roots are named, so the toolbar is not taken for the
  // menu and tags can be left out.
  const auto firefox_bookmarks = aux_import::ReadCategory(profile, true, "bookmarks");
  const auto* firefox_rows = firefox_bookmarks.FindList("firefoxBookmarks");
  CHECK(firefox_rows);
  // In tree order, and nothing under tags: the import leaves that out.
  CHECK_EQ(firefox_rows->size(), 7u);
  CHECK_EQ(firefox_bookmarks.FindInt("leftOutBookmarks").value_or(-1), 0);
  {
    std::vector<int> order;
    for (const auto& value : *firefox_rows)
      order.push_back(static_cast<int>(*value.GetDict().FindDouble("id")));
    CHECK((order == std::vector<int>{1, 2, 3, 10, 4, 5, 6}));
  }
  std::map<int, std::string> firefox_roots;
  for (const auto& value : *firefox_rows) {
    const auto& row = value.GetDict();
    if (const auto* root = row.FindString("root"))
      firefox_roots[static_cast<int>(*row.FindDouble("id"))] = *root;
  }
  CHECK((firefox_roots == std::map<int, std::string>{{1, "root"}, {2, "menu"},
      {3, "toolbar"}, {4, "tags"}, {5, "unfiled"}, {6, "mobile"}}));
  // Past 200,000 rows the first 200,000 in tree order are kept, every folder
  // before what it holds, and the bookmarks past the limit are counted.
  SQLite(profile.AppendASCII("places.sqlite"),
         "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE "
         "i<200010) INSERT INTO moz_bookmarks SELECT 100+i,3,1,'Bulk',1,"
         "1700000000000000,i,printf('bulk%08d',i) FROM n;");
  const auto bulk = aux_import::ReadCategory(profile, true, "bookmarks");
  CHECK(!bulk.FindString("error"));
  const auto* bulk_rows = bulk.FindList("firefoxBookmarks");
  CHECK_EQ(bulk_rows->size(), 200000u);
  CHECK_EQ(static_cast<int>(*(*bulk_rows)[3].GetDict().FindDouble("id")), 10);
  CHECK_EQ(static_cast<int>(*(*bulk_rows)[199999].GetDict().FindDouble("id")), 100 + 199996);
  // 14 bookmarks of the toolbar past the limit; the three roots after it are
  // folders, not counted.
  CHECK_EQ(bulk.FindInt("leftOutBookmarks").value_or(-1), 14);
  SQLite(profile.AppendASCII("places.sqlite"), "DELETE FROM moz_bookmarks WHERE id>100;");
  SQLite(
      profile.AppendASCII("cookies.sqlite"),
      "CREATE TABLE "
      "moz_cookies(host,name,path,value,creationTime,expiry,lastAccessed,"
      "isSecure,isHttpOnly,sameSite,originAttributes);INSERT INTO moz_cookies "
      "VALUES('.firefox.fixture','test','/"
      "','fixture-value',1700000000000123,1700000000,1700000000000456,1,1,2,''"
      ")");
  auto cookies = aux_import::ReadCategory(profile, true, "cookies");
  CHECK(!cookies.FindString("error"));
  CHECK_EQ(*(*cookies.FindList("cookies"))[0].GetDict().FindString("expires"),
           "13344473600000000");
  CHECK_EQ(*(*cookies.FindList("cookies"))[0].GetDict().FindString("created"),
           "13344473600000123");
  // NCR-4: a container or partitioned cookie is left out and counted, and
  // "not set" (256) is read as unspecified; neither fails the read.
  SQLite(profile.AppendASCII("cookies.sqlite"),
         "INSERT INTO moz_cookies VALUES('.firefox.fixture','unset','/','v',"
         "1700000000000123,1700000000,1700000000000999,1,1,256,'');"
         "INSERT INTO moz_cookies VALUES('.firefox.fixture','contained','/','v',"
         "1700000000000123,1700000000,1700000000000456,1,1,0,'^userContextId=2')");
  cookies = aux_import::ReadCategory(profile, true, "cookies");
  CHECK(!cookies.FindString("error"));
  CHECK_EQ(cookies.FindList("cookies")->size(), 2u);
  CHECK_EQ(cookies.FindInt("skippedRows").value_or(-1), 1);
  CHECK_EQ(*(*cookies.FindList("cookies"))[0].GetDict().FindString("name"), "unset");
  CHECK_EQ((*cookies.FindList("cookies"))[0].GetDict().FindInt("sameSite").value_or(9), -1);
  CHECK_EQ((*cookies.FindList("cookies"))[1].GetDict().FindInt("sameSite").value_or(9), 2);
  CHECK(aux_import::ReadCategory(profile, false, "passwords")
            .FindString("error"));
  CheckProfileDiscovery();
#if !defined(OFFICIAL_BUILD)
  base::ScopedTempDir fixture_home;
  CHECK(fixture_home.CreateUniqueTempDir());
  const auto home = base::MakeAbsoluteFilePath(fixture_home.GetPath());
  CHECK(base::SetPosixFilePermissions(home, 0700));
  const auto support = home.AppendASCII("Library/Application Support");
  // Every shipped source (migrator.cc kFamilies, then Safari and Orion).
  for (const auto* directory :
       {"Google/Chrome", "BraveSoftware/Brave-Browser", "Arc/User Data",
        "Dia/User Data", "Aside", "com.openai.atlas/browser-data/host", "Comet",
        "net.imput.helium", "Microsoft Edge", "Vivaldi",
        "com.operasoftware.Opera", "Chromium"}) {
    const auto root = support.AppendASCII(directory);
    CHECK(base::CreateDirectory(root.AppendASCII("Default")));
    CHECK(base::WriteFile(
        root.AppendASCII("Local State"),
        R"JSON({"profile":{"info_cache":{"Default":{"name":"Fixture profile"}}}})JSON"));
  }
  for (const auto* directory : {"Firefox", "zen"}) {
    const auto root = support.AppendASCII(directory);
    CHECK(base::CreateDirectory(root.AppendASCII("Profiles/fixture-profile")));
    CHECK(base::WriteFile(root.AppendASCII("Profiles/fixture-profile/places.sqlite"), ""));
    CHECK(base::WriteFile(root.AppendASCII("profiles.ini"),
                          "[Profile0]\nName=fixture\nIsRelative=1\n"
                          "Path=Profiles/fixture-profile\nDefault=1\n"));
  }
  auto environment = base::Environment::Create();
  CHECK(environment->SetVar("AUX_IMPORT_FIXTURE_HOME", home.value()));
  auto sources = aux_import::DiscoverSources();
  CHECK_EQ(sources.size(), 16u);
  for (const auto& entry : sources) {
    const auto& source = entry.GetDict();
    const auto* id = source.FindString("id");
    CHECK(id);
    CHECK(source.FindBool("installed").value_or(false));
    if (*id == "safari" || *id == "orion") {
      CHECK(source.FindList("profiles")->empty());
      continue;
    }
    CHECK_EQ(source.FindList("profiles")->size(), 1u);
    CHECK(source.FindBool("nativeFixture").value_or(false));
    for (const auto& category : *source.FindList("categories")) {
      CHECK_NE(category.GetString(), "passwords");
    }
    // Firefox and Zen read cookies from cookies.sqlite; a Chromium source
    // here has no Safe Storage key, so no cookies.
    if (!source.FindBool("nativeFirefox").value_or(false)) {
      for (const auto& category : *source.FindList("categories")) {
        CHECK_NE(category.GetString(), "cookies");
      }
    }
    const auto* native_path =
        (*source.FindList("profiles"))[0].GetDict().FindString("nativePath");
    CHECK(native_path);
    CHECK(home.IsParent(base::FilePath(*native_path)));
  }
  base::ScopedTempDir outside;
  CHECK(outside.CreateUniqueTempDir());
  const auto chrome = support.AppendASCII("Google/Chrome"),
             moved = outside.GetPath().AppendASCII("fixture-chrome");
  CHECK(base::Move(chrome, moved));
  CHECK(base::CreateSymbolicLink(moved, chrome));
  sources = aux_import::DiscoverSources();
  for (const auto& entry : sources) {
    if (*entry.GetDict().FindString("id") == "chrome") {
      CHECK(entry.GetDict().FindList("profiles")->empty());
    }
  }
  CHECK(environment->SetVar("AUX_IMPORT_FIXTURE_HOME", "/"));
  CHECK(aux_import::DiscoverSources().empty());
#endif
  std::cout
      << "Read-only native Chromium/Firefox snapshot, hierarchy, timestamp, "
         "source-count and preference allowlist probes passed\n";
}
