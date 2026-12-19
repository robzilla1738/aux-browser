// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_PICTURE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_PICTURE_H_

#include <cstdint>

#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "ui/gfx/image/image_skia.h"

namespace download {
class DownloadItem;
}  // namespace download

namespace aux {

// Quick Look's picture of a finished download's file, kept on the download
// itself: it goes when the download is removed or its profile closes (an
// incognito window's pictures with it), a later download saved to the same
// path starts without one, and it is set aside if the download's end time or
// size changes.
class AuxDownloadPicture final : public base::SupportsUserData::Data {
 public:
  using Done = base::OnceCallback<void(const gfx::ImageSkia&)>;
  // Makes the picture and answers with it, empty when there is none.
  using Loader = base::OnceCallback<void(base::OnceCallback<void(gfx::ImageSkia)>)>;

  AuxDownloadPicture(const AuxDownloadPicture&) = delete;
  AuxDownloadPicture& operator=(const AuxDownloadPicture&) = delete;
  ~AuxDownloadPicture() override;

  // The download's picture, or null while it has none.
  static const gfx::ImageSkia* Get(const download::DownloadItem& item);
  // Asks `loader` for the picture unless the download has it or it is on its
  // way. `done` gets it when it lands, if the download is still there; an
  // empty answer is asked for again on the next Load.
  static void Load(download::DownloadItem& item, Loader loader, Done done);
  // Lets the picture go, as when the file has left the disk.
  static void Drop(download::DownloadItem& item);

 private:
  struct Stamp {
    base::Time end;
    int64_t bytes = 0;
    bool operator==(const Stamp&) const = default;
  };
  explicit AuxDownloadPicture(Stamp stamp);
  static Stamp StampOf(const download::DownloadItem& item);
  void Landed(Done done, gfx::ImageSkia picture);

  Stamp stamp_;
  gfx::ImageSkia picture_;
  bool loading_ = false;
  base::WeakPtrFactory<AuxDownloadPicture> weak_factory_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_PICTURE_H_
