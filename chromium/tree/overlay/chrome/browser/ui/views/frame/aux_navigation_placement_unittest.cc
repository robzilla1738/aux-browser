// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_navigation_placement.h"

#include <memory>

#include "chrome/browser/ui/views/frame/aux_frame_presentation_state.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/test/views_test_base.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

class FixedMinWidthView : public views::View {
  METADATA_HEADER(FixedMinWidthView, views::View)
 public:
  explicit FixedMinWidthView(int min_width) : min_width_(min_width) {}
  gfx::Size GetMinimumSize() const override { return gfx::Size(min_width_, 32); }

 private:
  int min_width_;
};

BEGIN_METADATA(FixedMinWidthView)
END_METADATA

using AuxNavigationPlacementTest = views::ViewsTestBase;

TEST_F(AuxNavigationPlacementTest, InitialDockAllowedOnlyForUnsettledFreshFocus) {
  FramePresentationInputs inputs;
  inputs.sidebar_navigation = true;
  inputs.navigation_has_focus = true;

  // Fresh window (e.g. Incognito chrome://newtab focusing the Omnibox) with no
  // real menu, drag, or transition allows one-time initial sidebar docking.
  EXPECT_TRUE(ShouldAllowInitialSidebarNavigationDock(
      inputs, /*initial_settled=*/false, /*already_hosted=*/false,
      /*sidebar_ready=*/true));

  // Mid-session focus must never bypass the relocation lock.
  EXPECT_FALSE(ShouldAllowInitialSidebarNavigationDock(
      inputs, /*initial_settled=*/true, /*already_hosted=*/false,
      /*sidebar_ready=*/true));
  EXPECT_FALSE(ShouldAllowInitialSidebarNavigationDock(
      inputs, /*initial_settled=*/false, /*already_hosted=*/true,
      /*sidebar_ready=*/true));
  EXPECT_FALSE(ShouldAllowInitialSidebarNavigationDock(
      inputs, /*initial_settled=*/false, /*already_hosted=*/false,
      /*sidebar_ready=*/false));

  // Real menus, drags, and transitions always keep relocation locked.
  FramePresentationInputs menu_open = inputs;
  menu_open.menu_open = true;
  EXPECT_FALSE(ShouldAllowInitialSidebarNavigationDock(
      menu_open, /*initial_settled=*/false, /*already_hosted=*/false,
      /*sidebar_ready=*/true));

  FramePresentationInputs drag_active = inputs;
  drag_active.drag_active = true;
  EXPECT_FALSE(ShouldAllowInitialSidebarNavigationDock(
      drag_active, /*initial_settled=*/false, /*already_hosted=*/false,
      /*sidebar_ready=*/true));

  FramePresentationInputs transition_active = inputs;
  transition_active.transition_active = true;
  EXPECT_FALSE(ShouldAllowInitialSidebarNavigationDock(
      transition_active, /*initial_settled=*/false, /*already_hosted=*/false,
      /*sidebar_ready=*/true));
}

TEST_F(AuxNavigationPlacementTest,
       InitialFocusedNavigationDocksIntoSidebarAndRestoresFocus) {
  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  widget->SetBounds(gfx::Rect(0, 0, 900, 700));
  auto* root = widget->SetContentsView(std::make_unique<views::View>());
  auto* top_host = root->AddChildView(std::make_unique<views::View>());
  auto* sidebar_host = root->AddChildView(std::make_unique<views::View>());
  auto* sidebar_address_row = root->AddChildView(std::make_unique<views::View>());
  auto* navigation =
      top_host->AddChildView(std::make_unique<FixedMinWidthView>(160));
  auto* omnibox = navigation->AddChildView(std::make_unique<views::View>());
  omnibox->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
  widget->Show();

  AuxNavigationPlacement placement(*navigation, *top_host, *sidebar_host);
  auto* focus = widget->GetFocusManager();
  ASSERT_TRUE(focus);
  omnibox->RequestFocus();
  ASSERT_EQ(focus->GetFocusedView(), omnibox);

  FramePresentationInputs inputs;
  inputs.sidebar_navigation = true;
  inputs.navigation_has_focus = true;

  // Without the one-time initial clear, focus keeps navigation locked at top.
  EXPECT_EQ(placement.Update(inputs, /*available_sidebar_width=*/260),
            AuxNavigationPlacement::Result::kDeferred);
  EXPECT_EQ(navigation->parent(), top_host);

  // One-time initial settle clears focus, moves the address field into the
  // sidebar row (matching SetAuxSidebarNavigationLayout), docks navigation, and
  // restores Omnibox focus in its sidebar host.
  ASSERT_TRUE(ShouldAllowInitialSidebarNavigationDock(
      inputs, /*initial_settled=*/false, /*already_hosted=*/false,
      /*sidebar_ready=*/true));
  views::ViewTracker tracker(focus->GetFocusedView());
  focus->ClearFocus();
  inputs.navigation_has_focus = false;
  sidebar_address_row->AddChildView(navigation->RemoveChildViewT(omnibox));

  EXPECT_EQ(placement.Update(inputs, /*available_sidebar_width=*/260),
            AuxNavigationPlacement::Result::kMoved);
  EXPECT_EQ(navigation->parent(), sidebar_host);
  ASSERT_EQ(tracker.view(), omnibox);
  EXPECT_TRUE(sidebar_address_row->Contains(omnibox));
  omnibox->RequestFocus();
  EXPECT_EQ(focus->GetFocusedView(), omnibox);

  // Mid-session (initial_settled=true), active Omnibox focus must still defer
  // relocation back to the top bar.
  FramePresentationInputs restore_inputs;
  restore_inputs.sidebar_navigation = false;
  restore_inputs.navigation_has_focus = true;
  EXPECT_EQ(placement.RestoreToTop(restore_inputs),
            AuxNavigationPlacement::Result::kDeferred);
  EXPECT_EQ(navigation->parent(), sidebar_host);
}

}  // namespace
}  // namespace aux
