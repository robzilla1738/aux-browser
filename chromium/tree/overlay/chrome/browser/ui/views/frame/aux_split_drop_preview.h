// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPLIT_DROP_PREVIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPLIT_DROP_PREVIEW_H_

#include <memory>
#include <optional>
#include <string>

#include "ui/gfx/geometry/point.h"

class BrowserWindowInterface;
class MultiContentsView;
namespace ui {
class ImageModel;
}
namespace views {
class Widget;
}

namespace aux {

// Over the page, where a dragged tab's pane goes if it is dropped now. The
// sidebar's drags and those of the tabs across the top show the same one.
class SplitDropPreview {
 public:
  SplitDropPreview();
  SplitDropPreview(const SplitDropPreview&) = delete;
  SplitDropPreview& operator=(const SplitDropPreview&) = delete;
  ~SplitDropPreview();

  // The tab called `title` opens on the `leading` side (above, if `stacked`).
  // With a `point` in the panes' coordinates the pane under it divides, and
  // the other side shows too; without one, the page in front does.
  void Show(BrowserWindowInterface& browser,
            MultiContentsView& panes,
            const std::u16string& title,
            const ui::ImageModel& image,
            bool leading,
            std::optional<gfx::Point> point,
            bool stacked);
  void Hide();

 private:
  std::unique_ptr<views::Widget> widget_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPLIT_DROP_PREVIEW_H_
