// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_DRAG_IMAGE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_DRAG_IMAGE_H_

#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/native_ui_types.h"

namespace base {
class FilePath;
}  // namespace base

namespace aux {

// What follows the pointer while a file is dragged out of Aux, as from
// Finder: `picture` (Quick Look's picture of the contents) when there is one,
// else Finder's icon for the file, drawn for `view`'s light or dark look. Both
// fit Finder's 64-point icon, in standard and Retina pixels. Never empty:
// macOS draws nothing under the pointer for a file dragged without an image.
gfx::ImageSkia AuxFileDragImage(const base::FilePath& path, const gfx::ImageSkia& picture, gfx::NativeView view);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_DRAG_IMAGE_H_
