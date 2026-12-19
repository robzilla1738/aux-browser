// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_downloads_shelf.h"

#import <AppKit/AppKit.h>
#import <QuickLookThumbnailing/QuickLookThumbnailing.h>

#include <algorithm>
#include <memory>
#include <utility>

#include "base/apple/foundation_util.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/ui/views/frame/aux_download_drag_image.h"
#include "skia/ext/image_operations.h"
#include "skia/ext/skia_utils_mac.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/geometry/size_conversions.h"
#include "ui/gfx/image/image_skia_operations.h"
#include "ui/gfx/image/image_skia_util_mac.h"

namespace aux {
namespace {
// Finder's icon size in its icon view, which its drags carry.
constexpr int kDragImageSize = 64;
}  // namespace

void LoadAuxDownloadThumbnail(const base::FilePath& path, int size,
                              base::OnceCallback<void(gfx::ImageSkia)> done) {
  constexpr CGFloat kScale = 2.0;
  NSURL* url = [NSURL fileURLWithPath:base::SysUTF8ToNSString(path.value())];
  // Only a picture of the contents: where Quick Look has nothing but Finder's
  // icon, the row draws its own tile. The box is twice the square so a wide
  // picture still covers the square once its middle is cut out.
  QLThumbnailGenerationRequest* request = [[QLThumbnailGenerationRequest alloc]
        initWithFileAtURL:url
                     size:CGSizeMake(2 * size, 2 * size)
                    scale:kScale
      representationTypes:QLThumbnailGenerationRequestRepresentationTypeThumbnail];
  // Quick Look answers on its own queue; the picture comes back here. The
  // block holds only the callback, never the caller's path: a row of the
  // downloads card may be gone by the time Quick Look answers.
  auto runner = base::SequencedTaskRunner::GetCurrentDefault();
  auto* callback = new base::OnceCallback<void(gfx::ImageSkia)>(std::move(done));
  [QLThumbnailGenerator.sharedGenerator
      generateBestRepresentationForRequest:request
                         completionHandler:^(QLThumbnailRepresentation* thumbnail,
                                             NSError* error) {
                           gfx::ImageSkia image;
                           if (thumbnail.type == QLThumbnailRepresentationTypeThumbnail &&
                               thumbnail.CGImage) {
                             image = gfx::ImageSkia::CreateFromBitmap(
                                 skia::CGImageToSkBitmap(thumbnail.CGImage), kScale);
                             image.MakeThreadSafe();
                           }
                           runner->PostTask(
                               FROM_HERE,
                               base::BindOnce(
                                   [](std::unique_ptr<base::OnceCallback<void(gfx::ImageSkia)>> done,
                                      gfx::ImageSkia image) { std::move(*done).Run(image); },
                                   base::WrapUnique(callback), std::move(image)));
                         }];
}

gfx::ImageSkia AuxFileDragImage(const base::FilePath& path, const gfx::ImageSkia& picture, gfx::NativeView view) {
  if (!picture.isNull() && !picture.size().IsEmpty()) {
    // The whole picture, its longer side Finder's icon size; each scale's
    // pixels are made from Quick Look's Retina ones.
    const float scale = static_cast<float>(kDragImageSize) / std::max(picture.width(), picture.height());
    gfx::Size fitted = gfx::ScaleToRoundedSize(picture.size(), scale);
    fitted.SetToMax(gfx::Size(1, 1));
    return gfx::ImageSkiaOperations::CreateResizedImage(picture, skia::ImageOperations::RESIZE_BEST, fitted);
  }
  // Finder's own icon for the file (a folder's, an app's, a document's), in
  // the window's appearance: macOS 26 draws some icons differently in dark.
  NSImage* icon = [NSWorkspace.sharedWorkspace iconForFile:base::apple::FilePathToNSString(path)];
  NSAppearance* appearance = view ? view.GetNativeNSView().effectiveAppearance : nil;
  if (!appearance) appearance = NSApp.effectiveAppearance;
  if (!appearance) {
    return gfx::ImageSkiaFromResizedNSImage(icon, NSMakeSize(kDragImageSize, kDragImageSize));
  }
  __block gfx::ImageSkia image;
  [appearance performAsCurrentDrawingAppearance:^{
    image = gfx::ImageSkiaFromResizedNSImage(icon, NSMakeSize(kDragImageSize, kDragImageSize));
  }];
  return image;
}

}  // namespace aux
