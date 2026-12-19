// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_virtual_list_math.h"

#include <algorithm>

namespace aux::virtual_list_math {

RowLayout::RowLayout() = default;
RowLayout::RowLayout(RowLayout&&) = default;
RowLayout& RowLayout::operator=(RowLayout&&) = default;
RowLayout::~RowLayout() = default;

RowLayout::RowLayout(size_t count, int height, int gap, int inset,
                     base::FunctionRef<bool(size_t)> nested)
    : count_(count), height_(height), gap_(gap), inset_(inset) {
  int padding = 0;
  bool previous = false;
  for (size_t i = 0; i <= count; ++i) {
    const bool child = i < count && nested(i);
    if (child && slots_.empty()) {
      slots_.reserve(count + 1);
      for (size_t j = 0; j < i; ++j)
        slots_.push_back({RowTop(j, height, gap), false});
    }
    if (previous && !child) padding += inset;
    if (!slots_.empty() || child)
      slots_.push_back({RowTop(i, height, gap) + padding, child});
    previous = child;
  }
}

int RowLayout::IndexAtY(int y) const {
  if (slots_.empty()) return RowIndexAtY(y, count_, height_, gap_);
  const auto after = std::ranges::upper_bound(slots_, y, {}, &Slot::top);
  return std::clamp(static_cast<int>(after - slots_.begin()) - 1, 0,
                    static_cast<int>(count_) - 1);
}

RowLayout::Placement RowLayout::Place(int source, int gap, bool nested) const {
  const auto child = [&](int i) {
    return !slots_.empty() && i >= 0 && static_cast<size_t>(i) < count_ &&
           slots_[i].nested;
  };
  // Only a transition from a child back to the top level owns an inset.
  const auto edge = [&](bool left, bool right) { return left && !right ? inset_ : 0; };
  const auto space = [&](bool left, bool item, bool right) {
    return stride() + edge(left, item) + edge(item, right) - edge(left, right);
  };
  Placement result{.source = source, .gap = gap};
  if (source >= 0)
    result.removed = space(child(source - 1), child(source), child(source + 1));
  // Neighbours after taking out the source. An external drop has no source.
  const int next = gap == source ? gap + 1 : gap;
  const bool left = child(source >= 0 && gap == source + 1 ? gap - 2 : gap - 1);
  const bool right = child(next);
  result.inserted = space(left, nested, right);
  result.top = Top(next) - (next > source ? result.removed : 0) +
               edge(left, nested) - edge(left, right);
  return result;
}

Range RowLayout::Window(Range current, int top, int bottom) const {
  if (slots_.empty() || top >= bottom || bottom <= 0)
    return NextMaterializedRange(current, count_, top, bottom, height_, gap_);
  const size_t begin = top >= Top(count_) ? count_ : static_cast<size_t>(IndexAtY(top));
  const size_t end = static_cast<size_t>(IndexAtY(bottom - 1)) + 1;
  return BufferedRange(current, count_, {begin, end}, kDefaultOverscanRows,
                       kDefaultMinBufferRows, kDefaultMaxExcessRows);
}

}  // namespace aux::virtual_list_math
