// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PREVIEW_AUX_SPACE_FRAME_H_
#define CHROME_BROWSER_UI_AUX_PREVIEW_AUX_SPACE_FRAME_H_

#include <cstddef>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace aux::preview {

// A main window on screen (not one put away behind another Space's): the
// data group it is in, the Space it shows, and whether Little Aux came from it.
struct SpaceFrame {
  std::string group;
  std::string space;
  bool source = false;
};

// The window a Space chosen in Little Aux opens in, as an index into `frames`
// (the one used last first): a window already showing the Space (the one
// Little Aux came from, if it does), else the one Little Aux came from, else
// the one used last. That window then switches to the Space as the sidebar's
// switcher does, swapping in the Space's own window when it is in another data
// group. None when no window is on screen.
std::optional<size_t> PickSpaceFrame(const std::vector<SpaceFrame>& frames,
                                     std::string_view group,
                                     std::string_view space);

// The window whose Space "Open in <Space>" (and ⌘O) names and opens into: the
// one Little Aux came from, else the one used last, among those showing a
// Space. A put-away window is never in `frames`, so its Space is never named.
// None when no window on screen shows a Space.
std::optional<size_t> NamedSpaceFrame(const std::vector<SpaceFrame>& frames);

}  // namespace aux::preview

#endif  // CHROME_BROWSER_UI_AUX_PREVIEW_AUX_SPACE_FRAME_H_
