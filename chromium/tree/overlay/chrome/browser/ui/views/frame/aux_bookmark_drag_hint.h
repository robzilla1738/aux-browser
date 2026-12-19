// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_DRAG_HINT_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_DRAG_HINT_H_

#include <memory>
#include <optional>
#include <string>

#include "base/memory/weak_ptr.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/view_tracker.h"

namespace views {
class View;
class Widget;
}
namespace aux {
// The floating hint shown while a bookmark row is dragged, separate from the
// CrossSectionDragPreview. The sidebar region that shows it owns it.
class BookmarkDragHint final {
 public:
  explicit BookmarkDragHint(views::View& owner);
  ~BookmarkDragHint();
  BookmarkDragHint(const BookmarkDragHint&) = delete;
  BookmarkDragHint& operator=(const BookmarkDragHint&) = delete;

  // All state comes from the actual VerticalTabBookmarksView projection.
  void Update(bool active, bool detached, const std::u16string& title,
              const gfx::Point& screen_point);
  void Hide();
  static std::u16string Text(bool detached, const std::u16string& title);
  static gfx::Rect Bounds(const gfx::Point& point, const gfx::Size& size,
                          const gfx::Rect& work_area);

 private:
  class Contents;
  bool EnsureWidget();
  views::ViewTracker owner_;
  std::unique_ptr<views::Widget> widget_;
  base::WeakPtrFactory<BookmarkDragHint> weak_factory_{this};
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_DRAG_HINT_H_
