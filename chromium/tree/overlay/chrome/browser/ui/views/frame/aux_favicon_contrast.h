// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FAVICON_CONTRAST_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FAVICON_CONTRAST_H_
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/models/image_model.h"
namespace aux {
// A one-tone glyph favicon, such as GitHub's white or black mark, drawn in
// `ink` so it reads on any sidebar theme. Favicons with color or with more
// than one tone (a black letter on a white square) are returned unchanged.
ui::ImageModel ReadableFavicon(const ui::ImageModel& favicon, SkColor ink);
}  // namespace aux
#endif
