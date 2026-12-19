// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/tabs/common/vertical_tab_style_views.h"

#include <memory>
#include <optional>

#include "chrome/browser/buildflags.h"
#include "chrome/browser/ui/tabs/tab_style.h"
#include "chrome/browser/ui/views/tabs/tab_style_views.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/test/views_test_base.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"

namespace {

class FakeVerticalPinnedTabDelegate final : public TabStyleViewDelegate {
 public:
  explicit FakeVerticalPinnedTabDelegate(const views::View* view)
      : view_(view) {}

  void set_active(bool active) { active_ = active; }
  void set_selected(bool selected) { selected_ = selected; }
  void set_hovering(bool hovering) { hovering_ = hovering; }
  void set_pinned(bool pinned) { pinned_ = pinned; }

  const views::View* GetView() const override { return view_; }
  bool IsActive() const override { return active_; }
  bool IsSelected() const override { return selected_; }
  bool IsHovering() const override { return hovering_; }
  bool IsClosing() const override { return false; }
  bool IsDragging() const override { return false; }
  std::optional<tab_groups::TabGroupId> GetGroup() const override {
    return std::nullopt;
  }
  std::optional<SkColor> GetGroupColor() const override { return std::nullopt; }
  bool IsInFocusedGroup() const override { return false; }
  bool IsGroupCollapsed() const override { return false; }
  bool IsSplit() const override { return false; }
  std::optional<split_tabs::SplitTabId> GetSplit() const override {
    return std::nullopt;
  }
  bool IsLeftSplitTab() const override { return false; }
  bool IsRightSplitTab() const override { return false; }
  int GetTabCount() const override { return 1; }
  const TabStyleViewDelegate* GetAdjacentTab(bool leading) const override {
    return nullptr;
  }
  float GetHoverAnimationValue() const override { return hovering_ ? 1.f : 0.f; }
  float GetHoverOpacity() const override { return 0.f; }
  bool IsHoverAnimationActive() const override { return false; }
  BrowserFrameView* GetBrowserFrameView() const override { return nullptr; }
  BrowserWindowInterface* GetBrowserWindowInterface() const override {
    return nullptr;
  }
  bool IsGlassFrame() const override { return false; }
  bool IsPinned() const override { return pinned_; }
  bool ShouldPaintTabBackgroundColor() const override { return false; }
  int GetStrokeThickness() const override { return 0; }
  GlowHoverController* GetHoverControllerForTesting() override {
    return nullptr;
  }

 private:
  raw_ptr<const views::View> view_;
  bool active_ = false;
  bool selected_ = false;
  bool hovering_ = false;
  bool pinned_ = true;
};

using AuxPinnedTabStyleTest = views::ViewsTestBase;

#if BUILDFLAG(ENABLE_AUX_BROWSER)
// Regression for cold-start/transient pinned-tab outline flash: even before
// OrganizationService loads (when fallback Chromium TabViews exist in the
// vertical pinned container), VerticalTabStyleViews paints Aux's filled tile
// background across resting, hover, selected, and active states instead of
// transparent/outline-only Chromium pinned styling.
TEST_F(AuxPinnedTabStyleTest,
       VerticalPinnedTabPaintsAuxTileFillAcrossAllStates) {
  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* view = widget->SetContentsView(std::make_unique<views::View>());
  view->SetBounds(0, 0, 64, 44);

  auto owned_delegate = std::make_unique<FakeVerticalPinnedTabDelegate>(view);
  FakeVerticalPinnedTabDelegate* delegate = owned_delegate.get();
  VerticalTabStyleViews style(std::move(owned_delegate));

  auto paint_center_alpha = [&]() -> U8CPU {
    gfx::Canvas canvas(gfx::Size(64, 44), /*image_scale=*/1.0f,
                       /*is_opaque=*/false);
    style.PaintTab(&canvas);
    SkBitmap bitmap = canvas.GetBitmap();
    return SkColorGetA(bitmap.getColor(32, 22));
  };

  // Resting pinned tile must paint a non-transparent Aux tile fill (never
  // clear + outline).
  const U8CPU inactive_alpha = paint_center_alpha();
  EXPECT_GT(inactive_alpha, 0u);

  delegate->set_hovering(true);
  const U8CPU hover_alpha = paint_center_alpha();
  EXPECT_GT(hover_alpha, inactive_alpha);

  delegate->set_hovering(false);
  delegate->set_selected(true);
  const U8CPU selected_alpha = paint_center_alpha();
  EXPECT_GT(selected_alpha, inactive_alpha);

  delegate->set_active(true);
  const U8CPU active_alpha = paint_center_alpha();
  EXPECT_GT(active_alpha, selected_alpha);
}
#endif

}  // namespace
