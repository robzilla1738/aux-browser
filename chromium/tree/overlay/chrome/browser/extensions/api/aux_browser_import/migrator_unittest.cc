// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/migrator.h"

#include <array>

#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/time/time.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/boringssl/src/include/openssl/aes.h"
#include "third_party/boringssl/src/include/openssl/cipher.h"

namespace aux_import {
namespace {
// A made-up Bookmarks document in Chromium's shape.
std::string BookmarksJson(std::string_view title) {
  return std::string(R"({"roots":{"bookmark_bar":{"name":"Bookmarks Bar","children":[)") +
         R"({"type":"url","name":")" + std::string(title) +
         R"(","url":"https://example.com/"}]},"other":{"children":[]},"synced":{"children":[]}},"version":1})";
}

// How Chromium's macOS OSCrypt writes a value: "v10", AES-128-CBC, IV of spaces.
std::string EncryptV10(std::string_view plaintext, const SourceKey& key) {
  std::string out(plaintext.size() + 16, '\0');
  std::array<uint8_t, 16> iv;
  iv.fill(' ');
  bssl::ScopedEVP_CIPHER_CTX ctx;
  EVP_EncryptInit_ex(ctx.get(), EVP_aes_128_cbc(), nullptr, key.data(), iv.data());
  int length = 0, final_length = 0;
  const auto bytes = base::as_writable_byte_span(out);
  EVP_EncryptUpdate(ctx.get(), bytes.data(), &length,
                    reinterpret_cast<const uint8_t*>(plaintext.data()), plaintext.size());
  EVP_EncryptFinal_ex(ctx.get(), bytes.subspan(static_cast<size_t>(length)).data(),
                      &final_length);
  out.resize(length + final_length);
  return "v10" + out;
}

std::string FirstTitle(const base::DictValue& rows) {
  const auto* list = rows.FindList("bookmarks");
  if (!list || list->empty()) return "";
  const auto* title = list->front().GetDict().FindString("title");
  return title ? *title : "";
}

class AuxEncryptedBookmarksTest : public testing::Test {
 protected:
  void SetUp() override { ASSERT_TRUE(dir_.CreateUniqueTempDir()); }
  base::FilePath Write(std::string_view name, std::string_view text, base::Time time) {
    const auto path = dir_.GetPath().AppendASCII(name);
    EXPECT_TRUE(base::WriteFile(path, text));
    EXPECT_TRUE(base::TouchFile(path, time, time));
    return path;
  }
  base::ScopedTempDir dir_;
  const base::Time older_ = base::Time::Now() - base::Days(40);
  const base::Time newer_ = base::Time::Now();
};

TEST_F(AuxEncryptedBookmarksTest, ReadsTheCurrentEncryptedFile) {
  const auto key = DeriveSourceKey("made-up safe storage password");
  Write("Bookmarks", BookmarksJson("Stale"), older_);
  Write("EncryptedBookmarks2", EncryptV10(BookmarksJson("Current"), key), newer_);
  EXPECT_TRUE(BookmarksNeedSourceKey(dir_.GetPath()));
  const auto rows = ReadChromiumBookmarks(dir_.GetPath(), &key);
  EXPECT_FALSE(rows.FindString("error"));
  EXPECT_EQ(FirstTitle(rows), "Current");
}

TEST_F(AuxEncryptedBookmarksTest, ReadsTheEncryptedFileWhenThePlainOneIsGone) {
  const auto key = DeriveSourceKey("made-up");
  Write("EncryptedBookmarks2", EncryptV10(BookmarksJson("Only"), key), newer_);
  EXPECT_TRUE(BookmarksNeedSourceKey(dir_.GetPath()));
  EXPECT_EQ(FirstTitle(ReadChromiumBookmarks(dir_.GetPath(), &key)), "Only");
}

TEST_F(AuxEncryptedBookmarksTest, FallsBackToThePlainFileOnlyWithoutAnEncryptedOne) {
  Write("Bookmarks", BookmarksJson("Plain"), newer_);
  EXPECT_FALSE(BookmarksNeedSourceKey(dir_.GetPath()));
  EXPECT_EQ(FirstTitle(ReadChromiumBookmarks(dir_.GetPath(), nullptr)), "Plain");
  // A plain file written after the encrypted one (encryption turned back off).
  const auto key = DeriveSourceKey("made-up");
  Write("EncryptedBookmarks2", EncryptV10(BookmarksJson("Abandoned"), key), older_);
  EXPECT_FALSE(BookmarksNeedSourceKey(dir_.GetPath()));
  EXPECT_EQ(FirstTitle(ReadChromiumBookmarks(dir_.GetPath(), nullptr)), "Plain");
}

TEST_F(AuxEncryptedBookmarksTest, AWrongOrMissingKeyIsAnErrorNotStaleBookmarks) {
  const auto key = DeriveSourceKey("made-up");
  const auto wrong = DeriveSourceKey("another made-up");
  Write("Bookmarks", BookmarksJson("Stale"), older_);
  Write("EncryptedBookmarks2", EncryptV10(BookmarksJson("Current"), key), newer_);
  const auto wrong_key = ReadChromiumBookmarks(dir_.GetPath(), &wrong);
  ASSERT_TRUE(wrong_key.FindString("error"));
  EXPECT_EQ(*wrong_key.FindString("error"), "Source bookmarks could not be decrypted");
  EXPECT_FALSE(wrong_key.FindList("bookmarks"));
  const auto no_key = ReadChromiumBookmarks(dir_.GetPath(), nullptr);
  ASSERT_TRUE(no_key.FindString("error"));
  EXPECT_NE(no_key.FindString("error")->find("Safe Storage"), std::string::npos);
}

TEST_F(AuxEncryptedBookmarksTest, ADirectoryOrLinkIsNotAnEncryptedFile) {
  Write("Bookmarks", BookmarksJson("Plain"), older_);
  ASSERT_TRUE(base::CreateDirectory(dir_.GetPath().AppendASCII("EncryptedBookmarks2")));
  EXPECT_FALSE(BookmarksNeedSourceKey(dir_.GetPath()));
}

TEST_F(AuxEncryptedBookmarksTest, TheSnapshotSkipsOnlyBookmarksWhenTheyCantBeRead) {
  // No Keychain is consulted for a source without Safe Storage selectors: the
  // made-up "fixture" source has none, so its key is refused.
  const auto key = DeriveSourceKey("made-up");
  Write("Bookmarks", BookmarksJson("Stale"), older_);
  Write("EncryptedBookmarks2", EncryptV10(BookmarksJson("Current"), key), newer_);
  auto snapshot =
      ReadChromiumMigrationSnapshot(dir_.GetPath(), "fixture", {"bookmarks"});
  const auto* snapshots = snapshot.FindList("snapshots");
  ASSERT_TRUE(snapshots && snapshots->size() == 1u);
  const auto& bookmarks = snapshots->front().GetDict();
  EXPECT_TRUE(bookmarks.FindString("skipped"));
  EXPECT_TRUE(bookmarks.FindList("bookmarks")->empty());
  // Not reading bookmarks never asks for the key.
  snapshot = ReadChromiumMigrationSnapshot(dir_.GetPath(), "fixture", {"bookmarks"},
                                           false, false);
  EXPECT_FALSE(snapshot.FindList("snapshots")->front().GetDict().FindString("skipped"));
}

// A Chromium-family profile's default search engine, as Chromium on macOS
// keeps it once a person has chosen one: an enforced preference, in Secure
// Preferences beside its MAC. Arc set to DuckDuckGo writes this.
constexpr char kDuckDuckGoSecurePreferences[] = R"({
  "default_search_provider_data": {"template_url_data": {
    "id": "7", "short_name": "DuckDuckGo", "keyword": "duckduckgo.com",
    "url": "https://duckduckgo.com/?q={searchTerms}", "prepopulate_id": 92,
    "synced_guid": "485bf7d3-0215-45af-87dc-538868000005"}},
  "protection": {"macs": {"default_search_provider_data":
    {"template_url_data": "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF"}}}
})";
constexpr char kBingPreferences[] = R"({
  "default_search_provider_data": {"template_url_data": {
    "short_name": "Bing", "keyword": "bing.com",
    "url": "https://www.bing.com/search?q={searchTerms}", "prepopulate_id": 3}},
  "intl": {"accept_languages": "en-US,en"}
})";

class AuxSourceSearchEngineTest : public testing::Test {
 protected:
  void SetUp() override { ASSERT_TRUE(dir_.CreateUniqueTempDir()); }
  void Write(std::string_view name, std::string_view text) {
    ASSERT_TRUE(base::WriteFile(dir_.GetPath().AppendASCII(name), text));
  }
  base::ScopedTempDir dir_;
};

TEST_F(AuxSourceSearchEngineTest, ReadsTheEngineFromSecurePreferences) {
  Write("Secure Preferences", kDuckDuckGoSecurePreferences);
  // Preferences has nothing of it, as on a real Mac profile.
  Write("Preferences", R"({"intl": {"accept_languages": "en-US,en"}})");
  const auto data = ReadCategory(dir_.GetPath(), false, "searchEngine");
  EXPECT_FALSE(data.FindString("skipped"));
  const auto* engine = data.FindDict("searchEngine");
  ASSERT_TRUE(engine);
  EXPECT_EQ(*engine->FindString("keyword"), "duckduckgo.com");
  EXPECT_EQ(engine->FindInt("prepopulate_id"), 92);
}

TEST_F(AuxSourceSearchEngineTest, SecurePreferencesWinOverPreferences) {
  Write("Secure Preferences", kDuckDuckGoSecurePreferences);
  Write("Preferences", kBingPreferences);
  const auto data = ReadCategory(dir_.GetPath(), false, "searchEngine");
  ASSERT_TRUE(data.FindDict("searchEngine"));
  EXPECT_EQ(*data.FindDict("searchEngine")->FindString("keyword"), "duckduckgo.com");
}

TEST_F(AuxSourceSearchEngineTest, ReadsPreferencesWhenSecurePreferencesLackIt) {
  Write("Secure Preferences", R"({"extensions": {"settings": {}}})");
  Write("Preferences", kBingPreferences);
  const auto data = ReadCategory(dir_.GetPath(), false, "searchEngine");
  EXPECT_FALSE(data.FindString("skipped"));
  ASSERT_TRUE(data.FindDict("searchEngine"));
  EXPECT_EQ(*data.FindDict("searchEngine")->FindString("keyword"), "bing.com");
}

TEST_F(AuxSourceSearchEngineTest, TheBrowsersOwnDefaultIsSkippedNotImported) {
  // A profile still on the browser's own default keeps no engine anywhere.
  Write("Secure Preferences", R"({"extensions": {"settings": {}}})");
  Write("Preferences", R"({"default_search_provider_data": {}})");
  auto data = ReadCategory(dir_.GetPath(), false, "searchEngine");
  ASSERT_TRUE(data.FindString("skipped"));
  EXPECT_EQ(*data.FindString("skipped"), kSearchEngineNotTransferred);
  ASSERT_TRUE(data.FindDict("searchEngine"));
  EXPECT_TRUE(data.FindDict("searchEngine")->empty());
  // Through the whole snapshot it is the category's skip, which the import
  // reports as a skipped data kind rather than a success.
  const auto snapshot =
      ReadChromiumMigrationSnapshot(dir_.GetPath(), "fixture", {"searchEngine"});
  EXPECT_FALSE(snapshot.FindString("error"));
  const auto* snapshots = snapshot.FindList("snapshots");
  ASSERT_TRUE(snapshots && snapshots->size() == 1u);
  EXPECT_EQ(*snapshots->front().GetDict().FindString("skipped"),
            kSearchEngineNotTransferred);
}

TEST_F(AuxSourceSearchEngineTest, NeitherFileIsSkipped) {
  EXPECT_EQ(*ReadCategory(dir_.GetPath(), false, "searchEngine").FindString("skipped"),
            kSearchEngineNotTransferred);
}
}  // namespace
}  // namespace aux_import
