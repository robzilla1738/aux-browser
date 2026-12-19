// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_download_picture.h"

#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/ptr_util.h"
#include "components/download/public/common/download_item.h"

namespace aux {
namespace {
// A distinct string: the build merges equal constants, so a zero-valued key
// could share its address with another feature's.
const char kUserDataKey[] = "aux.download_picture";
}  // namespace

AuxDownloadPicture::AuxDownloadPicture(Stamp stamp) : stamp_(stamp) {}
AuxDownloadPicture::~AuxDownloadPicture() = default;

AuxDownloadPicture::Stamp AuxDownloadPicture::StampOf(const download::DownloadItem& item) {
  return {item.GetEndTime(), item.GetReceivedBytes()};
}

const gfx::ImageSkia* AuxDownloadPicture::Get(const download::DownloadItem& item) {
  const auto* held = static_cast<const AuxDownloadPicture*>(item.GetUserData(kUserDataKey));
  if (!held || held->picture_.isNull() || held->stamp_ != StampOf(item)) return nullptr;
  return &held->picture_;
}

void AuxDownloadPicture::Load(download::DownloadItem& item, Loader loader, Done done) {
  auto* held = static_cast<AuxDownloadPicture*>(item.GetUserData(kUserDataKey));
  if (!held || held->stamp_ != StampOf(item)) {
    // A new picture for what the download is now; an answer still on its way
    // for what it was finds nothing to land on.
    auto fresh = base::WrapUnique(new AuxDownloadPicture(StampOf(item)));
    held = fresh.get();
    item.SetUserData(kUserDataKey, std::move(fresh));
  }
  if (!held->picture_.isNull() || held->loading_) return;
  held->loading_ = true;
  std::move(loader).Run(
      base::BindOnce(&AuxDownloadPicture::Landed, held->weak_factory_.GetWeakPtr(), std::move(done)));
}

void AuxDownloadPicture::Drop(download::DownloadItem& item) {
  item.RemoveUserData(kUserDataKey);
}

void AuxDownloadPicture::Landed(Done done, gfx::ImageSkia picture) {
  loading_ = false;
  picture_ = std::move(picture);
  std::move(done).Run(picture_);
}

}  // namespace aux
