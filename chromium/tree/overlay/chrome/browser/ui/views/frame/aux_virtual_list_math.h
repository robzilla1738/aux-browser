// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VIRTUAL_LIST_MATH_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VIRTUAL_LIST_MATH_H_

#include <algorithm>
#include <cstddef>
#include <vector>

#include "base/functional/function_ref.h"
#include "ui/gfx/geometry/rect.h"

// Fixed-height virtualized row geometry, viewport windowing with scroll
// hysteresis, and pinned-index merging for AuxOrganizationTreeView.
namespace aux::virtual_list_math {

// Half-open index range [begin, end).
struct Range {
  size_t begin = 0;
  size_t end = 0;

  constexpr bool empty() const { return begin >= end; }
  constexpr size_t size() const { return end > begin ? end - begin : 0; }
  constexpr bool Contains(size_t index) const {
    return index >= begin && index < end;
  }
  constexpr bool Covers(const Range& inner) const {
    return inner.empty() || (begin <= inner.begin && end >= inner.end);
  }
  constexpr bool operator==(const Range&) const = default;
};

// Buffer at least four rows ahead of either viewport edge.
inline constexpr size_t kDefaultOverscanRows = 12;
inline constexpr size_t kDefaultMinBufferRows = 4;
inline constexpr size_t kDefaultMaxExcessRows = 16;
inline constexpr size_t kDefaultInitialFallbackRows = 40;

// Distance from one row's top edge to the next row's top edge.
inline constexpr int RowStride(int row_height, int row_gap) {
  return std::max(1, row_height + std::max(0, row_gap));
}

// Resting Y coordinate of row `index` inside the list container.
inline constexpr int RowTop(size_t index, int row_height, int row_gap) {
  return static_cast<int>(index) * RowStride(row_height, row_gap);
}

// Resting bounds of row `index` inside a container of `width`.
inline gfx::Rect RowBounds(size_t index,
                           int width,
                           int row_height,
                           int row_gap) {
  return gfx::Rect(0, RowTop(index, row_height, row_gap), std::max(0, width),
                   std::max(0, row_height));
}

// Exact total height of `count` rows separated by `row_gap` (matching a
// vertical BoxLayout with between-child spacing `row_gap`).
inline constexpr int TotalHeight(size_t count, int row_height, int row_gap) {
  if (count == 0 || row_height <= 0) {
    return 0;
  }
  return static_cast<int>(count) * row_height +
         static_cast<int>(count - 1) * std::max(0, row_gap);
}

// Exact O(1) hit-test matching the linear `y < row_bottom + row_gap` scan used
// during drag-and-drop. Returns -1 only when the list is empty.
inline constexpr int RowIndexAtY(int y,
                                 size_t count,
                                 int row_height,
                                 int row_gap) {
  if (count == 0) {
    return -1;
  }
  if (y < 0) {
    return 0;
  }
  const int stride = RowStride(row_height, row_gap);
  const size_t idx = static_cast<size_t>(y / stride);
  return static_cast<int>(std::min(idx, count - 1));
}

// Half-open range of rows intersecting [viewport_top, viewport_bottom).
// When the viewport is empty (before initial layout), falls back to the top
// `initial_fallback_rows` rows so startup never flashes blank or materializes
// hundreds of offscreen rows.
inline constexpr Range VisibleRange(
    size_t count,
    int viewport_top,
    int viewport_bottom,
    int row_height,
    int row_gap,
    size_t initial_fallback_rows = kDefaultInitialFallbackRows) {
  if (count == 0) {
    return {0, 0};
  }
  if (viewport_bottom <= viewport_top) {
    return {0, std::min(count, initial_fallback_rows)};
  }
  const int stride = RowStride(row_height, row_gap);
  const int clamped_top = std::max(0, viewport_top);
  const int clamped_bottom = std::max(0, viewport_bottom);
  if (clamped_bottom == 0) {
    return {0, 0};
  }
  const size_t begin =
      std::min(count, static_cast<size_t>(clamped_top / stride));
  const size_t end = std::min(
      count, static_cast<size_t>((clamped_bottom + stride - 1) / stride));
  return begin < end ? Range{begin, end} : Range{begin, begin};
}

// Expands `range` by `overscan` rows on each side, clamped to [0, count].
inline constexpr Range ExpandRange(Range range, size_t count, size_t overscan) {
  if (count == 0) {
    return {0, 0};
  }
  if (range.empty()) {
    const size_t anchor = std::min(range.begin, count);
    const size_t b = anchor > overscan ? anchor - overscan : 0;
    const size_t e = std::min(count, anchor + overscan);
    return {b, e};
  }
  const size_t b = range.begin > overscan ? range.begin - overscan : 0;
  const size_t e = std::min(count, range.end + overscan);
  return {b, e};
}

inline constexpr Range BufferedRange(Range current,
                                     size_t count,
                                     Range vis,
                                     size_t overscan,
                                     size_t min_buffer,
                                     size_t max_excess) {
  const Range target = ExpandRange(vis, count, overscan);
  const Range safe = ExpandRange(vis, count, min_buffer);
  const Range clamped_current{std::min(current.begin, count),
                              std::min(current.end, count)};
  const bool within_excess =
      clamped_current.begin + max_excess >= target.begin &&
      clamped_current.end <= target.end + max_excess;
  if (!clamped_current.empty() && clamped_current.Covers(safe) &&
      within_excess) {
    return clamped_current;
  }
  return target;
}

// Computes the next materialized window with scroll hysteresis so small scroll
// deltas reuse the existing window (0 View mutations) while always keeping at
// least `min_buffer` rows ready ahead of either viewport edge and capping
// trailing un-evicted rows to `max_excess`.
inline constexpr Range NextMaterializedRange(
    Range current,
    size_t count,
    int viewport_top,
    int viewport_bottom,
    int row_height,
    int row_gap,
    size_t overscan = kDefaultOverscanRows,
    size_t min_buffer = kDefaultMinBufferRows,
    size_t max_excess = kDefaultMaxExcessRows,
    size_t initial_fallback_rows = kDefaultInitialFallbackRows) {
  if (count == 0) {
    return {0, 0};
  }
  if (viewport_bottom <= viewport_top) {
    const Range fallback{0, std::min(count, initial_fallback_rows)};
    const Range clamped_current{std::min(current.begin, count),
                                std::min(current.end, count)};
    if (!clamped_current.empty() && clamped_current.Covers(fallback) &&
        clamped_current.end <= fallback.end + max_excess) {
      return clamped_current;
    }
    return fallback;
  }
  const Range vis = VisibleRange(count, viewport_top, viewport_bottom,
                                 row_height, row_gap, initial_fallback_rows);
  return BufferedRange(current, count, vis, overscan, min_buffer, max_excess);
}

// The tab tree is flat, including when its views are virtualized. Keep the
// space below an expanded group in the slot geometry so layout, scrolling,
// drag targets and the moving tint all use the same edge. An ungrouped list
// needs no allocation. The extra slot at count is the append destination.
class RowLayout {
 public:
  RowLayout();
  RowLayout(size_t count, int height, int gap, int inset,
            base::FunctionRef<bool(size_t)> nested);
  RowLayout(RowLayout&&);
  RowLayout& operator=(RowLayout&&);
  ~RowLayout();

  bool operator==(const RowLayout&) const = default;
  size_t count() const { return count_; }
  int stride() const { return RowStride(height_, gap_); }
  int Top(size_t index) const {
    return slots_.empty() ? RowTop(index, height_, gap_) : slots_[index].top;
  }
  int Total() const { return count_ ? Top(count_) - gap_ : 0; }
  gfx::Rect Bounds(size_t index, int width) const {
    return gfx::Rect(0, Top(index), std::max(width, 0), height_);
  }
  int IndexAtY(int y) const;
  // A move can change group ownership without changing the landing index.
  // Compute it once and reuse the same positions through scrolling and drop.
  struct Placement {
    int source = -1;
    int gap = -1;
    int top = 0;
    int removed = 0;
    int inserted = 0;
    int Shift(int index) const {
      return (index >= gap ? inserted : 0) - (index > source ? removed : 0);
    }
  };
  Placement Place(int source, int gap, bool nested) const;
  Range Window(Range current, int top, int bottom) const;

 private:
  size_t count_ = 0;
  int height_ = 0;
  int gap_ = 0;
  int inset_ = 0;
  struct Slot {
    int top;
    bool nested;
    bool operator==(const Slot&) const = default;
  };
  std::vector<Slot> slots_;
};

// Returns the sorted, deduplicated logical indices to materialize: the
// viewport window [range.begin, range.end) union any pinned indices (tab stop,
// focused/renaming/dragged/hovered/settling/awaiting-card rows).
inline std::vector<size_t> MaterializedIndices(
    Range range,
    size_t count,
    const std::vector<size_t>& pinned) {
  const size_t clamped_begin = std::min(range.begin, count);
  const size_t clamped_end = std::min(range.end, count);
  std::vector<size_t> extra;
  extra.reserve(pinned.size());
  for (size_t idx : pinned) {
    if (idx < count && (idx < clamped_begin || idx >= clamped_end)) {
      extra.push_back(idx);
    }
  }
  std::sort(extra.begin(), extra.end());
  extra.erase(std::unique(extra.begin(), extra.end()), extra.end());

  const size_t window_size =
      clamped_end > clamped_begin ? clamped_end - clamped_begin : 0;
  std::vector<size_t> merged;
  merged.reserve(window_size + extra.size());
  auto it = extra.begin();
  while (it != extra.end() && *it < clamped_begin) {
    merged.push_back(*it++);
  }
  for (size_t i = clamped_begin; i < clamped_end; ++i) {
    merged.push_back(i);
  }
  while (it != extra.end()) {
    merged.push_back(*it++);
  }
  return merged;
}

}  // namespace aux::virtual_list_math

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_VIRTUAL_LIST_MATH_H_
