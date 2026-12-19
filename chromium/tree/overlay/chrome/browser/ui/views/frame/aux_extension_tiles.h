// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_EXTENSION_TILES_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_EXTENSION_TILES_H_

#include <algorithm>
#include <cstddef>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

// The order of the extension tiles in the site panel, which is Chromium's own
// extensions order (ToolbarActionsModel): the pinned extensions in the order
// they were pinned and arranged, then the rest by name. Only the pinned part
// has an order to keep, so a tile dropped among the pinned (or just after
// them) is pinned there, and one dropped among the rest is unpinned and takes
// its place by name.
namespace aux::extension_tiles {

using Ids = std::vector<std::string>;

// The tiles as shown: `pinned` in its order, then the others of `by_name`.
inline Ids Order(const Ids& pinned, const Ids& by_name) {
  Ids order;
  for (const auto& id : pinned)
    if (std::ranges::find(by_name, id) != by_name.end()) order.push_back(id);
  for (const auto& id : by_name)
    if (std::ranges::find(pinned, id) == pinned.end()) order.push_back(id);
  return order;
}

// What dropping `dragged` at `slot` (its index in the shown order once it is
// there) makes of the pinned list.
inline Ids PinnedAfterDrop(const Ids& pinned, const std::string& dragged, size_t slot) {
  Ids result = pinned;
  std::erase(result, dragged);
  if (slot <= result.size())
    result.insert(result.begin() + static_cast<std::ptrdiff_t>(slot), dragged);
  return result;
}

// The slot of a grid of `columns` square tiles, `tile` wide with `gap` between
// them, that holds `x`, `y` (relative to the grid), clamped to `count` tiles.
inline size_t SlotAt(int x, int y, int columns, int tile, int gap, size_t count) {
  if (count == 0) return 0;
  const int pitch = tile + gap;
  // Halfway across a gap counts as the next tile, so the line between two
  // slots runs down the middle of the gap.
  const int column = std::clamp((x + gap / 2) / pitch, 0, columns - 1);
  const int row = std::max(0, (y + gap / 2) / pitch);
  return std::min(static_cast<size_t>(row) * columns + column, count - 1);
}

struct PinnedStripLayout {
  size_t visible_count = 0;
  size_t overflow_count = 0;

  bool operator==(const PinnedStripLayout&) const = default;
};

// Pure width math for a horizontal strip of square pinned extension buttons
// plus an optional same-size overflow button when not every button fits.
inline PinnedStripLayout ComputePinnedStripLayout(size_t total,
                                                  int available_width,
                                                  int button_size,
                                                  int gap) {
  if (total == 0 || button_size <= 0) {
    return {0, 0};
  }
  const int safe_gap = std::max(0, gap);
  const int pitch = button_size + safe_gap;
  const int full_width =
      static_cast<int>(total) * button_size +
      static_cast<int>(total - 1) * safe_gap;
  if (available_width >= full_width) {
    return {total, 0};
  }
  if (available_width < button_size) {
    return {0, total};
  }
  const size_t visible = std::min(
      total - 1,
      static_cast<size_t>((available_width - button_size) / pitch));
  return {visible, total - visible};
}

// Filters `pinned` into display order for Aux's pinned extensions strip,
// omitting `excluded_id` (the built-in Agent extension), empties, and duplicates.
inline Ids FilterPinnedIds(const Ids& pinned, std::string_view excluded_id) {
  Ids filtered;
  std::set<std::string> seen;
  for (const auto& id : pinned) {
    if (id.empty() || id == excluded_id || !seen.insert(id).second) {
      continue;
    }
    filtered.push_back(id);
  }
  return filtered;
}

}  // namespace aux::extension_tiles

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_EXTENSION_TILES_H_
