// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "extensions/browser/aux_extension_code_cache.h"

#include <cstdint>
#include <string>
#include <vector>

#include "base/containers/span.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/numerics/byte_conversions.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace extensions {
namespace {

constexpr char kAuxExtId[] = "gokkffaiccpmoeodpmeamcjajcagjmkm";

std::vector<uint8_t> MakeSidecarBytes(uint32_t outer_marker,
                                      uint32_t padding,
                                      uint32_t inner_marker,
                                      uint32_t inner_tag,
                                      size_t payload_bytes) {
  std::vector<uint8_t> data(56 + payload_bytes, 0xAB);
  auto write_u32 = [&](size_t offset, uint32_t value) {
    auto encoded = base::U32ToLittleEndian(value);
    for (size_t i = 0; i < 4; ++i) {
      data[offset + i] = encoded[i];
    }
  };
  write_u32(0, outer_marker);
  write_u32(4, padding);
  write_u32(40, inner_marker);
  write_u32(44, inner_tag);
  return data;
}

TEST(AuxExtensionCodeCacheTest, LoadsValidSidecarForAuxExtensionOnly) {
  base::ScopedTempDir dir;
  ASSERT_TRUE(dir.CreateUniqueTempDir());

  const base::FilePath sidecar_dir =
      dir.GetPath().AppendASCII("aux-code-cache").AppendASCII("assets");
  ASSERT_TRUE(base::CreateDirectory(sidecar_dir));
  const std::vector<uint8_t> expected = MakeSidecarBytes(4, 0, 3, 0x12345678, 64);
  ASSERT_TRUE(base::WriteFile(sidecar_dir.AppendASCII("app.js.v8cache"), expected));

  auto loaded = TryLoadAuxExtensionCodeCache(
      kAuxExtId, dir.GetPath(),
      base::FilePath(FILE_PATH_LITERAL("assets/app.js")));
  ASSERT_TRUE(loaded.has_value());
  EXPECT_EQ(loaded->size(), expected.size());
  EXPECT_EQ(std::vector<uint8_t>(loaded->begin(), loaded->end()), expected);

  // Non-Aux extension IDs are never served sidecars.
  EXPECT_FALSE(TryLoadAuxExtensionCodeCache(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", dir.GetPath(),
      base::FilePath(FILE_PATH_LITERAL("assets/app.js"))));

  // Non-JS paths and missing sidecars return nullopt.
  EXPECT_FALSE(TryLoadAuxExtensionCodeCache(
      kAuxExtId, dir.GetPath(),
      base::FilePath(FILE_PATH_LITERAL("assets/app.css"))));
  EXPECT_FALSE(TryLoadAuxExtensionCodeCache(
      kAuxExtId, dir.GetPath(),
      base::FilePath(FILE_PATH_LITERAL("assets/missing.js"))));
}

TEST(AuxExtensionCodeCacheTest, RejectsInvalidHeadersAndEmptyPayload) {
  base::ScopedTempDir dir;
  ASSERT_TRUE(dir.CreateUniqueTempDir());
  const base::FilePath cache_dir = dir.GetPath().AppendASCII("aux-code-cache");
  ASSERT_TRUE(base::CreateDirectory(cache_dir));

  auto write_case = [&](const char* name, std::vector<uint8_t> bytes) {
    ASSERT_TRUE(
        base::WriteFile(cache_dir.AppendASCII(std::string(name) + ".v8cache"),
                        bytes));
    EXPECT_FALSE(TryLoadAuxExtensionCodeCache(
        kAuxExtId, dir.GetPath(), base::FilePath::FromASCII(name)))
        << name;
  };

  // Truncated (< 56 bytes) and exact 56 bytes (no payload).
  write_case("short.js", std::vector<uint8_t>(20, 0));
  write_case("empty.js", MakeSidecarBytes(4, 0, 3, 1, 0));
  // Bad outer marker, non-zero padding, bad inner marker, zero tag.
  write_case("bad_outer.js", MakeSidecarBytes(3, 0, 3, 1, 16));
  write_case("bad_pad.js", MakeSidecarBytes(4, 1, 3, 1, 16));
  write_case("bad_inner.js", MakeSidecarBytes(4, 0, 2, 1, 16));
  write_case("zero_tag.js", MakeSidecarBytes(4, 0, 3, 0, 16));
}

TEST(AuxExtensionCodeCacheTest, RejectsTraversalAndSymlinks) {
  base::ScopedTempDir dir;
  ASSERT_TRUE(dir.CreateUniqueTempDir());
  const base::FilePath cache_dir = dir.GetPath().AppendASCII("aux-code-cache");
  ASSERT_TRUE(base::CreateDirectory(cache_dir));

  const std::vector<uint8_t> valid = MakeSidecarBytes(4, 0, 3, 0x99, 32);
  const base::FilePath outside = dir.GetPath().AppendASCII("outside.js.v8cache");
  ASSERT_TRUE(base::WriteFile(outside, valid));

  // Traversal and absolute paths rejected.
  EXPECT_FALSE(TryLoadAuxExtensionCodeCache(
      kAuxExtId, dir.GetPath(),
      base::FilePath(FILE_PATH_LITERAL("../outside.js"))));
  EXPECT_FALSE(TryLoadAuxExtensionCodeCache(
      kAuxExtId, dir.GetPath(),
      base::FilePath(FILE_PATH_LITERAL("/etc/passwd.js"))));

  // Symlinked sidecar rejected.
  ASSERT_TRUE(base::CreateSymbolicLink(
      outside, cache_dir.AppendASCII("link.js.v8cache")));
  EXPECT_FALSE(TryLoadAuxExtensionCodeCache(
      kAuxExtId, dir.GetPath(),
      base::FilePath(FILE_PATH_LITERAL("link.js"))));

  // Symlinked subdirectory inside aux-code-cache rejected.
  base::ScopedTempDir external_dir;
  ASSERT_TRUE(external_dir.CreateUniqueTempDir());
  ASSERT_TRUE(base::WriteFile(external_dir.GetPath().AppendASCII("mod.mjs.v8cache"),
                              valid));
  ASSERT_TRUE(base::CreateSymbolicLink(
      external_dir.GetPath(), cache_dir.AppendASCII("linked_sub")));
  EXPECT_FALSE(TryLoadAuxExtensionCodeCache(
      kAuxExtId, dir.GetPath(),
      base::FilePath(FILE_PATH_LITERAL("linked_sub/mod.mjs"))));
}

}  // namespace
}  // namespace extensions
