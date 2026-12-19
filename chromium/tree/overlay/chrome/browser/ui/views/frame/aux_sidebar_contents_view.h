// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_CONTENTS_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_CONTENTS_VIEW_H_
#include <map>
#include <memory>
#include <optional>
#include "base/functional/callback.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/gfx/geometry/vector2d_f.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
#include "ui/views/controls/button/button.h"
namespace gfx { class Canvas; class Point; class RectF; }
namespace views { class ImageButton; class ScrollView; }
namespace aux {
// The view inside the sidebar's scroll view. It caches its preferred size per
// width, drops the cache when a child changes and reports right clicks.
class SidebarContentsView final : public views::View, private views::ViewObserver {
  METADATA_HEADER(SidebarContentsView, views::View)
 public:
  using RightClick = base::RepeatingCallback<void(views::View*, const ui::MouseEvent&)>;
  explicit SidebarContentsView(RightClick right_click);
  ~SidebarContentsView() override;
  bool OnMousePressed(const ui::MouseEvent&) override;
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override;
  void ChildPreferredSizeChanged(views::View*) override;
  void ChildVisibilityChanged(views::View*) override;
  void ViewHierarchyChanged(const views::ViewHierarchyChangedDetails&) override;
 private:
  void OnViewLayoutInvalidated(views::View* observed_view) override;
  void ClearSizeCache();
  RightClick right_click_;
  mutable std::map<std::optional<int>, gfx::Size> preferred_sizes_;
};
// Applies the sidebar's generic scroll view properties. The caller still owns
// the VerticalTabStripScrollView input owner and the vertical scrollbar.
void ConfigureSidebarContentsScrollView(views::ScrollView& scroll);
// Whether a drag at `screen_point` is in the band that scrolls `scroll`, and
// one timer tick of that scrolling.
bool InAutoscrollBand(const views::ScrollView& scroll, const gfx::Point& screen_point);
void AutoscrollStep(views::ScrollView& scroll, const gfx::Point& screen_point);
// The group leaves the same room beside its children and below the last
// child. The bottom inset belongs to the group, never to the row's fill.
inline constexpr int kFolderTabInset = 5;
void PaintSidebarRowFill(gfx::Canvas* canvas, const views::View& row, gfx::RectF bounds,
                         bool raised, bool pressed, bool in_folder,
                         std::optional<gfx::Vector2dF> shown_offset = std::nullopt);
// The ink a row's plain fills are drawn in: the surface's own tint, or the
// theme's contrast override. A folder's group is drawn in it too.
SkColor SidebarRowInk(const views::View& row);
// The group behind a folder and its contents: half a hovered row's fill, so the
// row under the pointer still stands out on it.
inline constexpr SkAlpha kSidebarGroupAlpha = 0x0a;
std::unique_ptr<views::ImageButton> MakeSidebarCloseButton(views::Button::PressedCallback callback);
void ThemeSidebarCloseButton(views::ImageButton& button, const views::View& row);
// How far apart the rows of a sidebar list sit. No row draws there, but the
// space is never a dead band: see ClaimSidebarRowGap.
inline constexpr int kSidebarRowGap = 3;
inline constexpr int kSidebarGapAbove = kSidebarRowGap / 2;
inline constexpr int kSidebarGapBelow = kSidebarRowGap - kSidebarGapAbove;
// Lets `view` answer for the half of the row gap above it and the half below
// as well as for its own bounds, so the pointer is always over a row as it
// moves down a list and the hover passes straight from one row to the next.
// What the view draws and where it sits don't change. A list that holds rows
// takes it too, so its first row can answer for the gap above the list.
void ClaimSidebarRowGap(views::View& view);
}  // namespace aux
#endif
