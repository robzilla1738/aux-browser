// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/first_frame_snapshot.h"

#include <algorithm>
#include <array>
#include <cstring>
#include <limits>
#include <utility>

#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/memory/stack_allocated.h"
#include "base/numerics/byte_conversions.h"
#include "build/build_config.h"
#include "crypto/hash.h"

#if BUILDFLAG(IS_POSIX)
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include "base/files/scoped_file.h"
#include "base/posix/eintr_wrapper.h"
#endif

namespace aux::organization {
namespace {

constexpr std::array<uint8_t, 4> kMagic = {'A', 'U', 'X', 'F'};
constexpr uint32_t kFormatVersion = 2;
constexpr size_t kHeaderSize = 4 + 4 + crypto::hash::kSha256Size + 4;
constexpr size_t kMaxStringBytes = 16 * 1024;

#if BUILDFLAG(IS_POSIX)
bool IsRealDirectory(const base::FilePath& dir) {
  if (dir.empty()) {
    return false;
  }
  struct stat st {};
  if (lstat(dir.value().c_str(), &st) != 0) {
    return false;
  }
  return S_ISDIR(st.st_mode);
}

bool TargetMissingOrRegularFile(const base::FilePath& path) {
  struct stat st {};
  if (lstat(path.value().c_str(), &st) != 0) {
    return errno == ENOENT;
  }
  return S_ISREG(st.st_mode);
}
#endif

class Writer {
 public:
  void WriteU8(uint8_t v) { buf_.push_back(v); }
  void WriteBool(bool v) { WriteU8(v ? 1 : 0); }
  void WriteU32(uint32_t v) {
    auto b = base::U32ToLittleEndian(v);
    buf_.insert(buf_.end(), b.begin(), b.end());
  }
  void WriteI32(int32_t v) { WriteU32(static_cast<uint32_t>(v)); }
  void WriteU64(uint64_t v) {
    auto b = base::U64ToLittleEndian(v);
    buf_.insert(buf_.end(), b.begin(), b.end());
  }
  bool WriteString(std::string_view s) {
    if (s.size() > kMaxStringBytes) return false;
    WriteU32(static_cast<uint32_t>(s.size()));
    buf_.insert(buf_.end(), s.begin(), s.end());
    return true;
  }
  std::vector<uint8_t> Take() { return std::move(buf_); }

 private:
  std::vector<uint8_t> buf_;
};

// Lives on the stack while one snapshot is parsed, never past it.
class Reader {
  STACK_ALLOCATED();

 public:
  explicit Reader(base::span<const uint8_t> data) : data_(data) {}
  bool AtEnd() const { return pos_ == data_.size(); }

  bool ReadU8(uint8_t& out) {
    if (pos_ + 1 > data_.size()) return false;
    out = data_[pos_++];
    return true;
  }
  bool ReadBool(bool& out) {
    uint8_t raw = 0;
    if (!ReadU8(raw) || raw > 1) return false;
    out = raw == 1;
    return true;
  }
  bool ReadU32(uint32_t& out) {
    if (pos_ + 4 > data_.size()) return false;
    out = base::U32FromLittleEndian(data_.subspan(pos_).first<4>());
    pos_ += 4;
    return true;
  }
  bool ReadI32(int32_t& out) {
    uint32_t raw = 0;
    if (!ReadU32(raw)) return false;
    out = static_cast<int32_t>(raw);
    return true;
  }
  bool ReadU64(uint64_t& out) {
    if (pos_ + 8 > data_.size()) return false;
    out = base::U64FromLittleEndian(data_.subspan(pos_).first<8>());
    pos_ += 8;
    return true;
  }
  bool ReadString(std::string& out) {
    uint32_t len = 0;
    if (!ReadU32(len) || len > kMaxStringBytes || pos_ + len > data_.size()) {
      return false;
    }
    auto slice = data_.subspan(pos_, len);
    out.assign(reinterpret_cast<const char*>(slice.data()), slice.size());
    pos_ += len;
    return true;
  }

 private:
  base::span<const uint8_t> data_;
  size_t pos_ = 0;
};

}  // namespace

base::FilePath FirstFrameSnapshotPath(const base::FilePath& profile_path) {
  return profile_path.AppendASCII("AuxFirstFrameSnapshot.bin");
}

std::optional<std::vector<uint8_t>> SerializeFirstFrameSnapshot(
    const Snapshot& snapshot,
    std::string_view generation,
    const FirstFrameGeometry& geometry) {
  if (snapshot.profile_id.empty() || generation.empty() ||
      snapshot.spaces.empty() || snapshot.spaces.size() > kMaxSpaces) {
    return std::nullopt;
  }

  std::vector<const Entry*> live_entries;
  live_entries.reserve(snapshot.entries.size());
  for (const auto& [id, entry] : snapshot.entries) {
    if (entry.archived || entry.id.empty()) {
      continue;
    }
    live_entries.push_back(&entry);
  }
  if (live_entries.size() > kMaxEntries) {
    return std::nullopt;
  }

  Writer w;
  if (!w.WriteString(snapshot.profile_id) || !w.WriteString(generation)) {
    return std::nullopt;
  }
  w.WriteU64(snapshot.revision);
  w.WriteBool(snapshot.bookmarks_collapsed);
  w.WriteBool(snapshot.pins_collapsed);

  if (!w.WriteString(geometry.active_space_id)) return std::nullopt;
  w.WriteI32(geometry.bounds_x);
  w.WriteI32(geometry.bounds_y);
  w.WriteI32(geometry.bounds_width);
  w.WriteI32(geometry.bounds_height);
  w.WriteI32(geometry.sidebar_width);
  w.WriteI32(geometry.color_scheme);

  w.WriteU32(static_cast<uint32_t>(snapshot.spaces.size()));
  for (const auto& [id, space] : snapshot.spaces) {
    if (space.id.empty() || !w.WriteString(space.id) ||
        !w.WriteString(space.name) || !w.WriteString(space.icon)) {
      return std::nullopt;
    }
    w.WriteU64(space.order);
  }

  w.WriteU32(static_cast<uint32_t>(live_entries.size()));
  for (const Entry* entry : live_entries) {
    if (!w.WriteString(entry->id)) return std::nullopt;
    w.WriteU8(entry->kind == EntryKind::kFolder ? 1 : 0);
    if (!w.WriteString(entry->space_id) || !w.WriteString(entry->parent_id) ||
        !w.WriteString(entry->title) || !w.WriteString(entry->launch_url) ||
        !w.WriteString(entry->current_url) || !w.WriteString(entry->icon)) {
      return std::nullopt;
    }
    w.WriteU64(entry->order);
    w.WriteBool(entry->collapsed);
    w.WriteBool(entry->keep_in_space);
    w.WriteU8(static_cast<uint8_t>(entry->title_mode));
  }

  std::vector<uint8_t> payload = w.Take();
  if (kHeaderSize + payload.size() > kMaxFirstFrameSnapshotBytes) {
    return std::nullopt;
  }

  const auto digest = crypto::hash::Sha256(base::span<const uint8_t>(payload));
  std::vector<uint8_t> out;
  out.reserve(kHeaderSize + payload.size());
  out.insert(out.end(), kMagic.begin(), kMagic.end());
  auto ver = base::U32ToLittleEndian(kFormatVersion);
  out.insert(out.end(), ver.begin(), ver.end());
  out.insert(out.end(), digest.begin(), digest.end());
  auto plen = base::U32ToLittleEndian(static_cast<uint32_t>(payload.size()));
  out.insert(out.end(), plen.begin(), plen.end());
  out.insert(out.end(), payload.begin(), payload.end());
  return out;
}

std::optional<FirstFrameSnapshot> DeserializeFirstFrameSnapshot(
    base::span<const uint8_t> bytes,
    std::string_view expected_profile_id,
    std::string_view expected_generation) {
  if (expected_profile_id.empty() || expected_generation.empty() ||
      bytes.size() < kHeaderSize || bytes.size() > kMaxFirstFrameSnapshotBytes) {
    return std::nullopt;
  }
  if (!std::ranges::equal(bytes.first<4>(), kMagic)) {
    return std::nullopt;
  }
  const uint32_t version = base::U32FromLittleEndian(bytes.subspan<4, 4>());
  if (version != kFormatVersion) {
    return std::nullopt;
  }
  const auto stored_digest = bytes.subspan<8, crypto::hash::kSha256Size>();
  const uint32_t payload_size =
      base::U32FromLittleEndian(bytes.subspan<8 + crypto::hash::kSha256Size, 4>());
  if (payload_size != bytes.size() - kHeaderSize) {
    return std::nullopt;
  }
  const auto payload = bytes.subspan(kHeaderSize);
  const auto actual_digest = crypto::hash::Sha256(payload);
  if (!std::ranges::equal(stored_digest, actual_digest)) {
    return std::nullopt;
  }

  Reader r(payload);
  FirstFrameSnapshot result;
  result.snapshot.schema_version = kSchemaVersion;
  if (!r.ReadString(result.snapshot.profile_id) ||
      result.snapshot.profile_id != expected_profile_id ||
      !r.ReadString(result.generation) ||
      result.generation != expected_generation) {
    return std::nullopt;
  }
  if (!r.ReadU64(result.snapshot.revision) ||
      !r.ReadBool(result.snapshot.bookmarks_collapsed) ||
      !r.ReadBool(result.snapshot.pins_collapsed)) {
    return std::nullopt;
  }

  if (!r.ReadString(result.geometry.active_space_id) ||
      !r.ReadI32(result.geometry.bounds_x) ||
      !r.ReadI32(result.geometry.bounds_y) ||
      !r.ReadI32(result.geometry.bounds_width) ||
      !r.ReadI32(result.geometry.bounds_height) ||
      !r.ReadI32(result.geometry.sidebar_width) ||
      !r.ReadI32(result.geometry.color_scheme)) {
    return std::nullopt;
  }

  uint32_t space_count = 0;
  if (!r.ReadU32(space_count) || space_count == 0 || space_count > kMaxSpaces) {
    return std::nullopt;
  }
  for (uint32_t i = 0; i < space_count; ++i) {
    Space space;
    if (!r.ReadString(space.id) || space.id.empty() ||
        !r.ReadString(space.name) || !r.ReadString(space.icon) ||
        !r.ReadU64(space.order)) {
      return std::nullopt;
    }
    if (!result.snapshot.spaces.emplace(space.id, std::move(space)).second) {
      return std::nullopt;
    }
  }

  uint32_t entry_count = 0;
  if (!r.ReadU32(entry_count) || entry_count > kMaxEntries) {
    return std::nullopt;
  }
  for (uint32_t i = 0; i < entry_count; ++i) {
    Entry entry;
    uint8_t kind_raw = 0;
    uint8_t title_mode_raw = 0;
    if (!r.ReadString(entry.id) || entry.id.empty() || !r.ReadU8(kind_raw) ||
        kind_raw > 1) {
      return std::nullopt;
    }
    entry.kind = kind_raw == 1 ? EntryKind::kFolder : EntryKind::kTab;
    if (!r.ReadString(entry.space_id) || !r.ReadString(entry.parent_id) ||
        !r.ReadString(entry.title) || !r.ReadString(entry.launch_url) ||
        !r.ReadString(entry.current_url) || !r.ReadString(entry.icon) ||
        !r.ReadU64(entry.order) || !r.ReadBool(entry.collapsed) ||
        !r.ReadBool(entry.keep_in_space) || !r.ReadU8(title_mode_raw) ||
        title_mode_raw > static_cast<uint8_t>(TitleMode::kManual)) {
      return std::nullopt;
    }
    entry.title_mode = static_cast<TitleMode>(title_mode_raw);
    entry.archived = false;
    if (!result.snapshot.entries.emplace(entry.id, std::move(entry)).second) {
      return std::nullopt;
    }
  }

  if (!r.AtEnd()) {
    return std::nullopt;
  }
  return result;
}

std::optional<FirstFrameSnapshot> LoadFirstFrameSnapshot(
    const base::FilePath& path,
    std::string_view expected_profile_id,
    std::string_view expected_generation) {
  if (path.empty() || expected_profile_id.empty() ||
      expected_generation.empty()) {
    return std::nullopt;
  }
#if BUILDFLAG(IS_POSIX)
  if (!IsRealDirectory(path.DirName())) {
    return std::nullopt;
  }
  base::ScopedFD fd(HANDLE_EINTR(
      open(path.value().c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)));
  if (!fd.is_valid()) {
    return std::nullopt;
  }
  struct stat st {};
  if (fstat(fd.get(), &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 ||
      static_cast<uint64_t>(st.st_size) > kMaxFirstFrameSnapshotBytes) {
    return std::nullopt;
  }
  const size_t expected_size = static_cast<size_t>(st.st_size);
  std::vector<uint8_t> raw(expected_size);
  size_t total = 0;
  while (total < expected_size) {
    base::span<uint8_t> remaining = base::span(raw).subspan(total);
    const ssize_t n =
        HANDLE_EINTR(read(fd.get(), remaining.data(), remaining.size()));
    if (n <= 0) {
      return std::nullopt;
    }
    total += static_cast<size_t>(n);
  }
  return DeserializeFirstFrameSnapshot(raw, expected_profile_id,
                                       expected_generation);
#else
  if (base::IsLink(path) || base::IsLink(path.DirName())) {
    return std::nullopt;
  }
  std::string raw;
  if (!base::ReadFileToStringWithMaxSize(path, &raw,
                                         kMaxFirstFrameSnapshotBytes)) {
    return std::nullopt;
  }
  return DeserializeFirstFrameSnapshot(base::as_byte_span(raw),
                                       expected_profile_id,
                                       expected_generation);
#endif
}

bool SaveFirstFrameSnapshot(const base::FilePath& path,
                            const Snapshot& snapshot,
                            std::string_view generation,
                            const FirstFrameGeometry& geometry) {
  if (path.empty() || generation.empty()) {
    return false;
  }
#if BUILDFLAG(IS_POSIX)
  if (!IsRealDirectory(path.DirName()) || !TargetMissingOrRegularFile(path)) {
    return false;
  }
#else
  if (base::IsLink(path) || base::IsLink(path.DirName())) {
    return false;
  }
#endif
  auto serialized = SerializeFirstFrameSnapshot(snapshot, generation, geometry);
  if (!serialized) {
    return false;
  }
  return base::ImportantFileWriter::WriteFileAtomically(
      path, std::string_view(reinterpret_cast<const char*>(serialized->data()),
                             serialized->size()));
}

void RemoveFirstFrameSnapshot(const base::FilePath& path) {
  if (path.empty()) {
    return;
  }
#if BUILDFLAG(IS_POSIX)
  if (!IsRealDirectory(path.DirName())) {
    return;
  }
  struct stat st {};
  if (lstat(path.value().c_str(), &st) == 0 && S_ISREG(st.st_mode)) {
    unlink(path.value().c_str());
  }
#else
  if (!base::IsLink(path) && !base::IsLink(path.DirName())) {
    base::DeleteFile(path);
  }
#endif
}

}  // namespace aux::organization
