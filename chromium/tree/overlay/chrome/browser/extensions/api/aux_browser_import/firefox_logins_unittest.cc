// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/firefox_logins.h"

#include "base/base64.h"
#include "base/json/json_writer.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux_import {
namespace {
// Made-up values, built the way NSS writes key4.db and logins.json.
constexpr char kGlobalSalt[] = "0123456789abcdefghij";
constexpr char kKeyId[] = "\xf8\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x01";
constexpr std::string_view kLoginKey = "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk";
constexpr std::string_view kIv14 = "ivivivivivivi4";
constexpr std::string_view kIv16 = "0123456789ABCDEF";

Key4 MakeKey4(std::string_view password) {
  Key4 key4;
  key4.global_salt = kGlobalSalt;
  key4.password_check = EncryptKey4ItemForTesting(kGlobalSalt, password, "password-check",
                                                  "check-salt-32-bytes-long-------", kIv14);
  key4.keys.emplace_back(std::string(kKeyId, 16),
                         EncryptKey4ItemForTesting(kGlobalSalt, password, kLoginKey,
                                                   "key-salt-32-bytes-long---------", kIv14));
  return key4;
}

std::string Field(std::string_view text) {
  return EncryptLoginFieldForTesting(std::string_view(kKeyId, 16), kLoginKey, text, kIv16);
}

TEST(AuxFirefoxLoginsTest, UnlocksWithTheRightPrimaryPasswordOnly) {
  std::map<std::string, std::string> keys;
  EXPECT_EQ(UnlockKey4(MakeKey4(""), "", keys), Key4Unlock::kUnlocked);
  EXPECT_EQ(keys.at(std::string(kKeyId, 16)), kLoginKey);
  const auto locked = MakeKey4("hunter2");
  EXPECT_EQ(UnlockKey4(locked, "", keys), Key4Unlock::kWrongPassword);
  EXPECT_TRUE(keys.empty());
  EXPECT_EQ(UnlockKey4(locked, "hunter3", keys), Key4Unlock::kWrongPassword);
  EXPECT_EQ(UnlockKey4(locked, "hunter2", keys), Key4Unlock::kUnlocked);
  Key4 garbage;
  garbage.password_check = "not der";
  EXPECT_EQ(UnlockKey4(garbage, "", keys), Key4Unlock::kUnsupported);
}

TEST(AuxFirefoxLoginsTest, ReadsLoginsAsPasswordRows) {
  std::map<std::string, std::string> keys;
  ASSERT_EQ(UnlockKey4(MakeKey4(""), "", keys), Key4Unlock::kUnlocked);
  base::ListValue logins;
  logins.Append(base::DictValue()
                    .Set("hostname", "https://login.example:8443")
                    .Set("formSubmitURL", "https://login.example:8443/session")
                    .Set("usernameField", "email")
                    .Set("passwordField", "pass")
                    .Set("encryptedUsername", Field("ada@example.com"))
                    .Set("encryptedPassword", Field("correct horse"))
                    .Set("encType", 1)
                    .Set("timesUsed", 3)
                    .Set("timeCreated", 1700000000000.0)
                    .Set("timeLastUsed", 1700000001000.0)
                    .Set("timePasswordChanged", 1700000000000.0));
  logins.Append(base::DictValue()
                    .Set("hostname", "http://router.example")
                    .Set("httpRealm", "Admin")
                    .Set("encryptedUsername", Field("admin"))
                    .Set("encryptedPassword", Field("1234"))
                    .Set("encType", 1));
  // Not a page, and one that does not decrypt: both left out and counted.
  logins.Append(base::DictValue()
                    .Set("hostname", "chrome://FirefoxAccounts")
                    .Set("encryptedUsername", Field("a"))
                    .Set("encryptedPassword", Field("b")));
  logins.Append(base::DictValue()
                    .Set("hostname", "https://broken.example")
                    .Set("encryptedUsername", "AAAA")
                    .Set("encryptedPassword", Field("b")));
  logins.Append(base::DictValue()
                    .Set("hostname", "https://old.example")
                    .Set("encType", 0)
                    .Set("encryptedUsername", base::Base64Encode("old"))
                    .Set("encryptedPassword", base::Base64Encode("plain")));
  const auto json =
      base::WriteJson(base::DictValue().Set("logins", std::move(logins)).Set("version", 3));
  int skipped = 0;
  const auto rows = FirefoxLoginRows(*json, keys, skipped);
  EXPECT_EQ(skipped, 2);
  ASSERT_EQ(rows.size(), 3u);
  EXPECT_EQ(rows[0].GetDict(), base::DictValue()
                                   .Set("url", "https://login.example:8443/")
                                   .Set("realm", "https://login.example:8443/")
                                   .Set("action", "https://login.example:8443/session")
                                   .Set("username", "ada@example.com")
                                   .Set("secret", "correct horse")
                                   .Set("usernameElement", "email")
                                   .Set("passwordElement", "pass")
                                   .Set("timesUsed", 3)
                                   .Set("created", "13344473600000000")
                                   .Set("used", "13344473601000000")
                                   .Set("modified", "13344473600000000"));
  EXPECT_EQ(*rows[1].GetDict().FindString("realm"), "http://router.example/Admin");
  EXPECT_EQ(rows[1].GetDict().FindBool("httpAuth"), true);
  EXPECT_EQ(*rows[1].GetDict().FindString("created"), "0");
  EXPECT_EQ(*rows[2].GetDict().FindString("username"), "old");
  EXPECT_EQ(*rows[2].GetDict().FindString("secret"), "plain");
}

TEST(AuxFirefoxLoginsTest, AMalformedFileIsNotAWrongPassword) {
  std::map<std::string, std::string> keys;
  // Past the iteration cap: refused before any key derivation.
  Key4 slow = MakeKey4("");
  slow.password_check = EncryptKey4ItemForTesting(
      kGlobalSalt, "", "password-check", "check-salt-32-bytes-long-------", kIv14, 1'000'001);
  ASSERT_FALSE(slow.password_check.empty());
  EXPECT_EQ(UnlockKey4(slow, "", keys), Key4Unlock::kUnsupported);
  // A check that decrypts to something else is a wrong password.
  Key4 other = MakeKey4("");
  other.password_check = EncryptKey4ItemForTesting(kGlobalSalt, "", "not-the-check",
                                                   "check-salt-32-bytes-long-------", kIv14);
  EXPECT_EQ(UnlockKey4(other, "", keys), Key4Unlock::kWrongPassword);
}

TEST(AuxFirefoxLoginsTest, OnlyAHandfulOfKeysAreTried) {
  std::map<std::string, std::string> keys;
  Key4 many = MakeKey4("");
  const auto real = many.keys.front();
  many.keys.assign(kMaxKey4Keys, {std::string(16, 'z'), "not der"});
  many.keys.push_back(real);
  EXPECT_EQ(UnlockKey4(many, "", keys), Key4Unlock::kUnsupported);
  many.keys.insert(many.keys.begin(), real);
  EXPECT_EQ(UnlockKey4(many, "", keys), Key4Unlock::kUnlocked);
}

TEST(AuxFirefoxLoginsTest, HostileTimesReadAsUnknown) {
  std::map<std::string, std::string> keys;
  ASSERT_EQ(UnlockKey4(MakeKey4(""), "", keys), Key4Unlock::kUnlocked);
  base::ListValue logins;
  for (double time : {1e300, -5.0, 9.3e18, 33'000'000'000'000.0}) {
    logins.Append(base::DictValue()
                      .Set("hostname", "https://a.example")
                      .Set("encryptedUsername", Field("a"))
                      .Set("encryptedPassword", Field("b"))
                      .Set("timeCreated", time)
                      .Set("timeLastUsed", time)
                      .Set("timePasswordChanged", time));
  }
  int skipped = 0;
  const auto rows = FirefoxLoginRows(
      *base::WriteJson(base::DictValue().Set("logins", std::move(logins))), keys, skipped);
  ASSERT_EQ(rows.size(), 4u);
  for (const auto& row : rows) {
    EXPECT_EQ(*row.GetDict().FindString("created"), "0");
    EXPECT_EQ(*row.GetDict().FindString("used"), "0");
  }
}

TEST(AuxFirefoxLoginsTest, WrongKeysReadNothing) {
  std::map<std::string, std::string> keys{{std::string(kKeyId, 16), std::string(32, 'x')}};
  const auto json = base::WriteJson(base::DictValue().Set(
      "logins", base::ListValue().Append(base::DictValue()
                                             .Set("hostname", "https://a.example")
                                             .Set("encryptedUsername", Field("a"))
                                             .Set("encryptedPassword", Field("b")))));
  int skipped = 0;
  EXPECT_TRUE(FirefoxLoginRows(*json, keys, skipped).empty());
  EXPECT_EQ(skipped, 1);
}
}  // namespace
}  // namespace aux_import
