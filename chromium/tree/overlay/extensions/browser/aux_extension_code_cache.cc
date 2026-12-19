// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "extensions/browser/aux_extension_code_cache.h"

#include <cstdint>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/numerics/byte_conversions.h"
#include "build/build_config.h"

#if BUILDFLAG(IS_POSIX)
#include <fcntl.h>
#include <sys/stat.h>

#include "base/files/scoped_file.h"
#include "base/posix/eintr_wrapper.h"
#endif

namespace extensions {
namespace {

constexpr std::string_view kAuxAgentExtensionId =
    "gokkffaiccpmoeodpmeamcjajcagjmkm";
constexpr base::FilePath::StringViewType kCacheSubdir =
    FILE_PATH_LITERAL("aux-code-cache");
constexpr size_t kOuterHeaderBytes = 40;
constexpr size_t kInnerHeaderBytes = 16;
constexpr size_t kHeaderBytes = kOuterHeaderBytes + kInnerHeaderBytes;
constexpr size_t kMaxSidecarBytes = 8 * 1024 * 1024;
constexpr uint32_t kMarkerSingleEntryWithTag = 3;
constexpr uint32_t kMarkerSingleEntryWithHashAndPadding = 4;

bool IsCacheableScriptPath(const base::FilePath& relative_path) {
  const base::FilePath::StringType ext = relative_path.Extension();
  return ext == FILE_PATH_LITERAL(".js") || ext == FILE_PATH_LITERAL(".mjs");
}

bool HasValidHeader(base::span<const uint8_t> bytes) {
  if (bytes.size() <= kHeaderBytes) {
    return false;
  }
  const uint32_t outer_marker =
      base::FromLittleEndian<uint32_t>(bytes.subspan<0, 4>());
  const uint32_t padding =
      base::FromLittleEndian<uint32_t>(bytes.subspan<4, 4>());
  const uint32_t inner_marker =
      base::FromLittleEndian<uint32_t>(bytes.subspan<40, 4>());
  const uint32_t inner_tag =
      base::FromLittleEndian<uint32_t>(bytes.subspan<44, 4>());
  return outer_marker == kMarkerSingleEntryWithHashAndPadding &&
         padding == 0 && inner_marker == kMarkerSingleEntryWithTag &&
         inner_tag != 0;
}

#if BUILDFLAG(IS_POSIX)
base::ScopedFD OpenNoFollowSidecar(const base::FilePath& extension_root,
                                   const base::FilePath& relative_path) {
  const base::FilePath cache_root = extension_root.Append(kCacheSubdir);
  base::ScopedFD dir_fd(HANDLE_EINTR(open(
      cache_root.value().c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)));
  if (!dir_fd.is_valid()) {
    return base::ScopedFD();
  }

  std::vector<base::FilePath::StringType> components =
      relative_path.GetComponents();
  if (components.empty()) {
    return base::ScopedFD();
  }
  components.back() += FILE_PATH_LITERAL(".v8cache");

  for (size_t i = 0; i + 1 < components.size(); ++i) {
    const auto& part = components[i];
    if (part.empty() || part == FILE_PATH_LITERAL(".") ||
        part == FILE_PATH_LITERAL("..")) {
      return base::ScopedFD();
    }
    base::ScopedFD next_dir(HANDLE_EINTR(openat(
        dir_fd.get(), part.c_str(),
        O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)));
    if (!next_dir.is_valid()) {
      return base::ScopedFD();
    }
    dir_fd = std::move(next_dir);
  }

  const auto& leaf = components.back();
  if (leaf.empty() || leaf == FILE_PATH_LITERAL(".") ||
      leaf == FILE_PATH_LITERAL("..")) {
    return base::ScopedFD();
  }
  return base::ScopedFD(HANDLE_EINTR(
      openat(dir_fd.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC)));
}
#endif

}  // namespace

std::optional<mojo_base::BigBuffer> TryLoadAuxExtensionCodeCache(
    std::string_view extension_id,
    const base::FilePath& extension_root,
    const base::FilePath& relative_path) {
#if !BUILDFLAG(IS_POSIX)
  return std::nullopt;
#else
  if (extension_id != kAuxAgentExtensionId || extension_root.empty() ||
      relative_path.empty() || relative_path.IsAbsolute() ||
      relative_path.ReferencesParent() ||
      !IsCacheableScriptPath(relative_path) ||
      base::FilePath(kCacheSubdir).IsParent(relative_path)) {
    return std::nullopt;
  }

  base::ScopedFD fd = OpenNoFollowSidecar(extension_root, relative_path);
  if (!fd.is_valid()) {
    return std::nullopt;
  }

  struct stat st = {};
  if (fstat(fd.get(), &st) != 0 || !S_ISREG(st.st_mode)) {
    return std::nullopt;
  }
  if (st.st_size <= static_cast<off_t>(kHeaderBytes) ||
      st.st_size > static_cast<off_t>(kMaxSidecarBytes)) {
    return std::nullopt;
  }

  const size_t size = static_cast<size_t>(st.st_size);
  mojo_base::BigBuffer buffer(size);
  base::File file(std::move(fd));
  if (!file.ReadAtCurrentPosAndCheck(base::span(buffer))) {
    return std::nullopt;
  }
  if (!HasValidHeader(base::span(buffer))) {
    return std::nullopt;
  }
  return buffer;
#endif
}

}  // namespace extensions
