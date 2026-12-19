#include "pq-native-verifier.h"

#include <openssl/bytestring.h>
#include <openssl/mldsa.h>
#include <openssl/sha.h>

#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cstring>
#include <limits>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

constexpr size_t kArchiveChunkSize = 65536;

struct AuxPqArchiveReader {
  int fd;
  uint64_t size;
  AuxPqReleaseFloor accepted_floor;
  std::vector<std::array<uint8_t, SHA256_DIGEST_LENGTH>> chunks;
  bool poisoned = false;
};

namespace {

using namespace std::literals;

constexpr std::string_view kMagic = "AUX-PQ-RELEASE-BUNDLE-V1\0"sv;
constexpr std::string_view kDomain = "Aux release manifest v1\0"sv;
constexpr std::string_view kHeader = "aux-release-manifest-v1";
constexpr uint64_t kMaxSafeInteger = 9007199254740991;

bool NextLine(std::string_view text, size_t *offset, std::string_view *line) {
  const size_t end = text.find('\n', *offset);
  if (end == text.npos) return false;
  *line = text.substr(*offset, end - *offset);
  *offset = end + 1;
  return true;
}

bool Field(std::string_view line, std::string_view name, std::string_view *value) {
  if (line.substr(0, name.size()) != name || line.size() <= name.size() || line[name.size()] != '\t') return false;
  *value = line.substr(name.size() + 1);
  return value->find('\t') == value->npos;
}

bool Decimal(std::string_view text, uint64_t *number, bool allow_zero = false) {
  if (text.empty() || (text.size() > 1 && text.front() == '0')) return false;
  uint64_t value = 0;
  for (char ch : text) {
    if (ch < '0' || ch > '9' || value > (kMaxSafeInteger - (ch - '0')) / 10) return false;
    value = value * 10 + (ch - '0');
  }
  if (!allow_zero && value == 0) return false;
  *number = value;
  return true;
}

bool Token(std::string_view value, size_t max_length) {
  if (value.empty() || value.size() > max_length ||
      !((value.front() >= 'a' && value.front() <= 'z') || (value.front() >= '0' && value.front() <= '9'))) return false;
  for (char ch : value) {
    if (!((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' || ch == '-')) return false;
  }
  return true;
}

bool ArtifactName(std::string_view value) {
  if (value.empty() || value.size() > 160 || !((value[0] >= 'A' && value[0] <= 'Z') ||
      (value[0] >= 'a' && value[0] <= 'z') || (value[0] >= '0' && value[0] <= '9'))) return false;
  for (char ch : value) {
    if (!((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') ||
          (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' || ch == '-')) return false;
  }
  return true;
}

bool Version(std::string_view value) {
  unsigned dots = 0;
  bool digit = false;
  size_t index = 0;
  for (; index < value.size() && value[index] != '-'; ++index) {
    const char ch = value[index];
    if (ch == '.') {
      if (!digit || ++dots > 2) return false;
      digit = false;
    } else if (ch >= '0' && ch <= '9') {
      digit = true;
    } else {
      return false;
    }
  }
  if (dots != 2 || !digit) return false;
  if (index == value.size()) return true;
  if (++index == value.size()) return false;
  for (; index < value.size(); ++index) {
    const char ch = value[index];
    if (!((ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z') ||
          (ch >= 'a' && ch <= 'z') || ch == '.' || ch == '-')) return false;
  }
  return true;
}

int HexNibble(char ch) {
  if (ch >= '0' && ch <= '9') return ch - '0';
  if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
  return -1;
}

bool Digest(std::string_view text, std::array<uint8_t, SHA256_DIGEST_LENGTH> *digest) {
  if (text.size() != digest->size() * 2) return false;
  for (size_t i = 0; i < digest->size(); ++i) {
    const int high = HexNibble(text[2 * i]), low = HexNibble(text[2 * i + 1]);
    if (high < 0 || low < 0) return false;
    (*digest)[i] = static_cast<uint8_t>(high * 16 + low);
  }
  return true;
}

struct Artifact {
  uint64_t size;
  std::array<uint8_t, SHA256_DIGEST_LENGTH> digest;
};

bool ParseManifest(std::string_view manifest, const AuxPqReleaseTrust *trust,
                   const AuxPqReleaseFloor &floor, std::string_view artifact_name,
                   Artifact *artifact, std::string_view *key_id,
                   uint64_t *sequence_out, uint64_t *build_out) {
  size_t offset = 0;
  std::string_view line, value;
  if (!NextLine(manifest, &offset, &line) || line != kHeader ||
      !NextLine(manifest, &offset, &line) || !Field(line, "key-id", &value) ||
      !Token(value, 80)) return false;
  *key_id = value;
  if (!NextLine(manifest, &offset, &line) || !Field(line, "sequence", &value)) return false;
  uint64_t sequence;
  if (!Decimal(value, &sequence) || sequence < floor.sequence ||
      !NextLine(manifest, &offset, &line) || line != "kind\tmac" ||
      !NextLine(manifest, &offset, &line) || !Field(line, "channel", &value) ||
      (value != "stable" && value != "beta") || value != trust->channel ||
      !NextLine(manifest, &offset, &line) || !Field(line, "version", &value) || !Version(value)) return false;
  *sequence_out = sequence;
  const std::string_view version = value;
  if ((trust->selected_version && version != trust->selected_version) ||
      !NextLine(manifest, &offset, &line) || !Field(line, "build", &value)) return false;
  uint64_t build;
  if (!Decimal(value, &build) || build < floor.build ||
      (trust->selected_build && build != trust->selected_build)) return false;
  *build_out = build;
  std::string_view previous;
  bool found = false, any = false;
  while (NextLine(manifest, &offset, &line)) {
    if (line == "end") return any && found && offset == manifest.size();
    if (line.substr(0, 9) != "artifact\t") return false;
    std::string_view record = line.substr(9);
    const size_t first = record.find('\t'), second = record.find('\t', first == record.npos ? 0 : first + 1);
    if (first == record.npos || second == record.npos || record.find('\t', second + 1) != record.npos) return false;
    const std::string_view name = record.substr(0, first);
    if (!ArtifactName(name) || (any && name <= previous)) return false;
    Artifact next;
    if (!Decimal(record.substr(first + 1, second - first - 1), &next.size, true) ||
        !Digest(record.substr(second + 1), &next.digest)) return false;
    if (name == artifact_name) { *artifact = next; found = true; }
    previous = name;
    any = true;
  }
  return false;
}

bool ValidRoots(const AuxPqReleaseTrust *trust) {
  if (!trust || trust->format_version != 1 || !trust->roots || trust->root_count == 0 ||
      trust->generation != trust->root_count || !trust->channel ||
      (std::string_view(trust->channel) != "stable" && std::string_view(trust->channel) != "beta") ||
      !trust->read_floor || trust->minimum_sequence == 0 || trust->minimum_build == 0 ||
      trust->minimum_epoch == 0 || trust->minimum_epoch > trust->root_count) return false;
  for (size_t i = 0; i < trust->root_count; ++i) {
    const AuxPqReleaseRoot &root = trust->roots[i];
    if (!root.public_key || root.public_key_length != MLDSA65_PUBLIC_KEY_BYTES ||
        !root.key_id || !Token(root.key_id, 80) || root.epoch != i + 1 ||
        root.from_sequence == 0 || root.from_sequence > kMaxSafeInteger ||
        (root.through_sequence && (root.through_sequence < root.from_sequence ||
                                   root.through_sequence > kMaxSafeInteger))) return false;
    if (i == 0 && root.from_sequence > trust->minimum_sequence) return false;
    if (i > 0) {
      const AuxPqReleaseRoot &previous = trust->roots[i - 1];
      if (!previous.through_sequence || root.from_sequence <= previous.from_sequence ||
          root.from_sequence > previous.through_sequence ||
          (root.through_sequence && root.through_sequence <= previous.through_sequence)) return false;
      for (size_t j = 0; j < i; ++j) {
        if (std::string_view(root.key_id) == trust->roots[j].key_id ||
            std::memcmp(root.public_key, trust->roots[j].public_key, MLDSA65_PUBLIC_KEY_BYTES) == 0) return false;
      }
    }
  }
  return trust->roots[trust->root_count - 1].through_sequence == 0;
}

bool VerifiedArtifact(const uint8_t *bundle, size_t length, const AuxPqReleaseTrust *trust,
                      const char *name, Artifact *artifact, AuxPqReleaseFloor *accepted_floor) {
  if (!bundle || !ValidRoots(trust) || !name ||
      length < kMagic.size() + 4 + MLDSA65_SIGNATURE_BYTES ||
      std::memcmp(bundle, kMagic.data(), kMagic.size()) != 0) return false;
  AuxPqReleaseFloor stored = {};
  if (!trust->read_floor(trust->floor_context, &stored) ||
      ((stored.sequence == 0 || stored.build == 0 || stored.epoch == 0) &&
       (stored.sequence != 0 || stored.build != 0 || stored.epoch != 0)) ||
      stored.sequence > kMaxSafeInteger || stored.build > kMaxSafeInteger ||
      stored.epoch > trust->root_count) return false;
  const AuxPqReleaseFloor floor = {std::max(trust->minimum_sequence, stored.sequence),
                                   std::max(trust->minimum_build, stored.build),
                                   std::max(trust->minimum_epoch, stored.epoch)};
  const size_t offset = kMagic.size();
  const uint32_t manifest_length = (static_cast<uint32_t>(bundle[offset]) << 24) |
      (static_cast<uint32_t>(bundle[offset + 1]) << 16) |
      (static_cast<uint32_t>(bundle[offset + 2]) << 8) | bundle[offset + 3];
  if (manifest_length > 65536 || length != offset + 4 + manifest_length + MLDSA65_SIGNATURE_BYTES) return false;
  const uint8_t *manifest = bundle + offset + 4;
  std::string_view key_id;
  uint64_t sequence, build;
  if (!ParseManifest({reinterpret_cast<const char *>(manifest), manifest_length}, trust, floor,
                     name, artifact, &key_id, &sequence, &build)) return false;
  const AuxPqReleaseRoot *root = nullptr;
  for (size_t i = 0; i < trust->root_count; ++i) {
    const AuxPqReleaseRoot &candidate = trust->roots[i];
    if (key_id == candidate.key_id) { root = &candidate; break; }
  }
  if (!root || root->epoch < floor.epoch || sequence < root->from_sequence ||
      (root->through_sequence && sequence > root->through_sequence)) return false;
  CBS encoded_key;
  CBS_init(&encoded_key, root->public_key, MLDSA65_PUBLIC_KEY_BYTES);
  MLDSA65_public_key public_key;
  if (!MLDSA65_parse_public_key(&public_key, &encoded_key) || CBS_len(&encoded_key) != 0) return false;
  std::string message(kDomain);
  message.append(reinterpret_cast<const char *>(manifest), manifest_length);
  if (MLDSA65_verify(&public_key, bundle + offset + 4 + manifest_length,
                     MLDSA65_SIGNATURE_BYTES, reinterpret_cast<const uint8_t *>(message.data()),
                     message.size(), nullptr, 0) != 1) return false;
  if (accepted_floor) *accepted_floor = {sequence, build, root->epoch};
  return true;
}

bool SameFile(const struct stat &before, const struct stat &after) {
  return before.st_dev == after.st_dev && before.st_ino == after.st_ino &&
      before.st_size == after.st_size && before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec &&
      before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec &&
      before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec &&
      before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec;
}

}  // namespace

int AuxPqVerifyFeed(const uint8_t *bundle, size_t bundle_length,
                    const AuxPqReleaseTrust *trust, const char *artifact_name,
                    const uint8_t *feed, size_t feed_length) {
  Artifact expected;
  if (!trust || trust->selected_build || trust->selected_version || !feed ||
      !VerifiedArtifact(bundle, bundle_length, trust, artifact_name, &expected, nullptr) ||
      feed_length != expected.size) return 0;
  std::array<uint8_t, SHA256_DIGEST_LENGTH> actual;
  SHA256(feed, feed_length, actual.data());
  return actual == expected.digest;
}

AuxPqArchiveReader *AuxPqOpenArchiveReader(const uint8_t *bundle, size_t bundle_length,
                                           const AuxPqReleaseTrust *trust,
                                           const char *artifact_name, int archive_fd) {
  Artifact expected;
  AuxPqReleaseFloor accepted_floor;
  if (!trust || !trust->selected_build || !trust->selected_version || archive_fd < 0 ||
      !VerifiedArtifact(bundle, bundle_length, trust, artifact_name, &expected, &accepted_floor)) return nullptr;
  const int owned_fd = dup(archive_fd);
  if (owned_fd < 0) return nullptr;
  std::unique_ptr<AuxPqArchiveReader> reader;
  try {
    reader = std::make_unique<AuxPqArchiveReader>();
    reader->chunks.reserve(expected.size / kArchiveChunkSize +
                           (expected.size % kArchiveChunkSize != 0));
  } catch (...) {
    close(owned_fd);
    return nullptr;
  }
  reader->fd = owned_fd;
  reader->size = expected.size;
  reader->accepted_floor = accepted_floor;
  struct stat before, after;
  if (fstat(owned_fd, &before) != 0 || !S_ISREG(before.st_mode) || before.st_size < 0 ||
      static_cast<uint64_t>(before.st_size) != expected.size) {
    close(owned_fd);
    return nullptr;
  }
  SHA256_CTX sha;
  SHA256_Init(&sha);
  std::array<uint8_t, kArchiveChunkSize> buffer;
  uint64_t offset = 0;
  while (offset < expected.size) {
    const size_t wanted = std::min<uint64_t>(buffer.size(), expected.size - offset);
    size_t filled = 0;
    while (filled < wanted) {
      const ssize_t count = pread(owned_fd, buffer.data() + filled, wanted - filled,
                                  static_cast<off_t>(offset + filled));
      if (count <= 0) { close(owned_fd); return nullptr; }
      filled += static_cast<size_t>(count);
    }
    SHA256_Update(&sha, buffer.data(), wanted);
    std::array<uint8_t, SHA256_DIGEST_LENGTH> chunk_digest;
    SHA256(buffer.data(), wanted, chunk_digest.data());
    reader->chunks.push_back(chunk_digest);
    offset += wanted;
  }
  if (fstat(owned_fd, &after) != 0 || !SameFile(before, after)) { close(owned_fd); return nullptr; }
  std::array<uint8_t, SHA256_DIGEST_LENGTH> actual;
  SHA256_Final(actual.data(), &sha);
  if (actual != expected.digest) { close(owned_fd); return nullptr; }
  return reader.release();
}

uint64_t AuxPqArchiveReaderLength(const AuxPqArchiveReader *reader) {
  return reader ? reader->size : 0;
}

int AuxPqArchiveReaderAcceptedFloor(const AuxPqArchiveReader *reader,
                                    AuxPqReleaseFloor *out_floor) {
  if (!reader || !out_floor || reader->poisoned) return 0;
  *out_floor = reader->accepted_floor;
  return 1;
}

ssize_t AuxPqArchiveReaderRead(AuxPqArchiveReader *reader, void *output,
                               size_t length, uint64_t offset) {
  if (!reader || reader->poisoned || (!output && length) ||
      length > static_cast<size_t>(std::numeric_limits<ssize_t>::max())) return -1;
  if (offset >= reader->size || length == 0) return 0;
  const size_t wanted = std::min<uint64_t>(length, reader->size - offset);
  std::array<uint8_t, kArchiveChunkSize> buffer;
  size_t copied = 0;
  while (copied < wanted) {
    const uint64_t chunk_number = (offset + copied) / kArchiveChunkSize;
    const uint64_t chunk_start = chunk_number * kArchiveChunkSize;
    const size_t chunk_length = std::min<uint64_t>(kArchiveChunkSize, reader->size - chunk_start);
    size_t filled = 0;
    while (filled < chunk_length) {
      const ssize_t count = pread(reader->fd, buffer.data() + filled, chunk_length - filled,
                                  static_cast<off_t>(chunk_start + filled));
      if (count <= 0) { reader->poisoned = true; return -1; }
      filled += static_cast<size_t>(count);
    }
    std::array<uint8_t, SHA256_DIGEST_LENGTH> actual;
    SHA256(buffer.data(), chunk_length, actual.data());
    if (actual != reader->chunks[chunk_number]) { reader->poisoned = true; return -1; }
    const size_t within_chunk = static_cast<size_t>(offset + copied - chunk_start);
    const size_t to_copy = std::min(wanted - copied, chunk_length - within_chunk);
    std::memcpy(static_cast<uint8_t *>(output) + copied, buffer.data() + within_chunk, to_copy);
    copied += to_copy;
  }
  return static_cast<ssize_t>(copied);
}

void AuxPqCloseArchiveReader(AuxPqArchiveReader *reader) {
  if (!reader) return;
  close(reader->fd);
  delete reader;
}

int AuxPqVerifyArchive(const uint8_t *bundle, size_t bundle_length,
                       const AuxPqReleaseTrust *trust, const char *artifact_name,
                       int archive_fd) {
  AuxPqArchiveReader *reader = AuxPqOpenArchiveReader(bundle, bundle_length, trust,
                                                      artifact_name, archive_fd);
  if (!reader) return 0;
  AuxPqCloseArchiveReader(reader);
  return 1;
}
