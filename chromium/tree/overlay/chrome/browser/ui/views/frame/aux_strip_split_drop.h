// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_STRIP_SPLIT_DROP_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_STRIP_SPLIT_DROP_H_

#include <optional>

#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_split_drop_preview.h"
#include "components/tabs/public/tab_interface.h"
#include "ui/gfx/geometry/point.h"
#include "ui/views/view_tracker.h"

class BrowserWindowInterface;
class MultiContentsView;
class TabStripModel;
namespace views {
class View;
}

namespace aux {

// Where a tab dragged from the strip across the top makes a split, as one
// dragged from the sidebar does. Carried down onto the page, it opens beside
// what it is dropped on; held over another tab, beside that tab. It leaves the
// window only when it is carried out of it.
class StripSplitDrop {
 public:
  // The strip's view of the tab at a model index, or null.
  using TabViewAt = base::RepeatingCallback<views::View*(int index)>;

  // `open_before` is the tab whose page was open until this one was pressed or
  // carried in, if any.
  StripSplitDrop(BrowserWindowInterface& browser,
                 tabs::TabInterface& tab,
                 tabs::TabHandle open_before,
                 TabViewAt tab_view_at);
  StripSplitDrop(const StripSplitDrop&) = delete;
  StripSplitDrop& operator=(const StripSplitDrop&) = delete;
  // Shows the dragged tab's own page again, unless it was dropped.
  ~StripSplitDrop();

  // Whether any tab of the strip can share the page with the dragged one.
  bool HasPartner() const;
  // A live preview owns this release, whether over a tab or the page.
  bool HasTarget() const { return target_.Get() != nullptr; }
  // The pointer is in the window, off the strip.
  void OverWindow(const gfx::Point& screen_point);
  // The pointer is on the strip, and the tab hasn't moved with it yet. What
  // moves is the open tab, so the dragged one opens again first.
  void ReturnToStrip();
  // The tab has moved with the pointer on the strip.
  void OverStrip(const gfx::Point& screen_point);
  // Puts the preview away and shows the dragged tab's page again.
  void Clear();
  // The dragged tab is closing: there is no split to make, and no page of its
  // own to show again.
  void Abandon();
  // The tab was let go: makes the split the preview shows, if any.
  void Drop();

 private:
  TabStripModel* Model() const;
  MultiContentsView* Panes() const;
  // The tab open before the dragged one, or else the latest it can join.
  tabs::TabInterface* Partner() const;
  // The neighbor the dragged tab covers enough of to mean it.
  tabs::TabInterface* CoveredTab() const;
  // It stayed over `covered_` for a moment.
  void Hold();
  void LetGo();

  base::WeakPtr<BrowserWindowInterface> browser_;
  const tabs::TabHandle tab_;
  const tabs::TabHandle open_before_;
  const TabViewAt tab_view_at_;
  SplitDropPreview preview_;
  // The tab it would join, while the preview shows, and on which side.
  tabs::TabHandle target_ = tabs::TabHandle::Null();
  bool leading_ = false;
  bool stacked_ = false;
  // The window shows the page the tab was carried onto, not its own.
  bool carried_ = false;
  tabs::TabHandle covered_ = tabs::TabHandle::Null();
  gfx::Point still_at_;
  base::OneShotTimer hold_;
  views::ViewTracker lit_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_STRIP_SPLIT_DROP_H_
