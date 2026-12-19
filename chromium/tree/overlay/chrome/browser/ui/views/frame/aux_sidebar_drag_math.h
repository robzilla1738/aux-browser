// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_DRAG_MATH_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_DRAG_MATH_H_

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <utility>
#include <vector>

#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"

// The geometry every sidebar drag shares, whichever list the row or tile came
// from: which list the pointer is over, where a row dropped on a folder goes,
// where the carried card sits, and how it settles. Also the folder group the
// lists draw behind a folder and its contents, and how a row's fill sits on it.
namespace aux::drag_math {

// A fold uncovers whole rows in place. Only the row at the moving edge is
// clipped. Its opacity eases to zero before the edge reaches the text.
struct FolderReveal {
  int height;
  float opacity;
};
inline FolderReveal RevealFolderRow(int top, int height, int edge) {
  if (height <= 0 || edge <= top) return {0, 0.f};
  if (edge >= top + height) return {height, 1.f};
  const float t = std::clamp(1.5f * (edge - top) / height - 0.5f, 0.f, 1.f);
  return {edge - top, t * t * (3.f - 2.f * t)};
}

// The sidebar's lists, top to bottom.
enum class Section { kNone, kPins, kBookmarks, kTabs };

// Their rectangles on screen. An empty one takes no drop.
struct Sections {
  gfx::Rect pins, bookmarks, tabs;
};

// How far past the line between two lists a drag stays with the list it is
// already over, so a pointer resting on the line never flickers between them.
inline constexpr int kSectionHysteresis = 6;

// The list a pointer over the sidebar belongs to. Nothing between two lists is
// dead: the line between neighbours runs halfway across whatever separates
// them (a hairline, the address row, a heading's margin), everything above the
// first list is the first list's and everything below the last is the last's.
// Outside the lists' columns there is no list.
inline Section SectionAt(const Sections& sections,
                         const gfx::Point& point,
                         Section current,
                         int hysteresis = kSectionHysteresis) {
  struct Band {
    Section section;
    gfx::Rect rect;
  };
  std::array<Band, 3> bands;
  size_t count = 0;
  for (const Band& band : {Band{Section::kPins, sections.pins},
                           Band{Section::kBookmarks, sections.bookmarks},
                           Band{Section::kTabs, sections.tabs}}) {
    if (!band.rect.IsEmpty()) bands[count++] = band;
  }
  if (!count) return Section::kNone;
  std::sort(bands.begin(), bands.begin() + count,
            [](const Band& a, const Band& b) { return a.rect.y() < b.rect.y(); });
  int left = bands[0].rect.x(), right = bands[0].rect.right();
  for (size_t i = 1; i < count; ++i) {
    left = std::min(left, bands[i].rect.x());
    right = std::max(right, bands[i].rect.right());
  }
  if (point.x() < left || point.x() >= right) return Section::kNone;
  const auto line = [&](size_t upper) {
    return (bands[upper].rect.bottom() + bands[upper + 1].rect.y()) / 2;
  };
  size_t at = count - 1;
  for (size_t i = 0; i + 1 < count; ++i) {
    if (point.y() < line(i)) {
      at = i;
      break;
    }
  }
  for (size_t i = 0; i < count; ++i) {
    if (bands[i].section != current) continue;
    const int top = i ? line(i - 1) - hysteresis : std::numeric_limits<int>::min();
    const int bottom =
        i + 1 < count ? line(i) + hysteresis : std::numeric_limits<int>::max();
    if (point.y() >= top && point.y() < bottom) at = i;
  }
  return bands[at].section;
}

// What a row dropped on a folder's row does.
enum class FolderZone { kBefore, kInto, kAfter };

// The middle of a folder's row files the dragged row inside it; its top and
// bottom edges, three tenths of the row each, place the row before or after
// the folder. An open folder has no after: the slot under its row is its own
// first place, so everything below the top edge goes inside.
inline FolderZone FolderZoneAt(int row_top, int row_height, int y, bool open) {
  const int edge = row_height * 3 / 10;
  if (y < row_top + edge) return FolderZone::kBefore;
  if (open || y < row_top + row_height - edge) return FolderZone::kInto;
  return FolderZone::kAfter;
}

// The resting slot a row at `index` lands in when it is dropped before the
// row showing at `gap` (its own slot is taken out first).
inline int LandingSlot(int index, int gap) {
  return gap > index ? gap - 1 : gap;
}

// Where the pointer holds a carried card, as fractions of its width and
// height, so the hold stays put while the card changes shape (a row turning
// into a pin's tile and back).
struct Grab {
  double x = 0.5;
  double y = 0.5;
};
inline Grab GrabAt(const gfx::Rect& card, const gfx::Point& pointer) {
  if (card.IsEmpty()) return {};
  return {std::clamp(static_cast<double>(pointer.x() - card.x()) / card.width(), 0., 1.),
          std::clamp(static_cast<double>(pointer.y() - card.y()) / card.height(), 0., 1.)};
}

// The carried card's bounds: under the pointer at its hold, kept inside
// `limits` where it fits (the side nearer the pointer wins where it doesn't).
inline gfx::Rect CarriedBounds(const gfx::Point& pointer,
                               const Grab& grab,
                               const gfx::Size& size,
                               const gfx::Rect& limits) {
  int x = pointer.x() - static_cast<int>(std::lround(grab.x * size.width()));
  int y = pointer.y() - static_cast<int>(std::lround(grab.y * size.height()));
  x = std::clamp(x, limits.x(), std::max(limits.x(), limits.right() - size.width()));
  y = std::clamp(y, limits.y(), std::max(limits.y(), limits.bottom() - size.height()));
  return gfx::Rect(x, y, size.width(), size.height());
}

// A dropped card's way into its slot, for `t` from 0 to 1: a damped spring
// (damping 0.75) that passes the slot by under 3% once and is at rest at 1.
inline double SettleSpring(double t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  constexpr double kDamping = 0.75;
  constexpr double kFrequency = 7.7;
  const double damped = kFrequency * std::sqrt(1 - kDamping * kDamping);
  return 1 - std::exp(-kDamping * kFrequency * t) *
                 (std::cos(damped * t) +
                  kDamping * kFrequency / damped * std::sin(damped * t));
}

// A row of a sidebar list as the folder group sees it.
struct RowShape {
  int depth = 0;
  bool folder = false;
};

// The rows a folder's group spans, as [begin, end): the folder's own row and
// every row after it that lies deeper, open contents and the tab you're on
// under a closed folder alike.
inline std::pair<size_t, size_t> FolderGroup(const std::vector<RowShape>& rows, size_t folder) {
  size_t end = folder + 1;
  while (end < rows.size() && rows[end].depth > rows[folder].depth) ++end;
  return {folder, end};
}

// The folder whose group the row under the pointer belongs to: the row itself
// when it is a folder, else the nearest folder above it and shallower. None
// for a row at the top level.
inline std::optional<size_t> GroupFolderAt(const std::vector<RowShape>& rows, size_t row) {
  if (row >= rows.size()) return std::nullopt;
  if (rows[row].folder) return row;
  for (size_t at = row; at-- > 0;) {
    if (rows[at].depth >= rows[row].depth) continue;
    if (rows[at].folder) return at;
    return std::nullopt;
  }
  return std::nullopt;
}

// The alpha a fill of one ink takes over `beneath` of the same ink, so the two
// together read as `total`: a hovered or chosen row looks the same inside a
// folder's group as outside it, never a step stronger.
inline uint8_t FillAlphaOver(uint8_t total, uint8_t beneath) {
  if (!beneath) return total;
  if (total <= beneath) return 0;
  return static_cast<uint8_t>(
      std::lround(255.0 * (total - beneath) / (255.0 - beneath)));
}

// A row's fill over a group of the same ink that shows `beneath` strong and
// may cover only part of the row: `on` everywhere, which over the group reads
// as `total`, and `off` on top of it past the group's edge, so the two read
// as `total` there too.
struct GroupFill {
  uint8_t on;
  uint8_t off;
};
inline GroupFill FillOverGroup(uint8_t total, uint8_t beneath) {
  const uint8_t on = FillAlphaOver(total, beneath);
  return {on, FillAlphaOver(total, on)};
}

// Preserves the vertical sidebar scroll offset when a collapsible section
// (such as Agent Tabs) changes height inside a ScrollView:
// - If the section sat completely above the viewport, shift scroll_y by delta
//   so the visible rows stay stationary.
// - If the user was scrolled past the section header into its rows and the
//   section shrinks past scroll_y, anchor cleanly at section_top so the header
//   lands in view rather than jumping randomly.
// - Otherwise (header visible in or below the viewport), hold scroll_y steady,
//   clamped to the new scrollable range, so the header stays under the pointer.
inline int PreservedScrollOffsetAfterHeightChange(int scroll_y,
                                                  int viewport_height,
                                                  int old_content_height,
                                                  int section_top,
                                                  int old_section_height,
                                                  int new_section_height) {
  const int delta = new_section_height - old_section_height;
  const int new_content_height = std::max(0, old_content_height + delta);
  const int max_scroll =
      std::max(0, new_content_height - std::max(0, viewport_height));
  int target = scroll_y;
  if (scroll_y > 0 && section_top + old_section_height <= scroll_y) {
    target = scroll_y + delta;
  } else if (delta < 0 && scroll_y > section_top &&
             scroll_y < section_top + old_section_height) {
    const int new_bottom = section_top + new_section_height;
    if (scroll_y >= new_bottom) {
      target = section_top;
    }
  }
  return std::clamp(target, 0, max_scroll);
}

}  // namespace aux::drag_math

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_DRAG_MATH_H_
