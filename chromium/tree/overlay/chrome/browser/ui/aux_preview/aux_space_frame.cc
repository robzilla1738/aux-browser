// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_space_frame.h"

#include <algorithm>

namespace aux::preview {

std::optional<size_t> PickSpaceFrame(const std::vector<SpaceFrame>& frames,
                                     std::string_view group,
                                     std::string_view space) {
  if (frames.empty()) return std::nullopt;
  const auto shows = [&](const SpaceFrame& frame) {
    return frame.group == group && frame.space == space;
  };
  const auto source = std::ranges::find(frames, true, &SpaceFrame::source);
  if (source != frames.end() && shows(*source)) return source - frames.begin();
  const auto showing = std::ranges::find_if(frames, shows);
  if (showing != frames.end()) return showing - frames.begin();
  return source != frames.end() ? source - frames.begin() : 0;
}

std::optional<size_t> NamedSpaceFrame(const std::vector<SpaceFrame>& frames) {
  const auto source = std::ranges::find_if(frames, [](const SpaceFrame& frame) {
    return frame.source && !frame.space.empty();
  });
  if (source != frames.end()) return source - frames.begin();
  const auto last = std::ranges::find_if(
      frames, [](const SpaceFrame& frame) { return !frame.space.empty(); });
  if (last != frames.end()) return last - frames.begin();
  return std::nullopt;
}

}  // namespace aux::preview
