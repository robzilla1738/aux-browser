// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/firefox_logins.h"

#include <algorithm>
#include <initializer_list>
#include <optional>
#include <utility>

#include "base/base64.h"
#include "base/containers/span.h"
#include "base/json/json_reader.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "third_party/boringssl/src/include/openssl/bytestring.h"
#include "third_party/boringssl/src/include/openssl/cipher.h"
#include "third_party/boringssl/src/include/openssl/digest.h"
#include "third_party/boringssl/src/include/openssl/evp.h"
#include "third_party/boringssl/src/include/openssl/hmac.h"
#include "third_party/boringssl/src/include/openssl/mem.h"
#include "third_party/boringssl/src/include/openssl/sha.h"
#include "url/gurl.h"

namespace aux_import {
namespace {
// DER object identifiers, contents only.
constexpr uint8_t kPbes2[] = {0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x05, 0x0D};
constexpr uint8_t kPbkdf2[] = {0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x05, 0x0C};
constexpr uint8_t kHmacSha1[] = {0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x02, 0x07};
constexpr uint8_t kHmacSha256[] = {0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x02, 0x09};
constexpr uint8_t kAes256Cbc[] = {0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x01, 0x2A};
constexpr uint8_t kDesEde3Cbc[] = {0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x03, 0x07};
constexpr uint8_t kSha1TripleDes[] = {0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D,
                                      0x01, 0x0C, 0x05, 0x01, 0x03};
constexpr std::string_view kPasswordCheck = "password-check";
constexpr int64_t kUnixToWindowsMicros = 11644473600000000;
// NSS writes 10,000 today; a million is far past any real profile.
constexpr uint32_t kMaxIterations = 1'000'000;
// Past the year 3000 a time is a broken or hostile file, not a real login.
constexpr double kMaxUnixMillis = 32'503'680'000'000.0;

// Anything derived from the primary password: wiped when it goes away, and
// built in place so no copy of it is left behind in a freed buffer.
class Secret : public std::string {
 public:
  explicit Secret(size_t size) : std::string(size, '\0') {}
  // Swapped, never copied: the moved-from Secret is left empty.
  Secret(Secret&& other) noexcept { swap(other); }
  Secret(const Secret&) = delete;
  Secret& operator=(const Secret&) = delete;
  ~Secret() { OPENSSL_cleanse(data(), size()); }
};
// `parts` joined into one Secret, sized once so it never reallocates.
Secret Join(std::initializer_list<std::string_view> parts) {
  size_t size = 0;
  for (auto part : parts) size += part.size();
  Secret joined(size);
  size_t at = 0;
  for (auto part : parts) {
    std::ranges::copy(part, joined.begin() + at);
    at += part.size();
  }
  return joined;
}

std::string_view View(const CBS& cbs) {
  return std::string_view(reinterpret_cast<const char*>(CBS_data(&cbs)), CBS_len(&cbs));
}
bool Is(const CBS& oid, base::span<const uint8_t> expected) {
  return View(oid) == base::as_string_view(expected);
}
Secret Sha1(std::string_view first, std::string_view second = {}) {
  Secret digest(SHA_DIGEST_LENGTH);
  SHA_CTX context;
  SHA1_Init(&context);
  SHA1_Update(&context, first.data(), first.size());
  SHA1_Update(&context, second.data(), second.size());
  SHA1_Final(reinterpret_cast<uint8_t*>(digest.data()), &context);
  return digest;
}
Secret HmacSha1(std::string_view key, std::string_view data) {
  Secret mac(SHA_DIGEST_LENGTH);
  unsigned size = 0;
  HMAC(EVP_sha1(), key.data(), key.size(), reinterpret_cast<const uint8_t*>(data.data()),
       data.size(), reinterpret_cast<uint8_t*>(mac.data()), &size);
  return mac;
}

// Ciphertext CBC can decrypt: whole blocks, at least one.
bool WholeBlocks(const CBS& ciphertext, size_t block) {
  return CBS_len(&ciphertext) && CBS_len(&ciphertext) % block == 0;
}

// CBC with PKCS#7 padding; nothing when the padding is wrong, which is how a
// wrong primary password shows.
std::optional<std::string> Cbc(const EVP_CIPHER* cipher, std::string_view key,
                               std::string_view iv, std::string_view data,
                               bool encrypt) {
  if (key.size() < EVP_CIPHER_key_length(cipher) ||
      iv.size() != EVP_CIPHER_iv_length(cipher)) {
    return std::nullopt;
  }
  bssl::ScopedEVP_CIPHER_CTX context;
  if (!EVP_CipherInit_ex(context.get(), cipher, nullptr,
                         reinterpret_cast<const uint8_t*>(key.data()),
                         reinterpret_cast<const uint8_t*>(iv.data()), encrypt)) {
    return std::nullopt;
  }
  std::string out(data.size() + EVP_CIPHER_block_size(cipher), '\0');
  int written = 0, last = 0;
  auto* bytes = reinterpret_cast<uint8_t*>(out.data());
  if (!EVP_CipherUpdate(context.get(), bytes, &written,
                        reinterpret_cast<const uint8_t*>(data.data()), data.size()) ||
      !EVP_CipherFinal_ex(
          context.get(),
          base::as_writable_byte_span(out).subspan(static_cast<size_t>(written)).data(),
          &last)) {
    OPENSSL_cleanse(out.data(), out.size());
    return std::nullopt;
  }
  out.resize(written + last);
  return out;
}

// A key4.db item: SEQUENCE { AlgorithmIdentifier, OCTET STRING ciphertext }.
std::optional<std::string> DecryptItem(std::string_view global_salt,
                                       std::string_view password,
                                       std::string_view der, bool& supported) {
  CBS input, item, algorithm, oid, params, ciphertext;
  CBS_init(&input, reinterpret_cast<const uint8_t*>(der.data()), der.size());
  if (!CBS_get_asn1(&input, &item, CBS_ASN1_SEQUENCE) ||
      !CBS_get_asn1(&item, &algorithm, CBS_ASN1_SEQUENCE) ||
      !CBS_get_asn1(&algorithm, &oid, CBS_ASN1_OBJECT) ||
      !CBS_get_asn1(&algorithm, &params, CBS_ASN1_SEQUENCE) ||
      !CBS_get_asn1(&item, &ciphertext, CBS_ASN1_OCTETSTRING)) {
    supported = false;
    return std::nullopt;
  }
  const Secret hashed = Sha1(global_salt, password);
  if (Is(oid, kPbes2)) {
    // PBES2: PBKDF2 over SHA-1(global salt + password), then AES-256-CBC.
    CBS kdf, kdf_oid, kdf_params, salt, cipher, cipher_oid, iv;
    uint64_t iterations = 0, key_length = 32;
    if (!CBS_get_asn1(&params, &kdf, CBS_ASN1_SEQUENCE) ||
        !CBS_get_asn1(&kdf, &kdf_oid, CBS_ASN1_OBJECT) || !Is(kdf_oid, kPbkdf2) ||
        !CBS_get_asn1(&kdf, &kdf_params, CBS_ASN1_SEQUENCE) ||
        !CBS_get_asn1(&kdf_params, &salt, CBS_ASN1_OCTETSTRING) ||
        !CBS_get_asn1_uint64(&kdf_params, &iterations) ||
        !CBS_get_asn1(&params, &cipher, CBS_ASN1_SEQUENCE) ||
        !CBS_get_asn1(&cipher, &cipher_oid, CBS_ASN1_OBJECT) ||
        !Is(cipher_oid, kAes256Cbc) ||
        !CBS_get_asn1(&cipher, &iv, CBS_ASN1_OCTETSTRING) || !iterations ||
        iterations > kMaxIterations) {
      supported = false;
      return std::nullopt;
    }
    const EVP_MD* digest = EVP_sha1();
    if (CBS_peek_asn1_tag(&kdf_params, CBS_ASN1_INTEGER) &&
        !CBS_get_asn1_uint64(&kdf_params, &key_length)) {
      supported = false;
      return std::nullopt;
    }
    if (CBS prf, prf_oid; CBS_get_asn1(&kdf_params, &prf, CBS_ASN1_SEQUENCE)) {
      if (!CBS_get_asn1(&prf, &prf_oid, CBS_ASN1_OBJECT) ||
          (!Is(prf_oid, kHmacSha256) && !Is(prf_oid, kHmacSha1))) {
        supported = false;
        return std::nullopt;
      }
      if (Is(prf_oid, kHmacSha256)) digest = EVP_sha256();
    }
    // NSS stores 14 bytes and decrypts with them behind an OCTET STRING header.
    std::string full_iv(View(iv));
    if (full_iv.size() == 14) full_iv.insert(0, "\x04\x0e", 2);
    Secret key(32);
    if (key_length != 32 || full_iv.size() != 16 || !WholeBlocks(ciphertext, 16) ||
        !PKCS5_PBKDF2_HMAC(hashed.data(), hashed.size(), CBS_data(&salt), CBS_len(&salt),
                           static_cast<uint32_t>(iterations), digest, key.size(),
                           reinterpret_cast<uint8_t*>(key.data()))) {
      supported = false;
      return std::nullopt;
    }
    return Cbc(EVP_aes_256_cbc(), key, full_iv, View(ciphertext), false);
  }
  if (Is(oid, kSha1TripleDes)) {
    // PKCS#12-style derivation older profiles used, with 3DES-CBC.
    CBS entry_salt;
    uint64_t iterations = 0;
    if (!CBS_get_asn1(&params, &entry_salt, CBS_ASN1_OCTETSTRING) ||
        !CBS_get_asn1_uint64(&params, &iterations) || !WholeBlocks(ciphertext, 8)) {
      supported = false;
      return std::nullopt;
    }
    const std::string_view salt = View(entry_salt);
    std::string padded(salt);
    padded.resize(std::max<size_t>(20, salt.size()), '\0');
    const Secret chp = Sha1(hashed, salt);
    const Secret k1 = HmacSha1(chp, padded + std::string(salt));
    const Secret tk = HmacSha1(chp, padded);
    const Secret k2 = HmacSha1(chp, Join({tk, salt}));
    const Secret k = Join({k1, k2});
    return Cbc(EVP_des_ede3_cbc(), std::string_view(k).substr(0, 24),
               std::string_view(k).substr(32, 8), View(ciphertext), false);
  }
  supported = false;
  return std::nullopt;
}

// A login field: SEQUENCE { OCTET STRING key id, AlgorithmIdentifier with its
// IV, OCTET STRING ciphertext }, base64 in logins.json.
std::optional<std::string> DecryptField(const std::string& encoded,
                                        const std::map<std::string, std::string>& keys) {
  std::string der;
  if (!base::Base64Decode(encoded, &der)) return std::nullopt;
  CBS input, field, key_id, algorithm, oid, iv, ciphertext;
  CBS_init(&input, reinterpret_cast<const uint8_t*>(der.data()), der.size());
  if (!CBS_get_asn1(&input, &field, CBS_ASN1_SEQUENCE) ||
      !CBS_get_asn1(&field, &key_id, CBS_ASN1_OCTETSTRING) ||
      !CBS_get_asn1(&field, &algorithm, CBS_ASN1_SEQUENCE) ||
      !CBS_get_asn1(&algorithm, &oid, CBS_ASN1_OBJECT) ||
      !CBS_get_asn1(&algorithm, &iv, CBS_ASN1_OCTETSTRING) ||
      !CBS_get_asn1(&field, &ciphertext, CBS_ASN1_OCTETSTRING)) {
    return std::nullopt;
  }
  auto key = keys.find(std::string(View(key_id)));
  if (key == keys.end()) {
    if (keys.size() != 1) return std::nullopt;
    key = keys.begin();
  }
  if (Is(oid, kAes256Cbc)) {
    return Cbc(EVP_aes_256_cbc(), key->second, View(iv), View(ciphertext), false);
  }
  if (Is(oid, kDesEde3Cbc)) {
    return Cbc(EVP_des_ede3_cbc(), std::string_view(key->second).substr(0, 24), View(iv),
               View(ciphertext), false);
  }
  return std::nullopt;
}

std::string WindowsMicros(const base::DictValue& login, std::string_view key) {
  const auto* value = login.Find(key);
  const double ms = value && (value->is_int() || value->is_double()) ? value->GetDouble() : 0;
  // NaN fails both tests, as do times before 1970 and after the year 3000.
  if (!(ms > 0 && ms <= kMaxUnixMillis)) return "0";
  return base::NumberToString(static_cast<int64_t>(ms) * 1000 + kUnixToWindowsMicros);
}

bool AddOctets(CBB& parent, std::string_view bytes) {
  return CBB_add_asn1_octet_string(&parent, reinterpret_cast<const uint8_t*>(bytes.data()),
                                   bytes.size());
}
std::string Finish(CBB& cbb) {
  uint8_t* data = nullptr;
  size_t size = 0;
  if (!CBB_finish(&cbb, &data, &size)) {
    CBB_cleanup(&cbb);
    return {};
  }
  std::string out(reinterpret_cast<const char*>(data), size);
  OPENSSL_free(data);
  return out;
}
}  // namespace

Key4Unlock UnlockKey4(const Key4& key4,
                      std::string_view password,
                      std::map<std::string, std::string>& keys) {
  keys.clear();
  bool supported = true;
  auto check = DecryptItem(key4.global_salt, password, key4.password_check, supported);
  if (!supported) return Key4Unlock::kUnsupported;
  if (!check || *check != kPasswordCheck) return Key4Unlock::kWrongPassword;
  for (const auto& [id, encrypted] :
       base::span(key4.keys).first(std::min(key4.keys.size(), kMaxKey4Keys))) {
    bool key_supported = true;
    auto key = DecryptItem(key4.global_salt, password, encrypted, key_supported);
    if (!key) continue;
    if (key->size() == 24 || key->size() == 32) {
      // Swapped in, so no copy of the key stays behind in `key`.
      keys[id].swap(*key);
    }
    OPENSSL_cleanse(key->data(), key->size());
  }
  return keys.empty() ? Key4Unlock::kUnsupported : Key4Unlock::kUnlocked;
}

base::ListValue FirefoxLoginRows(std::string_view logins_json,
                                 const std::map<std::string, std::string>& keys,
                                 int& skipped) {
  skipped = 0;
  base::ListValue rows;
  auto parsed = base::JSONReader::ReadDict(logins_json, base::JSON_PARSE_RFC, 16);
  const auto* logins = parsed ? parsed->FindList("logins") : nullptr;
  if (!logins) return rows;
  for (const auto& value : *logins) {
    const auto* login = value.GetIfDict();
    const auto* hostname = login ? login->FindString("hostname") : nullptr;
    const GURL url(hostname ? *hostname : std::string());
    if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
      ++skipped;
      continue;
    }
    std::optional<std::string> username, secret;
    const auto* encrypted_username = login->FindString("encryptedUsername");
    const auto* encrypted_password = login->FindString("encryptedPassword");
    // encType 0 is the oldest, base64 only; 1 is encrypted.
    if (login->FindInt("encType").value_or(1) == 0) {
      std::string plain;
      if (encrypted_username && base::Base64Decode(*encrypted_username, &plain))
        username = plain;
      if (encrypted_password && base::Base64Decode(*encrypted_password, &plain))
        secret = std::move(plain);
    } else {
      if (encrypted_username) username = DecryptField(*encrypted_username, keys);
      if (encrypted_password) secret = DecryptField(*encrypted_password, keys);
    }
    if (!username || !secret || !base::IsStringUTF8(*username) ||
        !base::IsStringUTF8(*secret)) {
      if (secret) OPENSSL_cleanse(secret->data(), secret->size());
      ++skipped;
      continue;
    }
    const GURL origin = url.DeprecatedGetOriginAsURL();
    base::DictValue row;
    row.Set("url", origin.spec());
    std::string realm = origin.spec();
    // An HTTP sign-in has a realm; Firefox does not say basic from digest.
    if (const auto* http_realm = login->FindString("httpRealm");
        http_realm && !http_realm->empty()) {
      realm += *http_realm;
      row.Set("httpAuth", true);
    }
    row.Set("realm", std::move(realm));
    for (const char* key : {"formSubmitURL", "formActionOrigin"}) {
      if (const auto* action = login->FindString(key)) {
        if (const GURL target(*action); target.is_valid()) {
          row.Set("action", target.spec());
          break;
        }
      }
    }
    row.Set("username", std::move(*username));
    row.Set("secret", std::move(*secret));
    if (const auto* field = login->FindString("usernameField"))
      row.Set("usernameElement", *field);
    if (const auto* field = login->FindString("passwordField"))
      row.Set("passwordElement", *field);
    row.Set("timesUsed", login->FindInt("timesUsed").value_or(0));
    row.Set("created", WindowsMicros(*login, "timeCreated"));
    row.Set("used", WindowsMicros(*login, "timeLastUsed"));
    row.Set("modified", WindowsMicros(*login, "timePasswordChanged"));
    rows.Append(std::move(row));
  }
  return rows;
}

std::string EncryptKey4ItemForTesting(std::string_view global_salt,
                                      std::string_view password,
                                      std::string_view plaintext,
                                      std::string_view entry_salt,
                                      std::string_view iv,
                                      uint32_t iterations) {
  const Secret hashed = Sha1(global_salt, password);
  std::string key(32, '\0');
  PKCS5_PBKDF2_HMAC(hashed.data(), hashed.size(),
                    reinterpret_cast<const uint8_t*>(entry_salt.data()), entry_salt.size(),
                    iterations, EVP_sha256(), key.size(),
                    reinterpret_cast<uint8_t*>(key.data()));
  std::string full_iv(iv);
  if (full_iv.size() == 14) full_iv.insert(0, "\x04\x0e", 2);
  const auto ciphertext = Cbc(EVP_aes_256_cbc(), key, full_iv, plaintext, true);
  OPENSSL_cleanse(key.data(), key.size());
  if (!ciphertext) return {};
  // SEQUENCE { SEQUENCE { pbes2, SEQUENCE { SEQUENCE { pbkdf2, SEQUENCE {
  // salt, iterations, key length, SEQUENCE { hmacWithSHA256, NULL } } },
  // SEQUENCE { aes256-cbc, iv } } }, ciphertext }
  CBB outer, sequence, algorithm, object, pbes2, kdf_algorithm, kdf_object, pbkdf2,
      prf_algorithm, prf_object, prf_null, aes, aes_object;
  if (!CBB_init(&outer, 256) || !CBB_add_asn1(&outer, &sequence, CBS_ASN1_SEQUENCE) ||
      !CBB_add_asn1(&sequence, &algorithm, CBS_ASN1_SEQUENCE) ||
      !CBB_add_asn1(&algorithm, &object, CBS_ASN1_OBJECT) ||
      !CBB_add_bytes(&object, kPbes2, sizeof(kPbes2)) ||
      !CBB_add_asn1(&algorithm, &pbes2, CBS_ASN1_SEQUENCE) ||
      !CBB_add_asn1(&pbes2, &kdf_algorithm, CBS_ASN1_SEQUENCE) ||
      !CBB_add_asn1(&kdf_algorithm, &kdf_object, CBS_ASN1_OBJECT) ||
      !CBB_add_bytes(&kdf_object, kPbkdf2, sizeof(kPbkdf2)) ||
      !CBB_add_asn1(&kdf_algorithm, &pbkdf2, CBS_ASN1_SEQUENCE) ||
      !AddOctets(pbkdf2, entry_salt) || !CBB_add_asn1_uint64(&pbkdf2, iterations) ||
      !CBB_add_asn1_uint64(&pbkdf2, 32) ||
      !CBB_add_asn1(&pbkdf2, &prf_algorithm, CBS_ASN1_SEQUENCE) ||
      !CBB_add_asn1(&prf_algorithm, &prf_object, CBS_ASN1_OBJECT) ||
      !CBB_add_bytes(&prf_object, kHmacSha256, sizeof(kHmacSha256)) ||
      !CBB_add_asn1(&prf_algorithm, &prf_null, CBS_ASN1_NULL) ||
      !CBB_flush(&pbes2) || !CBB_add_asn1(&pbes2, &aes, CBS_ASN1_SEQUENCE) ||
      !CBB_add_asn1(&aes, &aes_object, CBS_ASN1_OBJECT) ||
      !CBB_add_bytes(&aes_object, kAes256Cbc, sizeof(kAes256Cbc)) ||
      !AddOctets(aes, iv) || !CBB_flush(&sequence) || !AddOctets(sequence, *ciphertext)) {
    CBB_cleanup(&outer);
    return {};
  }
  return Finish(outer);
}

std::string EncryptLoginFieldForTesting(std::string_view key_id,
                                        std::string_view key,
                                        std::string_view plaintext,
                                        std::string_view iv) {
  const auto ciphertext = Cbc(EVP_aes_256_cbc(), key, iv, plaintext, true);
  CBB cbb, field, algorithm, object;
  if (!ciphertext || !CBB_init(&cbb, 128) ||
      !CBB_add_asn1(&cbb, &field, CBS_ASN1_SEQUENCE) || !AddOctets(field, key_id) ||
      !CBB_add_asn1(&field, &algorithm, CBS_ASN1_SEQUENCE) ||
      !CBB_add_asn1(&algorithm, &object, CBS_ASN1_OBJECT) ||
      !CBB_add_bytes(&object, kAes256Cbc, sizeof(kAes256Cbc)) || !AddOctets(algorithm, iv) ||
      !CBB_flush(&field) || !AddOctets(field, *ciphertext)) {
    CBB_cleanup(&cbb);
    return {};
  }
  return base::Base64Encode(base::as_byte_span(Finish(cbb)));
}
}  // namespace aux_import
