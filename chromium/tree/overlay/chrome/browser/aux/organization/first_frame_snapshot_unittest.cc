// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/first_frame_snapshot.h"

#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "build/build_config.h"
#include "testing/gtest/include/gtest/gtest.h"

#if BUILDFLAG(IS_POSIX)
#include <sys/stat.h>
#endif

namespace aux::organization {
namespace {

constexpr char kTestGeneration[] = "epoch-gen-1";

Snapshot MakeSampleSnapshot() {
  Snapshot s;
  s.profile_id = "profile-main-1";
  s.revision = 42;
  s.bookmarks_collapsed = true;
  s.pins_collapsed = false;

  Space sp;
  sp.id = "space-1";
  sp.name = "Personal";
  sp.icon = "sparkles";
  sp.order = 0;
  s.spaces.emplace(sp.id, sp);

  Entry folder;
  folder.id = "folder-1";
  folder.kind = EntryKind::kFolder;
  folder.space_id = "space-1";
  folder.title = "Docs";
  folder.order = 0;
  folder.collapsed = true;
  folder.title_mode = TitleMode::kManual;
  s.entries.emplace(folder.id, folder);

  Entry tab;
  tab.id = "tab-1";
  tab.kind = EntryKind::kTab;
  tab.space_id = "space-1";
  tab.parent_id = "folder-1";
  tab.title = "Aux Spec";
  tab.launch_url = "https://example.com/spec";
  tab.current_url = "https://example.com/spec#top";
  tab.order = 0;
  tab.title_mode = TitleMode::kAutomatic;
  s.entries.emplace(tab.id, tab);

  Entry archived;
  archived.id = "tab-archived";
  archived.kind = EntryKind::kTab;
  archived.space_id = "space-1";
  archived.title = "Closed Tab";
  archived.current_url = "https://example.com/closed";
  archived.archived = true;
  s.entries.emplace(archived.id, archived);

  return s;
}

TEST(FirstFrameSnapshotTest, RoundTripExcludesArchivedAndPreservesGeometry) {
  base::ScopedTempDir dir;
  ASSERT_TRUE(dir.CreateUniqueTempDir());
  const base::FilePath path = FirstFrameSnapshotPath(dir.GetPath());

  const Snapshot original = MakeSampleSnapshot();
  const FirstFrameGeometry geom{"space-1", 100, 120, 1440, 900, 260, 2};
  ASSERT_TRUE(SaveFirstFrameSnapshot(path, original, kTestGeneration, geom));

  auto loaded = LoadFirstFrameSnapshot(path, "profile-main-1", kTestGeneration);
  ASSERT_TRUE(loaded.has_value());
  EXPECT_EQ(loaded->generation, kTestGeneration);
  EXPECT_EQ(loaded->geometry, geom);
  EXPECT_EQ(loaded->snapshot.profile_id, "profile-main-1");
  EXPECT_EQ(loaded->snapshot.revision, 42u);
  EXPECT_TRUE(loaded->snapshot.bookmarks_collapsed);
  EXPECT_FALSE(loaded->snapshot.pins_collapsed);
  ASSERT_EQ(loaded->snapshot.spaces.size(), 1u);
  EXPECT_EQ(loaded->snapshot.spaces.at("space-1").name, "Personal");
  // Archived rows are stripped; live folder and tab survive intact.
  ASSERT_EQ(loaded->snapshot.entries.size(), 2u);
  EXPECT_FALSE(loaded->snapshot.entries.contains("tab-archived"));
  EXPECT_EQ(loaded->snapshot.entries.at("folder-1").collapsed, true);
  EXPECT_EQ(loaded->snapshot.entries.at("tab-1").current_url,
            "https://example.com/spec#top");

  RemoveFirstFrameSnapshot(path);
  EXPECT_FALSE(
      LoadFirstFrameSnapshot(path, "profile-main-1", kTestGeneration)
          .has_value());
}

TEST(FirstFrameSnapshotTest,
     RejectsCorruptionGenerationMismatchSymlinksAndSpecialFiles) {
  const Snapshot original = MakeSampleSnapshot();
  const FirstFrameGeometry geom{"space-1", 0, 0, 1200, 800, 240, 1};
  auto bytes = SerializeFirstFrameSnapshot(original, kTestGeneration, geom);
  ASSERT_TRUE(bytes.has_value());

  // Wrong profile ID or wrong cookie-binding generation.
  EXPECT_FALSE(
      DeserializeFirstFrameSnapshot(*bytes, "other-profile", kTestGeneration)
          .has_value());
  EXPECT_FALSE(
      DeserializeFirstFrameSnapshot(*bytes, "profile-main-1", "epoch-gen-2")
          .has_value());
  EXPECT_FALSE(
      DeserializeFirstFrameSnapshot(*bytes, "profile-main-1", "").has_value());

  // Single bit flip in payload fails SHA-256 verification.
  auto corrupted = *bytes;
  corrupted.back() ^= 0x01;
  EXPECT_FALSE(
      DeserializeFirstFrameSnapshot(corrupted, "profile-main-1", kTestGeneration)
          .has_value());

  // Truncated payload fails cleanly.
  auto truncated = *bytes;
  truncated.resize(truncated.size() - 5);
  EXPECT_FALSE(
      DeserializeFirstFrameSnapshot(truncated, "profile-main-1", kTestGeneration)
          .has_value());

  // Bad magic fails cleanly.
  auto bad_magic = *bytes;
  bad_magic[0] = 'X';
  EXPECT_FALSE(
      DeserializeFirstFrameSnapshot(bad_magic, "profile-main-1", kTestGeneration)
          .has_value());

  // Symlink target, symlink parent dir, and FIFO are refused cleanly.
  base::ScopedTempDir dir;
  ASSERT_TRUE(dir.CreateUniqueTempDir());
  const base::FilePath real_dir = dir.GetPath().AppendASCII("real_dir");
  ASSERT_TRUE(base::CreateDirectory(real_dir));
  const base::FilePath real_file = real_dir.AppendASCII("real.bin");
  ASSERT_TRUE(
      SaveFirstFrameSnapshot(real_file, original, kTestGeneration, geom));

  const base::FilePath link_file = real_dir.AppendASCII("link.bin");
  ASSERT_TRUE(base::CreateSymbolicLink(real_file, link_file));
  EXPECT_FALSE(
      LoadFirstFrameSnapshot(link_file, "profile-main-1", kTestGeneration)
          .has_value());
  EXPECT_FALSE(
      SaveFirstFrameSnapshot(link_file, original, kTestGeneration, geom));

  const base::FilePath link_dir = dir.GetPath().AppendASCII("link_dir");
  ASSERT_TRUE(base::CreateSymbolicLink(real_dir, link_dir));
  const base::FilePath via_link_dir = link_dir.AppendASCII("real.bin");
  EXPECT_FALSE(
      LoadFirstFrameSnapshot(via_link_dir, "profile-main-1", kTestGeneration)
          .has_value());
  EXPECT_FALSE(
      SaveFirstFrameSnapshot(via_link_dir, original, kTestGeneration, geom));

#if BUILDFLAG(IS_POSIX)
  const base::FilePath fifo_file = real_dir.AppendASCII("fifo.bin");
  ASSERT_EQ(mkfifo(fifo_file.value().c_str(), 0600), 0);
  EXPECT_FALSE(
      LoadFirstFrameSnapshot(fifo_file, "profile-main-1", kTestGeneration)
          .has_value());
  EXPECT_FALSE(
      SaveFirstFrameSnapshot(fifo_file, original, kTestGeneration, geom));
#endif
}

}  // namespace
}  // namespace aux::organization
