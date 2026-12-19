// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_MINI_POPUP_AUX_SELECTION_GEOMETRY_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_MINI_POPUP_AUX_SELECTION_GEOMETRY_H_

#include <optional>

#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"

namespace extensions::screen_selection {

struct DisplayCrop {
  // ScreenCaptureKit takes a top-left rectangle relative to this display.
  gfx::Rect source;
  // Quartz paints from bottom left into the composited selection.
  gfx::Rect destination;
  gfx::Size pixels;
};

inline std::optional<DisplayCrop> CropForDisplay(const gfx::Rect& selection,
                                                 const gfx::Rect& display,
                                                 float scale) {
  const gfx::Rect part = gfx::IntersectRects(selection, display);
  if (part.IsEmpty()) {
    return std::nullopt;
  }
  return DisplayCrop{
      gfx::Rect(part.x() - display.x(), part.y() - display.y(), part.width(),
                part.height()),
      gfx::Rect(part.x() - selection.x(), selection.bottom() - part.bottom(),
                part.width(), part.height()),
      gfx::ScaleToCeiledSize(part.size(), scale)};
}

// An image and its web metadata must describe the same pixels. Never extend
// a partially covered selection into a page or across the other split pane.
inline std::optional<gfx::Rect> PageArea(const gfx::Rect& selection,
                                         const gfx::Rect& viewport,
                                         const gfx::Rect& front_window) {
  if (selection.IsEmpty() || !front_window.Contains(selection) ||
      !viewport.Contains(selection)) {
    return std::nullopt;
  }
  return selection - viewport.OffsetFromOrigin();
}

inline gfx::Rect AnchoredPopup(const gfx::Rect& selection,
                               gfx::Size size,
                               const gfx::Rect& area) {
  constexpr int kGap = 14;
  size.SetToMin(area.size());
  gfx::Rect result(selection.CenterPoint().x() - size.width() / 2,
                   selection.bottom() + kGap, size.width(), size.height());
  if (result.bottom() > area.bottom()) {
    result.set_y(selection.y() - kGap - size.height());
    if (result.y() < area.y()) {
      result.set_y(selection.CenterPoint().y() - size.height() / 2);
      if (selection.right() + kGap + size.width() <= area.right()) {
        result.set_x(selection.right() + kGap);
      } else if (selection.x() - kGap - size.width() >= area.x()) {
        result.set_x(selection.x() - kGap - size.width());
      } else {
        result.set_y(area.bottom() - size.height());
      }
    }
  }
  result.AdjustToFit(area);
  return result;
}

}  // namespace extensions::screen_selection

#endif
