#ifndef AUX_PQ_SOFTWARE_H_
#define AUX_PQ_SOFTWARE_H_

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Software ML-DSA-65 and ML-KEM-768 from seeds (aux-pq-software.cc). Callers keep the seeds in native Keychain custody.
enum {
  AUX_PQ_DSA_SEED_BYTES = 32,
  AUX_PQ_DSA_PUBLIC_BYTES = 1952,
  AUX_PQ_DSA_SIGNATURE_BYTES = 3309,
  AUX_PQ_KEM_SEED_BYTES = 64,
  AUX_PQ_KEM_PUBLIC_BYTES = 1184,
  AUX_PQ_KEM_CIPHERTEXT_BYTES = 1088,
  AUX_PQ_KEM_SECRET_BYTES = 32,
};

int AuxPqSoftwareGenerate(uint8_t dsa_seed[AUX_PQ_DSA_SEED_BYTES],
    uint8_t dsa_public[AUX_PQ_DSA_PUBLIC_BYTES],
    uint8_t kem_seed[AUX_PQ_KEM_SEED_BYTES],
    uint8_t kem_public[AUX_PQ_KEM_PUBLIC_BYTES]);
int AuxPqSoftwareDerivePublic(const uint8_t dsa_seed[AUX_PQ_DSA_SEED_BYTES],
    const uint8_t kem_seed[AUX_PQ_KEM_SEED_BYTES],
    uint8_t dsa_public[AUX_PQ_DSA_PUBLIC_BYTES],
    uint8_t kem_public[AUX_PQ_KEM_PUBLIC_BYTES]);
int AuxPqSoftwareSign(const uint8_t dsa_seed[AUX_PQ_DSA_SEED_BYTES],
    const uint8_t *message, size_t message_size,
    uint8_t signature[AUX_PQ_DSA_SIGNATURE_BYTES]);
int AuxPqSoftwareVerify(const uint8_t dsa_public[AUX_PQ_DSA_PUBLIC_BYTES],
    const uint8_t *message, size_t message_size,
    const uint8_t signature[AUX_PQ_DSA_SIGNATURE_BYTES]);
int AuxPqSoftwareEncapsulate(const uint8_t kem_public[AUX_PQ_KEM_PUBLIC_BYTES],
    uint8_t ciphertext[AUX_PQ_KEM_CIPHERTEXT_BYTES],
    uint8_t secret[AUX_PQ_KEM_SECRET_BYTES]);
int AuxPqSoftwareDecapsulate(const uint8_t kem_seed[AUX_PQ_KEM_SEED_BYTES],
    const uint8_t ciphertext[AUX_PQ_KEM_CIPHERTEXT_BYTES],
    uint8_t secret[AUX_PQ_KEM_SECRET_BYTES]);

#ifdef __cplusplus
}
#endif
#endif
