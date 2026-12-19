// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DEVTOOLS_LAYOUT_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DEVTOOLS_LAYOUT_H_

#include "chrome/browser/devtools/devtools_contents_resizing_strategy.h"

namespace aux {

// AdvancedApp.ts stacks the inspector below the page when the two minimum
// widths cannot fit. Applying the saved side here would reserve another
// 250 DIP horizontally and collapse the inspected page to zero width.
inline void LayoutDockedDevTools(
    const DevToolsContentsResizingStrategy& strategy,
    const gfx::Rect& bounds,
    gfx::Rect* tools,
    gfx::Rect* page) {
  using devtools::DockSide;
  const auto side = strategy.dock_side();
  if ((side == DockSide::kRight || side == DockSide::kLeft) &&
      bounds.width() < 150 + 250) {
    ApplyDevToolsContentsResizingStrategy(
        DevToolsContentsResizingStrategy(DockSide::kBottom, strategy.bounds()),
        bounds, tools, page);
    return;
  }
  ApplyDevToolsContentsResizingStrategy(strategy, bounds, tools, page);
}

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DEVTOOLS_LAYOUT_H_
