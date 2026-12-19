# Installation records

The Mac daemon's installation authority lives in Data Protection Keychain items. Every existing Aux home depends on these bytes: a reader must accept exactly what shipped builds wrote, and a writer must write exactly this.

## Conventions

- **base64** is the standard alphabet with `=` padding, no whitespace or line breaks. It must be canonical: decoding and encoding again gives the same text. Anything else is refused.
- **JSON as written** is one UTF-8 object with keys sorted in ascending byte order and no insignificant whitespace. Every `/` inside a string is written as `\/`. Readers parse JSON normally, so `\/` and `/` read the same. Writers reproduce pinned bytes, so they emit `\/`.
- **Strict object reading** applies to every JSON record:
  - the top level is an object of at most 16,384 bytes;
  - depth is at most 32, with at most 1,000 values in total;
  - no member name appears twice in one object after unescaping;
  - nothing but whitespace follows the object.
- **Exact key set** means exactly the listed members, none missing and none extra.

## 1. Keychain items

Every item is a generic password in the Data Protection Keychain, with these attributes:

- **Access group:** the installation's group. That is `9F2JXY8TCK.dev.aux.` followed by lowercase letters, digits, `.` or `-`, at most 200 bytes in all. Shipped builds use `9F2JXY8TCK.dev.aux.local`.
- **Accessibility:** after first unlock, this device only, set when the item is added.
- **No prompts:** authentication UI is set to fail, so no read or add can prompt.
- **Nothing else is set:** no label, description, comment or generic attribute, and the item is not synchronizable.

Reads ask for one match with its data. Item-not-found means absent. Any other failure means the item can't be read now, which decides nothing.

### 1.1 Installation rows

`<scope>` is 64 lowercase hex characters. The service is `aux.<scope>.installation.v2`.

| Row | Account | Value |
| --- | --- | --- |
| metadata | `<service>.meta` | metadata JSON (section 2) |
| signing | `<service>.sig` | signing private key, raw bytes (section 4) |
| kem | `<service>.kem` | key-agreement private key, raw bytes (section 4) |
| wrappedRoot | `<service>.dk` | root envelope JSON (section 3) |

Each value is 1 to 16,384 bytes. Rows are added create-only and are never updated or deleted.

### 1.2 Successor item (`p256_v1` homes only)

Service `aux.<scope>.installation.successor.v1`, account `<service>.bundle`. The value is the section 5 record, 1 to 65,536 bytes. It has the same attributes as the rows, is added once create-only, and is never updated or deleted.

## 2. Metadata row

Strict object holding only `scheme`, which is required, and the optional `key_storage`.

| Member | Accepted values |
| --- | --- |
| `scheme` | `p256_v1`, `pq_v1` |
| `key_storage` | `secure_enclave`, `software`; absent means `secure_enclave` |

Any other value, a non-string, or another member refuses the installation. Writers always write both members, as JSON as written. These are the only byte strings shipped writers have produced:

```
{"key_storage":"secure_enclave","scheme":"p256_v1"}
{"key_storage":"software","scheme":"p256_v1"}
{"key_storage":"secure_enclave","scheme":"pq_v1"}
{"key_storage":"software","scheme":"pq_v1"}
```

Current writers produce only the `pq_v1` lines. A fresh home writes `secure_enclave` on macOS 26 or later with a usable Secure Enclave, and `software` otherwise. The `p256_v1` lines exist only in homes made before the post-quantum change. Every combination is accepted on read. A `pq_v1` + `secure_enclave` home before macOS 26 is unsupported, not invalid.

## 3. Root envelope (wrappedRoot row)

The root is 32 random bytes from `SecRandomCopyBytes`. Both schemes use one envelope family. Each envelope is a strict object with an exact key set of six string members:

| Member | Value |
| --- | --- |
| `format` | `aux.wrap.dk.v2` |
| `scheme` | `pq_v2` in a `pq_v1` installation; `p256_v2` in a `p256_v1` installation |
| `purpose` | `dk` |
| `encapsulated_key` (pq) or `ephemeral_public_key` (p256) | base64 |
| `nonce` | base64 of 12 bytes |
| `ciphertext` | base64 of the ChaCha20-Poly1305 ciphertext followed by its 16-byte tag |

The envelope scheme must match the metadata scheme. Any of the following refuses the row:

- the other scheme's key member, or a missing or extra member;
- another `format` or `purpose`;
- non-canonical base64.

A form without `format`, carrying a scheme of `pq_v1` or `p256_v1` inside the envelope, is not an Aux row and is refused. No reader falls back to another format or context after an authentication failure.

### 3.1 `pq_v2`

| Item | Value |
| --- | --- |
| KEM | ML-KEM-768 (FIPS 203) to the 1,184-byte key-agreement public key |
| `encapsulated_key` | the 1,088-byte ciphertext. The reader accepts 1 to 8,192 bytes; opening needs 1,088. |
| AEAD key | the 32-byte ML-KEM shared secret, used directly with no KDF |
| AEAD | ChaCha20-Poly1305 (RFC 8439) with a random 12-byte nonce and associated data of the 14 ASCII bytes `aux.wrap.dk.v2` |
| `ciphertext` | 48 bytes for a root. The reader accepts 17 to 4,096 bytes; the plaintext must be exactly 32 bytes. |

Software and Secure Enclave storage use the same envelope.

```
{"ciphertext":"<48 bytes>","encapsulated_key":"<1088 bytes>","format":"aux.wrap.dk.v2","nonce":"<12 bytes>","purpose":"dk","scheme":"pq_v2"}
```

### 3.2 `p256_v2` (read only)

| Item | Value |
| --- | --- |
| Key agreement | P-256 ECDH between a one-time ephemeral key and the key-agreement key |
| `ephemeral_public_key` | 65-byte uncompressed X9.63 point `04‖X‖Y`. It must start with `0x04`. Compressed, raw 64-byte and SPKI forms are refused. |
| Shared secret | the 32-byte X coordinate |
| KDF | HKDF-SHA-256 (RFC 5869) with an empty salt, info of the 14 ASCII bytes `aux.wrap.dk.v2`, and 32 bytes out |
| AEAD | ChaCha20-Poly1305 keyed with the HKDF output, a 12-byte nonce, and associated data `aux.wrap.dk.v2` |
| `ciphertext` | 48 bytes for a root. The reader accepts 16 to 4,096 bytes; the plaintext must be exactly 32 bytes. |

```
{"ciphertext":"<48 bytes>","ephemeral_public_key":"<65 bytes>","format":"aux.wrap.dk.v2","nonce":"<12 bytes>","purpose":"dk","scheme":"p256_v2"}
```

Current builds never write `p256_v2` into a new home.

## 4. Private keys

Rows hold raw bytes, with no base64 and no JSON.

| Scheme, storage | signing row | kem row |
| --- | --- | --- |
| `pq_v1`, `software` | 32-byte ML-DSA-65 seed ξ (FIPS 204) | 64-byte ML-KEM-768 seed `d‖z` |
| `pq_v1`, `secure_enclave` | Secure Enclave ML-DSA-65 data representation | Secure Enclave ML-KEM-768 data representation |
| `p256_v1`, `secure_enclave` | Secure Enclave P-256 signing data representation | Secure Enclave P-256 key-agreement data representation |
| `p256_v1`, `software` | 32-byte big-endian P-256 scalar | 32-byte big-endian P-256 scalar |

`(p256_v1, software)` homes were made by earlier builds on Macs without a usable Secure Enclave. Secure Enclave keys of either scheme are created with access control "after first unlock, this device only" plus private-key usage. That access control lives inside the data representation, not in item attributes. Secure Enclave keys are imported with no authentication context.

On every read the public keys are derived from the private rows and must equal the published ones. A software mismatch makes the installation invalid. A Secure Enclave import or operation failure may be transient, so it means unavailable.

## 5. Successor record

A `p256_v1` home gets one `pq_v1` successor that wraps the same root. The record is a strict object, JSON as written, with an exact key set of nine string members:

| Member | Value |
| --- | --- |
| `format` | `aux.install.successor.v1` |
| `predecessor` | `sha256:` and the lowercase hex SHA-256 of the primary's 65-byte signing public key |
| `launch` | `<browser pid>:<start seconds>.<start microseconds>`, or `<browser pid>` alone when the start time can't be read; compared only for equality |
| `key_storage` | `secure_enclave` or `software` |
| `signing`, `kem` | base64 of the `pq_v1` private keys (section 4) |
| `wrappedRoot` | base64 of the complete `pq_v2` envelope bytes |
| `sig_pub`, `kem_pub` | base64 of the 1,952- and 1,184-byte public keys |

The record is used only if all of these hold:

- it names this primary;
- its keys match `sig_pub` and `kem_pub`;
- its envelope opens to the primary's root.

Otherwise it is ignored, and never used or overwritten. A `secure_enclave` record before macOS 26 is ignored. A Secure Enclave failure on macOS 26 or later means unavailable. The successor becomes the local authority from the next launch after the one that wrote it.

## 6. Public keys and signatures

| Scheme | Signing public key | Key-agreement public key | Signature |
| --- | --- | --- | --- |
| `p256_v1` | 65-byte X9.63 point | 65-byte X9.63 point | DER ECDSA P-256 over SHA-256 |
| `pq_v1` | 1,952-byte ML-DSA-65 key | 1,184-byte ML-KEM-768 key | 3,309-byte ML-DSA-65 over the message, empty context |

A fresh home's public descriptor has exactly `scheme`, `sig_pub` and `kem_pub`. The fresh-install journal pins each row by the lowercase hex SHA-256 of its exact bytes.

## 7. Command replies

These names are daemon-local and not persisted, but they are fixed across processes.

- **Inputs:** strict objects of at most 16,384 bytes.
- **Replies:** JSON as written.
- **Failures:** a single `error` member.

| Commands | Input | Reply |
| --- | --- | --- |
| `install-status`, `keys-status` | empty or `{}` | `installed`, plus `scheme` when true |
| `get-public-keys`, `public-keys` | empty or `{}` | `scheme`, `sig`, `kem` |
| `install-init`, `init-keys` | empty or `{}` | `scheme`, `sig_pub`, `kem_pub` |
| `cdp-sign` | exactly `challenge` (non-empty base64) | `signature` |
| `dk-unwrap` | empty or `{}` | `dk` (base64 of the root) |
| `installation-identities`, `successor-prepare` | empty or `{}` | `primary`, optional `successor` (each with `scheme`, `sig`, `kem`) and `local` (`primary` or `successor`) |
| `identity-sign` | exactly `identity` (`primary` or `successor`) and `challenge` | `signature` |
| `inbox-key-v2` | empty or `{}` | `key` |
| `install-destroy`, `destroy-keys` | empty or `{}` | always an error |

## 8. Compatibility

- **Read:** every metadata form of section 2, envelopes only in the `aux.wrap.dk.v2` family with matching schemes, and the successor only beside a `p256_v1` primary.
- **Refused:**
  - unknown values or members, duplicate names, and oversized or over-deep records;
  - non-canonical base64, and wrong key or nonce lengths;
  - an ephemeral key not starting with `0x04`;
  - a root that doesn't open to exactly 32 bytes;
  - a derived public key that differs from the published one;
  - any envelope without `format`.
- **Upgrade:** nothing is rewritten in place. A `p256_v1` home keeps its rows and gains the successor. Each account session moves to it only through the service's rebind, signed by both authorities.
