// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_DRAG_CALLBACKS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_DRAG_CALLBACKS_H_

#include "base/functional/callback.h"
#include "ui/base/models/image_model.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"

namespace bookmarks {
class BookmarkNode;
}

namespace aux {

// Which of the region's lists a dragged bookmark is over. In Bookmarks its own
// view places it; over Pins it would become a pin; over Tabs it would go back
// to being a plain tab.
enum class BookmarkDragRoute { kList, kPins, kTabs };
// The Bookmarks view calls this while a dragged page moves
// and once more when the user releases the pointer.
// The region carries the row's card under the pointer and answers where the
// row is. Images and coordinates come from the actual row/event.
using BookmarkDragBeginCallback = base::RepeatingCallback<BookmarkDragRoute(
    const bookmarks::BookmarkNode*,
    const ui::ImageModel&,
    const gfx::Rect& row_screen_bounds,
    const gfx::Point& event_screen_point)>;
// The drag ended inside Bookmarks: the card settles into `slot` on screen, or
// with nothing `dropped` flies back to it. `landed` runs once it is there.
using BookmarkDragLandCallback = base::RepeatingCallback<void(
    const gfx::Rect& slot, bool dropped, base::OnceClosure landed)>;
// The region handles conversion and removal.
using BookmarkDragDetachedCallback =
    base::RepeatingCallback<void(const bookmarks::BookmarkNode*)>;
using BookmarkDragFinishedCallback = base::RepeatingClosure;
// Notify the region when the retained projection changes.
using BookmarkDragProjectionChangedCallback = base::RepeatingClosure;

}  // namespace aux
#endif
