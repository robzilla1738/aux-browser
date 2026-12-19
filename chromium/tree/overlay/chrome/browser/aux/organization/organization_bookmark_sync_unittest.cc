// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include <memory>
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/test/bind.h"
#include "base/test/scoped_feature_list.h"
#include "base/test/task_environment.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_storage.h"
#include "components/bookmarks/common/bookmark_features.h"
#include "components/bookmarks/test/test_bookmark_client.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

TEST(OrganizationBookmarkSync, FlushesEachSnapshotBeforeItsAcknowledgement) {
  base::test::TaskEnvironment environment;
  base::test::ScopedFeatureList features;
  features.InitAndDisableFeature(bookmarks::kEncryptBookmarks);
  base::ScopedTempDir directory;
  ASSERT_TRUE(directory.CreateUniqueTempDir());
  const auto file = directory.GetPath().AppendASCII("Bookmarks");
  auto model = bookmarks::TestBookmarkClient::CreateModel();
  model->AddURL(model->bookmark_bar_node(), 0, u"First", GURL("https://first.example/"));
  bookmarks::BookmarkStorage storage(model.get(), bookmarks::BookmarkStorage::kSelectLocalOrSyncableNodes,
      nullptr, file, directory.GetPath().AppendASCII("EncryptedBookmarks"));
  int completed = 0;
  storage.FlushForSync(base::BindLambdaForTesting([&](bool saved) {
    EXPECT_TRUE(saved);
    std::string bytes;
    EXPECT_TRUE(base::ReadFileToString(file, &bytes));
    EXPECT_NE(bytes.find("first.example"), std::string::npos);
    EXPECT_EQ(bytes.find("second.example"), std::string::npos);
    ++completed;
  }));
  model->AddURL(model->bookmark_bar_node(), 1, u"Second", GURL("https://second.example/"));
  storage.FlushForSync(base::BindLambdaForTesting([&](bool saved) {
    EXPECT_TRUE(saved);
    EXPECT_EQ(completed, 1);
    std::string bytes;
    EXPECT_TRUE(base::ReadFileToString(file, &bytes));
    EXPECT_NE(bytes.find("second.example"), std::string::npos);
    ++completed;
  }));
  environment.RunUntilIdle();
  EXPECT_EQ(completed, 2);
}

TEST(OrganizationBookmarkSync, FailedDiskWriteDoesNotAcknowledge) {
  base::test::TaskEnvironment environment;
  base::test::ScopedFeatureList features;
  features.InitAndDisableFeature(bookmarks::kEncryptBookmarks);
  base::ScopedTempDir directory;
  ASSERT_TRUE(directory.CreateUniqueTempDir());
  auto model = bookmarks::TestBookmarkClient::CreateModel();
  const auto missing = directory.GetPath().AppendASCII("missing");
  bookmarks::BookmarkStorage storage(model.get(), bookmarks::BookmarkStorage::kSelectLocalOrSyncableNodes,
      nullptr, missing.AppendASCII("Bookmarks"), missing.AppendASCII("EncryptedBookmarks"));
  bool completed = false;
  storage.FlushForSync(base::BindLambdaForTesting([&](bool saved) { EXPECT_FALSE(saved); completed = true; }));
  environment.RunUntilIdle();
  EXPECT_TRUE(completed);
}

TEST(OrganizationBookmarkSync, UnloadSettlesActiveAndQueuedFlushes) {
  base::test::TaskEnvironment environment;
  base::test::ScopedFeatureList features;
  features.InitAndDisableFeature(bookmarks::kEncryptBookmarks);
  base::ScopedTempDir directory;
  ASSERT_TRUE(directory.CreateUniqueTempDir());
  auto model = bookmarks::TestBookmarkClient::CreateModel();
  auto storage = std::make_unique<bookmarks::BookmarkStorage>(model.get(),
      bookmarks::BookmarkStorage::kSelectLocalOrSyncableNodes, nullptr,
      directory.GetPath().AppendASCII("Bookmarks"), directory.GetPath().AppendASCII("EncryptedBookmarks"));
  int completed = 0;
  for (int i = 0; i < 2; ++i) storage->FlushForSync(base::BindLambdaForTesting([&](bool saved) {
    EXPECT_FALSE(saved);
    ++completed;
  }));
  storage.reset();
  environment.RunUntilIdle();
  EXPECT_EQ(completed, 2);
}
