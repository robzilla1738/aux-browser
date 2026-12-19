// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_downloads_shelf_model.h"

#include <memory>
#include <string>
#include <vector>

#include "base/files/file_path.h"
#include "base/time/time.h"
#include "components/download/public/common/mock_download_item.h"
#include "testing/gmock/include/gmock/gmock.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace aux {
namespace {

using ::testing::NiceMock;
using ::testing::Return;
using ::testing::ReturnRefOfCopy;

std::unique_ptr<NiceMock<download::MockDownloadItem>> MakeItem(
    const std::string& guid,
    download::DownloadItem::DownloadState state,
    const std::string& target_path,
    base::Time start_time,
    base::Time end_time = base::Time(),
    const std::string& url = "https://example.com/file.bin") {
  auto item = std::make_unique<NiceMock<download::MockDownloadItem>>();
  const base::FilePath path(target_path);
  ON_CALL(*item, GetGuid()).WillByDefault(ReturnRefOfCopy(guid));
  ON_CALL(*item, GetState()).WillByDefault(Return(state));
  ON_CALL(*item, GetTargetFilePath()).WillByDefault(ReturnRefOfCopy(path));
  ON_CALL(*item, GetFileNameToReportUser())
      .WillByDefault(Return(path.BaseName()));
  ON_CALL(*item, GetSuggestedFilename()).WillByDefault(Return(std::string()));
  ON_CALL(*item, GetForcedFilePath()).WillByDefault(ReturnRefOfCopy(base::FilePath()));
  ON_CALL(*item, GetURL()).WillByDefault(ReturnRefOfCopy(GURL(url)));
  ON_CALL(*item, GetStartTime()).WillByDefault(Return(start_time));
  ON_CALL(*item, GetEndTime()).WillByDefault(Return(end_time));
  ON_CALL(*item, IsTemporary()).WillByDefault(Return(false));
  ON_CALL(*item, IsTransient()).WillByDefault(Return(false));
  ON_CALL(*item, GetFileExternallyRemoved()).WillByDefault(Return(false));
  return item;
}

TEST(AuxDownloadsShelfModelTest, FiltersTransientTemporaryCancelledAndRemoved) {
  const base::Time now = base::Time::Now();
  auto good = MakeItem("good", download::DownloadItem::COMPLETE,
                       "/Users/fixture/Downloads/report.pdf", now);
  auto temp = MakeItem("temp", download::DownloadItem::COMPLETE,
                       "/Users/fixture/Downloads/temp.pdf", now);
  ON_CALL(*temp, IsTemporary()).WillByDefault(Return(true));
  auto transient = MakeItem("transient", download::DownloadItem::COMPLETE,
                            "/Users/fixture/Downloads/transient.pdf", now);
  ON_CALL(*transient, IsTransient()).WillByDefault(Return(true));
  auto removed = MakeItem("removed", download::DownloadItem::COMPLETE,
                          "/Users/fixture/Downloads/removed.pdf", now);
  ON_CALL(*removed, GetFileExternallyRemoved()).WillByDefault(Return(true));
  auto cancelled = MakeItem("cancelled", download::DownloadItem::CANCELLED,
                            "/Users/fixture/Downloads/cancelled.pdf", now);
  auto empty_complete =
      MakeItem("empty-complete", download::DownloadItem::COMPLETE, "", now);

  std::vector<download::DownloadItem*> primary = {
      good.get(), temp.get(), transient.get(), removed.get(), cancelled.get(),
      empty_complete.get()};
  const auto selected = SelectRecentDownloads(primary, {}, 12);
  ASSERT_EQ(selected.size(), 1u);
  EXPECT_EQ(selected[0]->GetGuid(), "good");
}

TEST(AuxDownloadsShelfModelTest, KeepsActiveDownloadBeforeTargetPathResolves) {
  const base::Time now = base::Time::Now();
  auto starting = MakeItem("starting", download::DownloadItem::IN_PROGRESS, "",
                           now, base::Time(), "https://cdn.example.com/app.dmg");
  ON_CALL(*starting, GetFileNameToReportUser())
      .WillByDefault(Return(base::FilePath()));

  EXPECT_TRUE(IsDownloadEligibleForShelf(*starting));
  EXPECT_EQ(DownloadDisplayName(*starting, u"download"), u"app.dmg");
  EXPECT_EQ(DownloadKindPath(*starting), base::FilePath("app.dmg"));

  // Suggested filename beats URL filename when present.
  ON_CALL(*starting, GetSuggestedFilename())
      .WillByDefault(Return(std::string("Aux-780.dmg")));
  EXPECT_EQ(DownloadDisplayName(*starting, u"download"), u"Aux-780.dmg");
  EXPECT_EQ(DownloadKindPath(*starting), base::FilePath("Aux-780.dmg"));

  // Host fallback when URL has no filename; default filename for blob/data.
  auto host_only = MakeItem("host", download::DownloadItem::IN_PROGRESS, "",
                            now, base::Time(), "https://downloads.example.com/");
  ON_CALL(*host_only, GetFileNameToReportUser())
      .WillByDefault(Return(base::FilePath()));
  EXPECT_EQ(DownloadDisplayName(*host_only, u"download"),
            u"downloads.example.com");

  auto nameless = MakeItem("nameless", download::DownloadItem::IN_PROGRESS, "",
                           now, base::Time(), "blob:null/123");
  ON_CALL(*nameless, GetFileNameToReportUser())
      .WillByDefault(Return(base::FilePath()));
  EXPECT_EQ(DownloadDisplayName(*nameless, u"download"), u"download");
}

TEST(AuxDownloadsShelfModelTest, ActiveDownloadsSortAheadOfNewerCompleted) {
  const base::Time now = base::Time::Now();
  auto resumed_old = MakeItem("resumed", download::DownloadItem::IN_PROGRESS,
                              "/Users/fixture/Downloads/big.iso",
                              now - base::Hours(3));
  auto newer_active = MakeItem("active2", download::DownloadItem::IN_PROGRESS,
                               "/Users/fixture/Downloads/video.mp4",
                               now - base::Minutes(1));
  auto c1 = MakeItem("c1", download::DownloadItem::COMPLETE,
                     "/Users/fixture/Downloads/1.pdf", now - base::Seconds(10));
  auto c2 = MakeItem("c2", download::DownloadItem::COMPLETE,
                     "/Users/fixture/Downloads/2.pdf", now - base::Seconds(20));
  auto c3 = MakeItem("c3", download::DownloadItem::COMPLETE,
                     "/Users/fixture/Downloads/3.pdf", now - base::Seconds(30));
  auto c4 = MakeItem("c4", download::DownloadItem::COMPLETE,
                     "/Users/fixture/Downloads/4.pdf", now - base::Seconds(40));

  std::vector<download::DownloadItem*> primary = {
      c4.get(), c1.get(), resumed_old.get(), c2.get(), newer_active.get(),
      c3.get()};
  const auto peek = SelectRecentDownloads(primary, {}, 4);
  ASSERT_EQ(peek.size(), 4u);
  EXPECT_EQ(peek[0]->GetGuid(), "active2");
  EXPECT_EQ(peek[1]->GetGuid(), "resumed");
  EXPECT_EQ(peek[2]->GetGuid(), "c1");
  EXPECT_EQ(peek[3]->GetGuid(), "c2");
}

TEST(AuxDownloadsShelfModelTest, FreezesRowOrderWhileOpenAndInsertsNewAtTop) {
  const base::Time now = base::Time::Now();
  auto resumed_old = MakeItem("resumed", download::DownloadItem::IN_PROGRESS,
                              "/Users/fixture/Downloads/big.iso",
                              now - base::Hours(3));
  auto c1 = MakeItem("c1", download::DownloadItem::COMPLETE,
                     "/Users/fixture/Downloads/1.pdf", now - base::Seconds(10));
  auto c2 = MakeItem("c2", download::DownloadItem::COMPLETE,
                     "/Users/fixture/Downloads/2.pdf", now - base::Seconds(20));
  auto c3 = MakeItem("c3", download::DownloadItem::COMPLETE,
                     "/Users/fixture/Downloads/3.pdf", now - base::Seconds(30));

  std::vector<download::DownloadItem*> primary = {
      resumed_old.get(), c1.get(), c2.get(), c3.get()};
  const auto opened = SelectRecentDownloads(primary, {}, 3);
  ASSERT_EQ(opened.size(), 3u);
  const std::vector<std::string> pinned = {
      opened[0]->GetGuid(), opened[1]->GetGuid(), opened[2]->GetGuid()};
  EXPECT_EQ(pinned, (std::vector<std::string>{"resumed", "c1", "c2"}));

  // Resumed older download completes while popover stays open: must NOT jump!
  ON_CALL(*resumed_old, GetState())
      .WillByDefault(Return(download::DownloadItem::COMPLETE));
  const auto while_open = SelectRecentDownloads(primary, {}, 3, pinned);
  ASSERT_EQ(while_open.size(), 3u);
  EXPECT_EQ(while_open[0]->GetGuid(), "resumed");
  EXPECT_EQ(while_open[1]->GetGuid(), "c1");
  EXPECT_EQ(while_open[2]->GetGuid(), "c2");

  // A brand-new download inserts at the top without reshuffling existing rows.
  auto brand_new = MakeItem("new-dl", download::DownloadItem::IN_PROGRESS,
                            "/Users/fixture/Downloads/fresh.zip", now);
  primary.push_back(brand_new.get());
  const auto with_new = SelectRecentDownloads(primary, {}, 3, pinned);
  ASSERT_EQ(with_new.size(), 3u);
  EXPECT_EQ(with_new[0]->GetGuid(), "new-dl");
  EXPECT_EQ(with_new[1]->GetGuid(), "resumed");
  EXPECT_EQ(with_new[2]->GetGuid(), "c1");

  // Removing a pinned item backfills cleanly at the bottom.
  ON_CALL(*c1, GetFileExternallyRemoved()).WillByDefault(Return(true));
  primary.pop_back();  // remove brand_new for clean backfill check
  const auto backfilled = SelectRecentDownloads(primary, {}, 3, pinned);
  ASSERT_EQ(backfilled.size(), 3u);
  EXPECT_EQ(backfilled[0]->GetGuid(), "resumed");
  EXPECT_EQ(backfilled[1]->GetGuid(), "c2");
  EXPECT_EQ(backfilled[2]->GetGuid(), "c3");

  // Re-opening fresh (no pinned order) puts newer completed items first again.
  ON_CALL(*c1, GetFileExternallyRemoved()).WillByDefault(Return(false));
  const auto reopened = SelectRecentDownloads(primary, {}, 3);
  ASSERT_EQ(reopened.size(), 3u);
  EXPECT_EQ(reopened[0]->GetGuid(), "c1");
  EXPECT_EQ(reopened[1]->GetGuid(), "c2");
  EXPECT_EQ(reopened[2]->GetGuid(), "c3");
}

TEST(AuxDownloadsShelfModelTest, MergesAndDeduplicatesOtrAndOriginalManagers) {
  const base::Time now = base::Time::Now();
  auto otr_item = MakeItem("otr-1", download::DownloadItem::COMPLETE,
                           "/Users/fixture/Downloads/secret.pdf", now);
  auto dup_primary = MakeItem("shared-guid", download::DownloadItem::COMPLETE,
                              "/Users/fixture/Downloads/primary.pdf",
                              now - base::Minutes(1));
  auto dup_fallback = MakeItem("shared-guid", download::DownloadItem::COMPLETE,
                               "/Users/fixture/Downloads/fallback.pdf",
                               now - base::Minutes(1));
  auto history_item = MakeItem("hist-1", download::DownloadItem::COMPLETE,
                               "/Users/fixture/Downloads/older.zip",
                               now - base::Minutes(5));

  std::vector<download::DownloadItem*> primary = {otr_item.get(),
                                                  dup_primary.get()};
  std::vector<download::DownloadItem*> fallback = {dup_fallback.get(),
                                                   history_item.get()};
  const auto merged = SelectRecentDownloads(primary, fallback, 12);
  ASSERT_EQ(merged.size(), 3u);
  EXPECT_EQ(merged[0], otr_item.get());
  EXPECT_EQ(merged[1], dup_primary.get());
  EXPECT_EQ(merged[2], history_item.get());
}

TEST(AuxDownloadsShelfModelTest, PlaceholderAndBulkReplayPolicy) {
  // Cold open with empty list while history query is in flight shows calm
  // placeholder instead of claiming "Files you download appear here".
  EXPECT_TRUE(ShouldShowDownloadHistoryPlaceholder(/*has_items=*/false,
                                                   /*history_pending=*/true));
  EXPECT_FALSE(ShouldShowDownloadHistoryPlaceholder(/*has_items=*/true,
                                                    /*history_pending=*/true));
  EXPECT_FALSE(ShouldShowDownloadHistoryPlaceholder(/*has_items=*/false,
                                                    /*history_pending=*/false));

  // Bulk history replay before OnManagerInitialized skips per-item relists,
  // while a live IN_PROGRESS download always relists immediately.
  EXPECT_FALSE(ShouldRelistOnDownloadCreated(
      /*manager_initialized=*/false, download::DownloadItem::COMPLETE));
  EXPECT_FALSE(ShouldRelistOnDownloadCreated(
      /*manager_initialized=*/false, download::DownloadItem::INTERRUPTED));
  EXPECT_TRUE(ShouldRelistOnDownloadCreated(
      /*manager_initialized=*/false, download::DownloadItem::IN_PROGRESS));
  EXPECT_TRUE(ShouldRelistOnDownloadCreated(
      /*manager_initialized=*/true, download::DownloadItem::COMPLETE));
}

}  // namespace
}  // namespace aux
