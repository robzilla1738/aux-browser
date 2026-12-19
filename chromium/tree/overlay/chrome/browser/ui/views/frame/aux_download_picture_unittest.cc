// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_download_picture.h"

#include <memory>
#include <optional>
#include <utility>

#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "components/download/public/common/mock_download_item.h"
#include "testing/gmock/include/gmock/gmock.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkBitmap.h"

namespace aux {
namespace {

using ::testing::NiceMock;
using ::testing::Return;
using ::testing::ReturnRefOfCopy;

constexpr char kPath[] = "/Users/fixture/Downloads/report.pdf";

gfx::ImageSkia Picture(int width) {
  SkBitmap bitmap;
  bitmap.allocN32Pixels(width, width);
  bitmap.eraseColor(SK_ColorBLUE);
  return gfx::ImageSkia::CreateFrom1xBitmap(bitmap);
}

// A finished download saved at kPath.
std::unique_ptr<NiceMock<download::MockDownloadItem>> Download(const std::string& guid, base::Time end,
                                                                int64_t bytes) {
  auto item = std::make_unique<NiceMock<download::MockDownloadItem>>();
  ON_CALL(*item, GetGuid()).WillByDefault(ReturnRefOfCopy(guid));
  ON_CALL(*item, GetTargetFilePath()).WillByDefault(ReturnRefOfCopy(base::FilePath(kPath)));
  ON_CALL(*item, GetEndTime()).WillByDefault(Return(end));
  ON_CALL(*item, GetReceivedBytes()).WillByDefault(Return(bytes));
  return item;
}

// Quick Look, held until the test answers for it.
struct PendingLoad {
  AuxDownloadPicture::Loader Loader() {
    return base::BindOnce([](PendingLoad* load, base::OnceCallback<void(gfx::ImageSkia)> answer) {
      ++load->asked;
      load->answer = std::move(answer);
    }, base::Unretained(this));
  }
  int asked = 0;
  base::OnceCallback<void(gfx::ImageSkia)> answer;
};

TEST(AuxDownloadPictureTest, AnotherDownloadAtTheSamePathHasNoPicture) {
  const base::Time end = base::Time::Now();
  auto first = Download("first", end, 100);
  PendingLoad load;
  std::optional<int> landed;
  AuxDownloadPicture::Load(*first, load.Loader(), base::BindOnce([](std::optional<int>* landed,
                                                                    const gfx::ImageSkia& image) {
    *landed = image.width();
  }, &landed));
  std::move(load.answer).Run(Picture(40));
  ASSERT_EQ(landed, 40);
  ASSERT_TRUE(AuxDownloadPicture::Get(*first));

  // The earlier file was replaced by a new download saved under its name.
  auto second = Download("second", end + base::Seconds(5), 100);
  EXPECT_FALSE(AuxDownloadPicture::Get(*second));
  PendingLoad second_load;
  AuxDownloadPicture::Load(*second, second_load.Loader(), base::DoNothing());
  EXPECT_EQ(second_load.asked, 1);
}

TEST(AuxDownloadPictureTest, AskedOnceWhileOnItsWayAndKept) {
  auto item = Download("guid", base::Time::Now(), 100);
  PendingLoad load;
  AuxDownloadPicture::Load(*item, load.Loader(), base::DoNothing());
  AuxDownloadPicture::Load(*item, load.Loader(), base::DoNothing());
  EXPECT_EQ(load.asked, 1);
  EXPECT_FALSE(AuxDownloadPicture::Get(*item));
  std::move(load.answer).Run(Picture(30));
  ASSERT_TRUE(AuxDownloadPicture::Get(*item));
  EXPECT_EQ(AuxDownloadPicture::Get(*item)->width(), 30);
  AuxDownloadPicture::Load(*item, load.Loader(), base::DoNothing());
  EXPECT_EQ(load.asked, 1);
}

TEST(AuxDownloadPictureTest, EmptyAnswerIsAskedAgain) {
  auto item = Download("guid", base::Time::Now(), 100);
  PendingLoad load;
  AuxDownloadPicture::Load(*item, load.Loader(), base::DoNothing());
  std::move(load.answer).Run(gfx::ImageSkia());
  EXPECT_FALSE(AuxDownloadPicture::Get(*item));
  AuxDownloadPicture::Load(*item, load.Loader(), base::DoNothing());
  EXPECT_EQ(load.asked, 2);
}

TEST(AuxDownloadPictureTest, ChangedEndTimeOrSizeSetsThePictureAside) {
  const base::Time end = base::Time::Now();
  auto item = Download("guid", end, 100);
  PendingLoad load;
  AuxDownloadPicture::Load(*item, load.Loader(), base::DoNothing());
  std::move(load.answer).Run(Picture(20));
  ASSERT_TRUE(AuxDownloadPicture::Get(*item));
  ON_CALL(*item, GetReceivedBytes()).WillByDefault(Return(200));
  EXPECT_FALSE(AuxDownloadPicture::Get(*item));
  ON_CALL(*item, GetReceivedBytes()).WillByDefault(Return(100));
  ON_CALL(*item, GetEndTime()).WillByDefault(Return(end + base::Minutes(1)));
  EXPECT_FALSE(AuxDownloadPicture::Get(*item));
}

TEST(AuxDownloadPictureTest, AnswerForAnOlderStampDoesNotLand) {
  const base::Time end = base::Time::Now();
  auto item = Download("guid", end, 100);
  PendingLoad old_load;
  bool landed = false;
  AuxDownloadPicture::Load(*item, old_load.Loader(), base::BindOnce([](bool* landed, const gfx::ImageSkia&) {
    *landed = true;
  }, &landed));
  ON_CALL(*item, GetEndTime()).WillByDefault(Return(end + base::Minutes(1)));
  PendingLoad load;
  AuxDownloadPicture::Load(*item, load.Loader(), base::DoNothing());
  EXPECT_EQ(load.asked, 1);
  std::move(old_load.answer).Run(Picture(10));
  EXPECT_FALSE(landed);
  EXPECT_FALSE(AuxDownloadPicture::Get(*item));
}

TEST(AuxDownloadPictureTest, GoesWithTheDownload) {
  auto item = Download("guid", base::Time::Now(), 100);
  PendingLoad load;
  bool landed = false;
  AuxDownloadPicture::Load(*item, load.Loader(), base::BindOnce([](bool* landed, const gfx::ImageSkia&) {
    *landed = true;
  }, &landed));
  // Removed from the list, or its incognito profile closed, while Quick Look
  // was still working.
  item.reset();
  std::move(load.answer).Run(Picture(10));
  EXPECT_FALSE(landed);
}

TEST(AuxDownloadPictureTest, DropLetsThePictureGo) {
  auto item = Download("guid", base::Time::Now(), 100);
  PendingLoad load;
  AuxDownloadPicture::Load(*item, load.Loader(), base::DoNothing());
  std::move(load.answer).Run(Picture(10));
  ASSERT_TRUE(AuxDownloadPicture::Get(*item));
  AuxDownloadPicture::Drop(*item);
  EXPECT_FALSE(AuxDownloadPicture::Get(*item));
}

}  // namespace
}  // namespace aux
