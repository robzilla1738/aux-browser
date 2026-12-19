// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_FIREFOX_LOGINS_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_FIREFOX_LOGINS_H_
#include <cstdint>
#include <map>
#include <string>
#include <string_view>
#include <vector>

#include "base/values.h"
namespace aux_import {
// Firefox (and Zen) keep saved logins in logins.json, each name and password
// encrypted with a key held in key4.db under the profile's primary password,
// empty unless the person set one. Chromium's own reader needs Firefox's NSS
// library, which macOS builds leave out; this reads both files' formats with
// BoringSSL. Pure: the migrator reads key4.db and hands its rows in.
struct Key4 {
  // metaData id 'password': item1, the global salt; item2, the encrypted
  // "password-check" that tells a right primary password from a wrong one.
  std::string global_salt;
  std::string password_check;
  // nssPrivate: a102, the key's id, and a11, the key encrypted.
  std::vector<std::pair<std::string, std::string>> keys;
};

// A real key4.db holds one or two keys; past this many rows a file is hostile,
// and each one tried costs a key derivation.
inline constexpr size_t kMaxKey4Keys = 8;

enum class Key4Unlock { kUnlocked, kWrongPassword, kUnsupported };
// Opens key4.db's keys with `password` (empty for a profile without a primary
// password). On kUnlocked `keys` maps each key id to its key. kWrongPassword
// only when the password check decrypts wrong; a malformed file is
// kUnsupported.
Key4Unlock UnlockKey4(const Key4& key4,
                      std::string_view password,
                      std::map<std::string, std::string>& keys);

// logins.json's logins as password rows for WritePasswords. Logins for pages
// other than http(s), and any that do not decrypt, are counted in `skipped`.
base::ListValue FirefoxLoginRows(std::string_view logins_json,
                                 const std::map<std::string, std::string>& keys,
                                 int& skipped);

// For tests, which build fixtures the way NSS writes them: `plaintext`
// encrypted under `password` as a key4.db item (PBES2 with PBKDF2-SHA256 and
// AES-256-CBC), and a login field encrypted with `key` (AES-256-CBC).
std::string EncryptKey4ItemForTesting(std::string_view global_salt,
                                      std::string_view password,
                                      std::string_view plaintext,
                                      std::string_view entry_salt,
                                      std::string_view iv,
                                      uint32_t iterations = 10);
std::string EncryptLoginFieldForTesting(std::string_view key_id,
                                        std::string_view key,
                                        std::string_view plaintext,
                                        std::string_view iv);
}  // namespace aux_import
#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_FIREFOX_LOGINS_H_
