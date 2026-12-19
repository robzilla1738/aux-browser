// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_PRESENTATION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_PRESENTATION_H_

#include <array>

#include "chrome/browser/ui/views/frame/aux_profile_switch_owner.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/view_tracker.h"

namespace views {
class View;
}
namespace aux {

// Surface order in the region, from top to bottom: pinned entries, pinned
// tab container, vertical scroll view, bottom container and spacer.
// The region passes the views by role. Visible text may change
// without changing a view or its associated profile.
using ProfilePreviewSurfaces = std::array<views::View*, 5>;

// VerticalTabStripRegionView owns the presentation state and supplies
// the preview host and selection target.
// Create the preview page and its live content view before calling
// BindPreview. The page handles its own fallback image.
class ProfilePreviewPresentation {
 public:
  ProfilePreviewPresentation(views::View& owner,
                            ProfilePreviewSurfaces source,
                            views::View* top_boundary);
  ~ProfilePreviewPresentation();
  ProfilePreviewPresentation(const ProfilePreviewPresentation&) = delete;
  ProfilePreviewPresentation& operator=(const ProfilePreviewPresentation&) = delete;

  static gfx::Rect PreviewBounds(const views::View& owner,
                                ProfilePreviewSurfaces surfaces,
                                const views::View* top_boundary);

  // Lay out target_owner at the window size before borrowing its views.
  // Use the existing preview wrapper and its live content child for
  // page and live_host. Restore any previously borrowed target first.
  bool BindPreview(views::View& target_owner,
                   ProfilePreviewSurfaces target,
                   const views::View* target_top_boundary,
                   views::View& page,
                   views::View& live_host,
                   int direction);
  // Until the target has loaded, use metadata to populate the preview.
  // The page belongs to the region even when it has no borrowed views.
  bool BindFallback(views::View& page, int direction);
  void Update(float progress);
  void Reset(bool invalidate_before_restore);

  // The switch request returns these borrowed views before it loads.
  ProfilePreviewViews& borrowed_views() { return borrowed_; }
  const ProfilePreviewViews& borrowed_views() const { return borrowed_; }

 private:
  views::ViewTracker owner_;
  std::array<views::ViewTracker, 5> source_;
  views::ViewTracker top_boundary_;
  views::ViewTracker page_;
  ProfilePreviewViews borrowed_;
  int direction_ = 0;
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_PRESENTATION_H_
