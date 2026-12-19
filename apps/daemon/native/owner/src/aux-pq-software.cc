// Software ML-DSA-65 and ML-KEM-768 for an installation authority without the Secure Enclave's (macOS 15, or a Mac or guest
// without one). It uses the OpenSSL 3.5 the daemon already links from Node.js 26.5 (manifest.json `libopenssl.a`), the same
// implementation the daemon's node:crypto verifies with, rather than a second crypto library whose symbols would collide
// with it in one executable. The seed formats are FIPS 203/204's: a 32-byte ML-DSA ξ and a 64-byte ML-KEM d‖z, which
// CryptoKit and BoringSSL restore to the same keys.
#include "aux-pq-software.h"

#include <openssl/core_names.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/params.h>
#include <openssl/rand.h>

#include <cstring>

namespace {

struct Key {
  EVP_PKEY *value = nullptr;
  ~Key() { EVP_PKEY_free(value); }  // Frees and cleanses the expanded private key.
};
struct Context {
  EVP_PKEY_CTX *value = nullptr;
  ~Context() { EVP_PKEY_CTX_free(value); }
};
struct DigestContext {
  EVP_MD_CTX *value = EVP_MD_CTX_new();
  ~DigestContext() { EVP_MD_CTX_free(value); }
};

constexpr char kDsa[] = "ML-DSA-65", kKem[] = "ML-KEM-768";

bool FromSeed(const char *algorithm, const char *parameter, const uint8_t *seed, size_t size, Key &key) {
  Context context{EVP_PKEY_CTX_new_from_name(nullptr, algorithm, nullptr)};
  OSSL_PARAM params[] = {
      OSSL_PARAM_construct_octet_string(parameter, const_cast<uint8_t *>(seed), size),
      OSSL_PARAM_construct_end()};
  return context.value && EVP_PKEY_fromdata_init(context.value) == 1 &&
         EVP_PKEY_fromdata(context.value, &key.value, EVP_PKEY_KEYPAIR, params) == 1;
}

bool FromPublic(const char *algorithm, const uint8_t *bytes, size_t size, Key &key) {
  key.value = EVP_PKEY_new_raw_public_key_ex(nullptr, algorithm, nullptr, bytes, size);
  return key.value != nullptr;
}

bool Public(const Key &key, uint8_t *output, size_t size) {
  size_t length = size;
  return EVP_PKEY_get_raw_public_key(key.value, output, &length) == 1 && length == size;
}

}  // namespace

extern "C" int AuxPqSoftwareGenerate(uint8_t *dsa_seed, uint8_t *dsa_public, uint8_t *kem_seed, uint8_t *kem_public) {
  if (!dsa_seed || !dsa_public || !kem_seed || !kem_public) return 0;
  uint8_t dsa[AUX_PQ_DSA_SEED_BYTES], kem[AUX_PQ_KEM_SEED_BYTES];
  int success = RAND_priv_bytes(dsa, sizeof(dsa)) == 1 && RAND_priv_bytes(kem, sizeof(kem)) == 1 &&
                AuxPqSoftwareDerivePublic(dsa, kem, dsa_public, kem_public);
  if (success) {
    memcpy(dsa_seed, dsa, sizeof(dsa));
    memcpy(kem_seed, kem, sizeof(kem));
  }
  OPENSSL_cleanse(dsa, sizeof(dsa));
  OPENSSL_cleanse(kem, sizeof(kem));
  return success;
}

extern "C" int AuxPqSoftwareDerivePublic(const uint8_t *dsa_seed, const uint8_t *kem_seed, uint8_t *dsa_public,
                                         uint8_t *kem_public) {
  if (!dsa_seed || !kem_seed || !dsa_public || !kem_public) return 0;
  Key dsa, kem;
  return FromSeed(kDsa, OSSL_PKEY_PARAM_ML_DSA_SEED, dsa_seed, AUX_PQ_DSA_SEED_BYTES, dsa) && FromSeed(kKem, OSSL_PKEY_PARAM_ML_KEM_SEED, kem_seed, AUX_PQ_KEM_SEED_BYTES, kem) &&
         Public(dsa, dsa_public, AUX_PQ_DSA_PUBLIC_BYTES) && Public(kem, kem_public, AUX_PQ_KEM_PUBLIC_BYTES);
}

// Pure ML-DSA with an empty context, hedged: the signature CryptoKit's MLDSA65 and node:crypto's verify(null, ...) check.
extern "C" int AuxPqSoftwareSign(const uint8_t *dsa_seed, const uint8_t *message, size_t message_size,
                                 uint8_t *signature) {
  if (!dsa_seed || (!message && message_size) || !signature) return 0;
  Key key;
  DigestContext context;
  size_t length = AUX_PQ_DSA_SIGNATURE_BYTES;
  return context.value && FromSeed(kDsa, OSSL_PKEY_PARAM_ML_DSA_SEED, dsa_seed, AUX_PQ_DSA_SEED_BYTES, key) &&
         EVP_DigestSignInit_ex(context.value, nullptr, nullptr, nullptr, nullptr, key.value, nullptr) == 1 &&
         EVP_DigestSign(context.value, signature, &length, message, message_size) == 1 &&
         length == AUX_PQ_DSA_SIGNATURE_BYTES;
}

extern "C" int AuxPqSoftwareVerify(const uint8_t *dsa_public, const uint8_t *message, size_t message_size,
                                   const uint8_t *signature) {
  if (!dsa_public || (!message && message_size) || !signature) return 0;
  Key key;
  DigestContext context;
  return context.value && FromPublic(kDsa, dsa_public, AUX_PQ_DSA_PUBLIC_BYTES, key) &&
         EVP_DigestVerifyInit_ex(context.value, nullptr, nullptr, nullptr, nullptr, key.value, nullptr) == 1 &&
         EVP_DigestVerify(context.value, signature, AUX_PQ_DSA_SIGNATURE_BYTES, message, message_size) == 1;
}

extern "C" int AuxPqSoftwareEncapsulate(const uint8_t *kem_public, uint8_t *ciphertext, uint8_t *secret) {
  if (!kem_public || !ciphertext || !secret) return 0;
  Key key;
  if (!FromPublic(kKem, kem_public, AUX_PQ_KEM_PUBLIC_BYTES, key)) return 0;
  Context context{EVP_PKEY_CTX_new_from_pkey(nullptr, key.value, nullptr)};
  size_t ciphertext_size = AUX_PQ_KEM_CIPHERTEXT_BYTES, secret_size = AUX_PQ_KEM_SECRET_BYTES;
  return context.value && EVP_PKEY_encapsulate_init(context.value, nullptr) == 1 &&
         EVP_PKEY_encapsulate(context.value, ciphertext, &ciphertext_size, secret, &secret_size) == 1 &&
         ciphertext_size == AUX_PQ_KEM_CIPHERTEXT_BYTES && secret_size == AUX_PQ_KEM_SECRET_BYTES;
}

extern "C" int AuxPqSoftwareDecapsulate(const uint8_t *kem_seed, const uint8_t *ciphertext, uint8_t *secret) {
  if (!kem_seed || !ciphertext || !secret) return 0;
  Key key;
  if (!FromSeed(kKem, OSSL_PKEY_PARAM_ML_KEM_SEED, kem_seed, AUX_PQ_KEM_SEED_BYTES, key)) return 0;
  Context context{EVP_PKEY_CTX_new_from_pkey(nullptr, key.value, nullptr)};
  size_t secret_size = AUX_PQ_KEM_SECRET_BYTES;
  return context.value && EVP_PKEY_decapsulate_init(context.value, nullptr) == 1 &&
         EVP_PKEY_decapsulate(context.value, secret, &secret_size, ciphertext, AUX_PQ_KEM_CIPHERTEXT_BYTES) == 1 &&
         secret_size == AUX_PQ_KEM_SECRET_BYTES;
}
