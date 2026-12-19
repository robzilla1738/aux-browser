// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_create_view.h"

#include <memory>

#include "base/functional/callback_helpers.h"
#include "base/i18n/rtl.h"
#include "base/test/bind.h"
#include "base/test/icu_test_util.h"
#include "base/test/task_environment.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "chrome/browser/ui/views/frame/aux_capture_card.h"
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_preview.h"
#include "chrome/browser/ui/views/frame/aux_download_ring.h"
#include "chrome/browser/ui/views/frame/aux_folder_box.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/omnibox/rounded_omnibox_results_frame.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/accessibility/ax_node_data.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/events/types/event_type.h"
#include "ui/gfx/animation/animation_test_api.h"
#include "ui/gfx/canvas.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/test/views_test_base.h"
#include "ui/views/test/views_test_utils.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

using AuxSpaceSignInCardTest = views::ViewsTestBase;

// Regression: SpaceSignInCard must size tightly to its wrapped labels without
// vertical dead space (~150pt FlexLayout bloat) and keep both cards compact
// inside a stretched vertical BoxLayout.
TEST_F(AuxSpaceSignInCardTest, CardsSizeTightlyWithoutVerticalDeadSpace) {
  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* group = widget->SetContentsView(std::make_unique<views::View>());
  group
      ->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kVertical, gfx::Insets(), 6))
      ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);

  auto* separate = group->AddChildView(std::make_unique<SpaceSignInCard>(
      views::Button::PressedCallback(), base::DoNothing(),
      u"Separate sign-ins",
      u"Own logins, cookies, history, and extensions",
      /*pos_in_set=*/1));
  auto* share = group->AddChildView(std::make_unique<SpaceSignInCard>(
      views::Button::PressedCallback(), base::DoNothing(),
      u"Share with Main",
      u"Same logins and extensions as your current Space",
      /*pos_in_set=*/2));
  separate->SetSelected(true);
  share->SetSelected(false);

  constexpr int kSidebarCardWidth = 244;
  const int sep_h = separate->GetHeightForWidth(kSidebarCardWidth);
  const int share_h = share->GetHeightForWidth(kSidebarCardWidth);
  EXPECT_GE(sep_h, 40);
  EXPECT_LE(sep_h, 84);
  EXPECT_GE(share_h, 40);
  EXPECT_LE(share_h, 84);

  // Bounded SizeBounds returns the requested width and exact wrapped height;
  // unbounded does not force a minimum width wider than a narrow sidebar.
  EXPECT_EQ(separate->GetPreferredSize(views::SizeBounds(kSidebarCardWidth, {})),
            gfx::Size(kSidebarCardWidth, sep_h));
  EXPECT_EQ(separate->GetPreferredSize({}).width(), 0);
  EXPECT_LE(separate->GetPreferredSize({}).height(), 96);

  // Narrow sidebar wraps cleanly without runaway height.
  EXPECT_LE(separate->GetHeightForWidth(180), 104);

  widget->SetBounds(gfx::Rect(0, 0, kSidebarCardWidth, 300));
  views::test::RunScheduledLayout(group);

  for (const SpaceSignInCard* card : {separate, share}) {
    const int expected_h = card->GetHeightForWidth(kSidebarCardWidth);
    EXPECT_EQ(card->width(), kSidebarCardWidth);
    EXPECT_EQ(card->height(), expected_h);

    const views::Label* title = card->title_label_for_testing();
    const views::Label* desc = card->desc_label_for_testing();
    ASSERT_TRUE(title);
    ASSERT_TRUE(desc);
    EXPECT_GT(title->width(), 120);
    EXPECT_EQ(title->x(), desc->x());
    EXPECT_EQ(title->width(), desc->width());
    EXPECT_LE(title->bounds().right(), card->width());
    EXPECT_GT(desc->y(), title->bounds().bottom());
    EXPECT_LE(desc->bounds().bottom(), card->height());

    // Bottom padding matches top padding cleanly (no empty tail below text).
    const int bottom_pad = card->height() - desc->bounds().bottom();
    EXPECT_GE(bottom_pad, 4);
    EXPECT_LE(bottom_pad, 14);
  }

  // Both cards together stay well under 180pt so they fit above the fold.
  EXPECT_LE(group->GetHeightForWidth(kSidebarCardWidth), 176);
}

TEST_F(AuxSpaceSignInCardTest, AccessibilityRoleSelectionAndKeyboardBehavior) {
  int clicks = 0;
  int navigates = 0;
  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* card = widget->SetContentsView(std::make_unique<SpaceSignInCard>(
      base::BindLambdaForTesting([&](const ui::Event&) { ++clicks; }),
      base::BindLambdaForTesting([&]() { ++navigates; }),
      u"Separate sign-ins",
      u"Own logins, cookies, history, and extensions",
      /*pos_in_set=*/1));

  ui::AXNodeData data;
  card->GetViewAccessibility().GetAccessibleNodeData(&data);
  EXPECT_EQ(data.role, ax::mojom::Role::kRadioButton);
  EXPECT_EQ(data.GetCheckedState(), ax::mojom::CheckedState::kFalse);
  EXPECT_EQ(data.GetIntAttribute(ax::mojom::IntAttribute::kPosInSet), 1);
  EXPECT_EQ(data.GetIntAttribute(ax::mojom::IntAttribute::kSetSize), 2);

  card->SetSelected(true);
  EXPECT_EQ(card->GetFocusBehavior(), views::View::FocusBehavior::ALWAYS);
  data = ui::AXNodeData();
  card->GetViewAccessibility().GetAccessibleNodeData(&data);
  EXPECT_EQ(data.GetCheckedState(), ax::mojom::CheckedState::kTrue);

  card->SetSelected(false);
  EXPECT_EQ(card->GetFocusBehavior(),
            views::View::FocusBehavior::ACCESSIBLE_ONLY);

  // Return bubbles up to submit the create sheet.
  ui::KeyEvent enter(ui::EventType::kKeyPressed, ui::VKEY_RETURN, ui::EF_NONE);
  EXPECT_FALSE(card->OnKeyPressed(enter));

  // Arrow keys move selection between cards.
  ui::KeyEvent down(ui::EventType::kKeyPressed, ui::VKEY_DOWN, ui::EF_NONE);
  EXPECT_TRUE(card->OnKeyPressed(down));
  EXPECT_EQ(navigates, 1);

  // Space activates the card.
  ui::KeyEvent space(ui::EventType::kKeyPressed, ui::VKEY_SPACE, ui::EF_NONE);
  EXPECT_TRUE(card->OnKeyPressed(space));
  EXPECT_EQ(clicks, 1);
}

TEST_F(AuxSpaceSignInCardTest, MirrorsLayoutInRTLAndWrapsLongLabels) {
  base::test::ScopedRestoreICUDefaultLocale restore_locale("ar");
  ASSERT_TRUE(base::i18n::IsRTL());

  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* group = widget->SetContentsView(std::make_unique<views::View>());
  group
      ->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kVertical, gfx::Insets(), 6))
      ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);

  auto* arabic = group->AddChildView(std::make_unique<SpaceSignInCard>(
      views::Button::PressedCallback(), base::DoNothing(),
      u"تسجيلات دخول منفصلة",
      u"بيانات تسجيل الدخول وملفات تعريف الارتباط والسجل والإضافات الخاصة بك",
      /*pos_in_set=*/1));
  auto* long_de = group->AddChildView(std::make_unique<SpaceSignInCard>(
      views::Button::PressedCallback(), base::DoNothing(),
      u"Separate Anmeldungen für diesen Bereich",
      u"Eigene Anmeldungen, Cookies, Verlauf und Erweiterungen unabhängig nutzen",
      /*pos_in_set=*/2));
  arabic->SetSelected(true);
  long_de->SetSelected(false);

  constexpr int kSidebarCardWidth = 244;
  widget->SetBounds(gfx::Rect(0, 0, kSidebarCardWidth, 320));
  views::test::RunScheduledLayout(group);

  for (const SpaceSignInCard* card : {arabic, long_de}) {
    const views::Label* title = card->title_label_for_testing();
    const views::Label* desc = card->desc_label_for_testing();
    ASSERT_TRUE(title);
    ASSERT_TRUE(desc);
    EXPECT_EQ(card->width(), kSidebarCardWidth);
    EXPECT_GE(title->GetMirroredX(), 0);
    EXPECT_LE(title->GetMirroredBounds().right(), card->width());
    EXPECT_EQ(title->GetMirroredBounds().right(),
              desc->GetMirroredBounds().right());
    EXPECT_GT(desc->y(), title->bounds().bottom());
    EXPECT_LE(desc->bounds().bottom(), card->height());
  }
}

using AuxRtlViewsTest = views::ViewsTestBase;

TEST_F(AuxRtlViewsTest, FolderBoxMirrorsSurfaceUnderInRTL) {
  auto disable_animations = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_DISABLED);
  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* box = widget->SetContentsView(std::make_unique<AuxFolderBox>());
  auto* row = box->AddChildView(std::make_unique<views::View>());
  widget->SetBounds(gfx::Rect(0, 0, 240, 200));
  box->SetBounds(0, 0, 240, 200);
  // Box spans logical x=[20, 230]; indented child row spans logical x=[36, 230]
  // (indented 16px from the leading edge, sharing the trailing edge).
  row->SetBounds(36, 40, 194, 32);

  // LTR: box physical x=20, row physical x=36 -> box starts at x=-16 in row.
  box->PlaceBox(gfx::Rect(20, 40, 210, 80));
  const auto ltr_surface = box->SurfaceUnder(*row, gfx::Vector2dF());
  ASSERT_TRUE(ltr_surface.has_value());
  EXPECT_FLOAT_EQ(ltr_surface->rect.x(), -16.f);
  EXPECT_FLOAT_EQ(ltr_surface->rect.width(), 210.f);

  // RTL: logical trailing edge (230) mirrors to physical left edge (10) for
  // both box and row, so both share physical left x=10 -> box starts at x=0 in
  // row and extends +16px past the row's physical right edge.
  base::test::ScopedRestoreICUDefaultLocale restore_locale("ar");
  ASSERT_TRUE(base::i18n::IsRTL());
  box->PlaceBox(gfx::Rect(20, 40, 210, 80));
  const auto rtl_surface = box->SurfaceUnder(*row, gfx::Vector2dF());
  ASSERT_TRUE(rtl_surface.has_value());
  EXPECT_EQ(row->GetMirroredX(), 10);
  EXPECT_FLOAT_EQ(rtl_surface->rect.x(), 0.f);
  EXPECT_FLOAT_EQ(rtl_surface->rect.width(), 210.f);
}

TEST_F(AuxRtlViewsTest, CrossSectionDragPreviewMirrorsCarryBoundsInRTL) {
  base::test::ScopedRestoreICUDefaultLocale restore_locale("ar");
  ASSERT_TRUE(base::i18n::IsRTL());

  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* root = widget->SetContentsView(std::make_unique<views::View>());
  auto* preview =
      root->AddChildView(std::make_unique<CrossSectionDragPreview>());
  widget->SetBounds(gfx::Rect(100, 100, 280, 400));
  root->SetBounds(0, 0, 280, 400);

  // Physical source rect near the physical left of `root` (local x=12).
  gfx::Rect source_screen(12, 60, 180, 32);
  views::View::ConvertRectToScreen(root, &source_screen);
  gfx::Point pointer_screen = source_screen.CenterPoint();

  preview->Carry(u"Tab", ui::ImageModel(), source_screen,
                 CrossSectionDragPreview::Shape::kRow, pointer_screen,
                 CrossSectionDragPreview::Shape::kRow, gfx::Size(180, 32));

  // CrossSectionDragPreview expands outward by kShadowReach symmetrically, so
  // its mirrored (physical) center must match the carried card's physical
  // center at local x=12+90=102, not the unmirrored opposite side (280-102=178).
  EXPECT_EQ(preview->GetMirroredBounds().CenterPoint().x(), 12 + 90);
}

TEST_F(AuxRtlViewsTest, DownloadRingMirrorsUnseenDotInRTL) {
  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* host = widget->SetContentsView(std::make_unique<views::View>());
  DownloadRing ring(host);
  ring.Set(/*count=*/0, /*percentage=*/0, /*certain=*/true, /*unseen=*/true);

  const auto paint_and_sample = [&](int x, int y) {
    gfx::Canvas canvas(gfx::Size(32, 32), 1.0f, /*is_opaque=*/false);
    ring.Paint(&canvas, gfx::PointF(16.f, 16.f), SK_ColorBLACK, SK_ColorRED);
    return canvas.GetBitmap().getColor(x, y);
  };

  // LTR: unseen dot at (16 + 8, 16 - 8) = (24, 8).
  EXPECT_GT(SkColorGetA(paint_and_sample(24, 8)), 0u);
  EXPECT_EQ(SkColorGetA(paint_and_sample(8, 8)), 0u);

  // RTL: unseen dot mirrors to (16 - 8, 16 - 8) = (8, 8).
  base::test::ScopedRestoreICUDefaultLocale restore_locale("ar");
  ASSERT_TRUE(base::i18n::IsRTL());
  EXPECT_GT(SkColorGetA(paint_and_sample(8, 8)), 0u);
  EXPECT_EQ(SkColorGetA(paint_and_sample(24, 8)), 0u);
}

TEST_F(AuxRtlViewsTest, RoundedOmniboxListPaneAlignsToLeadingEdgeInRTL) {
  using Frame = RoundedOmniboxResultsFrame;
  const gfx::Rect screen(0, 25, 1440, 875);
  const gfx::Rect window(100, 25, 1200, 800);

  base::test::ScopedRestoreICUDefaultLocale restore_locale("ar");
  ASSERT_TRUE(base::i18n::IsRTL());

  // Field in the RTL sidebar (physical right): pane aligns to the field's right
  // (leading) edge and grows leftward.
  const gfx::Rect sidebar_field(1050, 60, 240, 36);
  gfx::Rect pane = Frame::ListPaneBounds(sidebar_field, window, screen);
  EXPECT_EQ(pane.right(), sidebar_field.right());
  EXPECT_EQ(pane.width(), Frame::kListPaneMinWidth);
  EXPECT_EQ(pane.y(), sidebar_field.bottom() + Frame::kListPaneGap);

  // Field in the center of the toolbar: still aligns to its right (leading) edge.
  const gfx::Rect center_field(650, 60, 300, 36);
  pane = Frame::ListPaneBounds(center_field, window, screen);
  EXPECT_EQ(pane.right(), center_field.right());
  EXPECT_EQ(pane.width(), Frame::kListPaneMinWidth);

  // Field near the physical left edge: falls back rightward so the pane stays
  // inside the window and screen.
  const gfx::Rect left_field(110, 60, 240, 36);
  pane = Frame::ListPaneBounds(left_field, window, screen);
  EXPECT_EQ(pane.x(), left_field.x());
  EXPECT_LE(pane.right(), window.right() - Frame::kListPaneMargin);
  EXPECT_EQ(pane.width(), Frame::kListPaneMinWidth);
}

#if BUILDFLAG(IS_MAC)
TEST_F(AuxRtlViewsTest, WindowControlsBoundsMirrorsXInRTL) {
  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                       views::Widget::InitParams::TYPE_WINDOW);
  widget->SetBounds(gfx::Rect(100, 100, 600, 400));
  const gfx::Rect ltr = frame_metrics::WindowControlsBounds(*widget);
  if (ltr.IsEmpty()) {
    GTEST_SKIP() << "Test widget has no standard traffic lights";
  }

  base::test::ScopedRestoreICUDefaultLocale restore_locale("ar");
  ASSERT_TRUE(base::i18n::IsRTL());
  const gfx::Rect rtl = frame_metrics::WindowControlsBounds(*widget);
  EXPECT_EQ(rtl.size(), ltr.size());
  EXPECT_EQ(rtl.y(), ltr.y());
  EXPECT_EQ(rtl.x(), widget->GetWindowBoundsInScreen().width() - ltr.right());
}
#endif

TEST_F(AuxRtlViewsTest,
       VerticalSidebarMergesNavigationRowWithoutLeadingControls) {
  // Normal LTR windowed: traffic lights on the leading edge supply leading_width.
  EXPECT_TRUE(VerticalTabStripRegionView::ShouldMergeAuxNavigationRow(
      /*has_navigation=*/true, /*leading_width=*/74, /*can_share=*/true,
      /*is_fullscreen=*/false, /*leading_controls=*/true));
  // Fullscreen: no leading controls in the row, still merges to show Space name.
  EXPECT_TRUE(VerticalTabStripRegionView::ShouldMergeAuxNavigationRow(
      /*has_navigation=*/true, /*leading_width=*/0, /*can_share=*/true,
      /*is_fullscreen=*/true, /*leading_controls=*/true));
  // macOS RTL windowed: traffic lights stay on the physical left (trailing edge
  // in RTL), so leading_controls is false and leading_width is 0 — must still
  // merge so the Space switcher ("Main ⌄") stays visible on the sidebar row.
  EXPECT_TRUE(VerticalTabStripRegionView::ShouldMergeAuxNavigationRow(
      /*has_navigation=*/true, /*leading_width=*/0, /*can_share=*/true,
      /*is_fullscreen=*/false, /*leading_controls=*/false));
  // Collapsed preview row or wrapped container cannot share the caption row.
  EXPECT_FALSE(VerticalTabStripRegionView::ShouldMergeAuxNavigationRow(
      /*has_navigation=*/true, /*leading_width=*/0, /*can_share=*/false,
      /*is_fullscreen=*/false, /*leading_controls=*/false));
  // Without a docked sidebar toolbar, nothing merges.
  EXPECT_FALSE(VerticalTabStripRegionView::ShouldMergeAuxNavigationRow(
      /*has_navigation=*/false, /*leading_width=*/0, /*can_share=*/true,
      /*is_fullscreen=*/false, /*leading_controls=*/false));
}

class ExposedLabel : public views::Label {
  METADATA_HEADER(ExposedLabel, views::Label)
 public:
  using views::Label::Label;
  gfx::Rect TextBounds() const { return GetTextBounds(); }
};
BEGIN_METADATA(ExposedLabel)
END_METADATA

TEST_F(AuxRtlViewsTest, SidebarRowLabelAlignsLatinTitleToLeadingEdgeInRTL) {
  base::test::ScopedRestoreICUDefaultLocale restore_locale("ar");
  ASSERT_TRUE(base::i18n::IsRTL());

  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* row = widget->SetContentsView(std::make_unique<views::View>());
  auto* layout = row->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 8), 8));
  auto* icon = row->AddChildView(std::make_unique<views::View>());
  icon->SetPreferredSize(gfx::Size(16, 16));
  auto* label = row->AddChildView(std::make_unique<ExposedLabel>(u"New Tab"));
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  layout->SetFlexForView(label, 1);

  widget->SetBounds(gfx::Rect(0, 0, 240, 32));
  views::test::RunScheduledLayout(row);

  // ALIGN_LEFT mirrors to ALIGN_RIGHT in RTL so Latin titles like "New Tab"
  // stay anchored right beside the favicon on the physical right instead of
  // jumping to the far physical left of the flex label.
  EXPECT_EQ(label->GetHorizontalAlignment(), gfx::ALIGN_RIGHT);
  EXPECT_GT(icon->GetMirroredX(), label->GetMirroredBounds().right());
  EXPECT_EQ(label->TextBounds().right(), label->width());
}

// Create a Space must breathe naturally on
// tall sidebars (977pt window -> ~900pt panel, 845pt -> ~768pt panel) while
// keeping both Sign-ins cards and Create/Cancel completely visible without
// clipping on compact 1024x768 macOS work-area windows (669pt window -> ~593pt
// panel) and SpaceCreatePane popups.
TEST_F(AuxSpaceSignInCardTest, VerticalRhythmRebalancesCompactAndTallLayouts) {
  const SpaceCreateLayoutMetrics tight = SpaceCreateLayoutMetricsForHeight(489);
  const SpaceCreateLayoutMetrics compact = SpaceCreateLayoutMetricsForHeight(560);
  const SpaceCreateLayoutMetrics medium = SpaceCreateLayoutMetricsForHeight(664);
  const SpaceCreateLayoutMetrics tall = SpaceCreateLayoutMetricsForHeight(796);
  const SpaceCreateLayoutMetrics ultra = SpaceCreateLayoutMetricsForHeight(1200);

  // Tight 1024x768 with Dock (~489pt viewport) compresses vertical padding so
  // both Sign-ins cards fit completely above Create Space with zero clipping.
  EXPECT_EQ(tight.form_top_inset, 6);
  EXPECT_EQ(tight.form_bottom_inset, 4);
  EXPECT_EQ(tight.section_top_gap, 6);
  EXPECT_EQ(tight.label_bottom_gap, 3);
  EXPECT_EQ(tight.card_pad_v, 5);
  EXPECT_EQ(tight.footer_top_gap, 6);
  EXPECT_EQ(tight.footer_button_gap, 2);
  EXPECT_EQ(tight.outer_bottom_inset, 4);

  // Standard compact (560pt viewport) matches build 774's exact compact floor.
  EXPECT_EQ(compact.form_top_inset, 8);
  EXPECT_EQ(compact.form_bottom_inset, 8);
  EXPECT_EQ(compact.icon_bottom_gap, 6);
  EXPECT_EQ(compact.title_bottom_gap, 2);
  EXPECT_EQ(compact.description_bottom_gap, 8);
  EXPECT_EQ(compact.section_top_gap, 8);
  EXPECT_EQ(compact.label_bottom_gap, 4);
  EXPECT_EQ(compact.swatch_row_gap, 4);
  EXPECT_EQ(compact.sign_in_card_gap, 6);
  EXPECT_EQ(compact.card_pad_v, 7);
  EXPECT_EQ(compact.footer_top_gap, 10);
  EXPECT_EQ(compact.footer_button_gap, 6);
  EXPECT_EQ(compact.outer_bottom_inset, 8);

  // Every rhythm establishes clear hierarchy: section gap >= 2x label gap.
  for (const auto& m : {tight, compact, medium, tall, ultra}) {
    EXPECT_GE(m.section_top_gap, m.label_bottom_gap * 2);
    EXPECT_GT(m.description_bottom_gap, m.title_bottom_gap);
    EXPECT_GE(m.swatch_row_gap, 4);
    EXPECT_GE(m.card_pad_v, 5);
  }

  // Tall 977pt sidebars spread sections out evenly instead of cramming at top.
  EXPECT_GT(tall.form_top_inset, compact.form_top_inset + 15);
  EXPECT_GT(tall.section_top_gap, compact.section_top_gap + 10);
  EXPECT_GT(tall.description_bottom_gap, compact.description_bottom_gap + 12);
  EXPECT_GT(tall.swatch_row_gap, compact.swatch_row_gap);
  EXPECT_GT(tall.sign_in_card_gap, compact.sign_in_card_gap);

  // Clamps cleanly on very tall displays so spacing never explodes.
  EXPECT_EQ(ultra, tall);

  // Monotonically non-decreasing across viewport heights for every metric.
  SpaceCreateLayoutMetrics prev = SpaceCreateLayoutMetricsForHeight(300);
  for (int h = 310; h <= 1000; h += 10) {
    const SpaceCreateLayoutMetrics cur = SpaceCreateLayoutMetricsForHeight(h);
    EXPECT_GE(cur.form_top_inset, prev.form_top_inset);
    EXPECT_GE(cur.form_bottom_inset, prev.form_bottom_inset);
    EXPECT_GE(cur.icon_bottom_gap, prev.icon_bottom_gap);
    EXPECT_GE(cur.title_bottom_gap, prev.title_bottom_gap);
    EXPECT_GE(cur.description_bottom_gap, prev.description_bottom_gap);
    EXPECT_GE(cur.section_top_gap, prev.section_top_gap);
    EXPECT_GE(cur.label_bottom_gap, prev.label_bottom_gap);
    EXPECT_GE(cur.swatch_row_gap, prev.swatch_row_gap);
    EXPECT_GE(cur.sign_in_card_gap, prev.sign_in_card_gap);
    EXPECT_GE(cur.card_pad_v, prev.card_pad_v);
    EXPECT_GE(cur.footer_top_gap, prev.footer_top_gap);
    EXPECT_GE(cur.footer_button_gap, prev.footer_button_gap);
    EXPECT_GE(cur.outer_bottom_inset, prev.outer_bottom_inset);
    EXPECT_GE(cur.section_top_gap, cur.label_bottom_gap * 2);
    prev = cur;
  }

  struct PanelMeasure {
    int form_h;
    int view_h;
    int share_bottom;
  };

  // Verify real Views layout across tight 1024x768 with Dock (593pt panel,
  // 0 extensions), standard compact (664pt), medium 845pt (768pt panel), and
  // tall 977pt (900pt panel) heights with real SpaceSignInCard widgets.
  auto measure_panel = [&](int panel_w, int panel_h, bool rtl, bool has_ext,
                           const std::u16string& sep_title,
                           const std::u16string& sep_desc,
                           const std::u16string& share_title,
                           const std::u16string& share_desc) -> PanelMeasure {
    auto widget =
        CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
    auto* root = widget->SetContentsView(std::make_unique<views::View>());
    const SpaceCreateLayoutMetrics m =
        SpaceCreateLayoutMetricsForHeight(std::max(0, panel_h - 104));
    auto* outer = root->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical,
        gfx::Insets::TLBR(0, 0, m.outer_bottom_inset, 0)));
    outer->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);

    auto* scroll = root->AddChildView(std::make_unique<views::ScrollView>());
    scroll->ClipHeightTo(0, 0);
    scroll->SetHorizontalScrollBarMode(views::ScrollView::ScrollBarMode::kDisabled);
    outer->SetFlexForView(scroll, 1);

    auto* form = scroll->SetContents(std::make_unique<views::View>());
    form->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical,
        gfx::Insets::TLBR(m.form_top_inset, 8, m.form_bottom_inset, 8)))
        ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);

    auto add_fixed = [&](int h, const gfx::Insets& margins) {
      auto* v = form->AddChildView(std::make_unique<views::View>());
      v->SetPreferredSize(gfx::Size(0, h));
      v->SetProperty(views::kMarginsKey, margins);
      return v;
    };
    // Match real macOS rendered control heights observed in live VM captures.
    add_fixed(42, gfx::Insets::TLBR(0, 0, m.icon_bottom_gap, 0));     // icon
    add_fixed(20, gfx::Insets::TLBR(0, 8, m.title_bottom_gap, 8));    // title
    add_fixed(38, gfx::Insets::TLBR(0, 8, m.description_bottom_gap, 8));  // desc
    add_fixed(40, gfx::Insets());                                      // name
    const gfx::Insets label_m =
        gfx::Insets::TLBR(m.section_top_gap, 8, m.label_bottom_gap, 8);
    add_fixed(18, label_m);                                            // Color
    add_fixed(56 + m.swatch_row_gap, gfx::Insets::VH(0, 4));           // swatches
    add_fixed(18, label_m);                                            // Mode
    add_fixed(40, gfx::Insets());                                      // combobox
    add_fixed(18, label_m);                                            // Sign-ins

    auto* cards = form->AddChildView(std::make_unique<views::View>());
    cards->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets(),
        m.sign_in_card_gap))
        ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
    auto* sep = cards->AddChildView(std::make_unique<SpaceSignInCard>(
        views::Button::PressedCallback(), base::DoNothing(),
        sep_title, sep_desc, 1));
    auto* share = cards->AddChildView(std::make_unique<SpaceSignInCard>(
        views::Button::PressedCallback(), base::DoNothing(),
        share_title, share_desc, 2));
    sep->SetVerticalPadding(m.card_pad_v);
    share->SetVerticalPadding(m.card_pad_v);
    sep->SetSelected(true);

    if (has_ext) {
      add_fixed(18, label_m);                                          // Extensions
      add_fixed(24, gfx::Insets::VH(0, 8));                            // 1 ext
    }

    auto* create = root->AddChildView(std::make_unique<views::View>());
    create->SetPreferredSize(gfx::Size(0, 40));
    create->SetProperty(
        views::kMarginsKey,
        gfx::Insets::TLBR(m.footer_top_gap, 8, m.footer_button_gap, 8));
    auto* cancel = root->AddChildView(std::make_unique<views::View>());
    cancel->SetPreferredSize(gfx::Size(0, 40));
    cancel->SetProperty(views::kMarginsKey, gfx::Insets::VH(0, 8));

    widget->SetBounds(gfx::Rect(0, 0, panel_w, panel_h));
    views::test::RunScheduledLayout(root);

    // Pinned Create & Cancel buttons always remain completely inside the panel.
    EXPECT_GE(create->y(), scroll->bounds().bottom());
    EXPECT_LE(cancel->bounds().bottom(), panel_h);
    // Both Sign-ins cards stay intact inside the form without clipping.
    EXPECT_GT(share->y(), sep->bounds().bottom());
    EXPECT_LE(share->bounds().bottom(), cards->height());
    if (rtl) {
      EXPECT_EQ(sep->title_label_for_testing()->GetMirroredBounds().right(),
                sep->desc_label_for_testing()->GetMirroredBounds().right());
    }
    return {form->height(), scroll->height(), cards->y() + share->bounds().bottom()};
  };

  // Real 1024x768 macOS work-area window with Dock (~669pt window -> 593pt
  // panel, fresh profile with 0 Web Store extensions): BOTH Sign-ins cards fit
  // completely inside the scroll viewport with zero clipping behind Create!
  const PanelMeasure dock_1024 = measure_panel(
      260, 593, /*rtl=*/false, /*has_ext=*/false, u"Separate sign-ins",
      u"Own logins, cookies, history, and extensions", u"Share with Main",
      u"Same logins, cookies, history, and extensions");
  EXPECT_LE(dock_1024.share_bottom, dock_1024.view_h);
  EXPECT_LE(dock_1024.form_h, dock_1024.view_h);

  // Compact 1024x768 fullscreen / 1280x800 (680pt panel, +1 ext): fits cleanly.
  const PanelMeasure compact_panel = measure_panel(
      260, 680, /*rtl=*/false, /*has_ext=*/true, u"Separate sign-ins",
      u"Own logins, cookies, history, and extensions", u"Share with Main",
      u"Same logins, cookies, history, and extensions");
  EXPECT_LE(compact_panel.share_bottom, compact_panel.view_h);
  EXPECT_LE(compact_panel.form_h, compact_panel.view_h);

  // Medium-tall 1440x960 (845pt window -> 768pt panel): balanced spread.
  const PanelMeasure medium_panel = measure_panel(
      260, 768, /*rtl=*/false, /*has_ext=*/false, u"Separate sign-ins",
      u"Own logins, cookies, history, and extensions", u"Share with Main",
      u"Same logins, cookies, history, and extensions");
  EXPECT_GT(medium_panel.form_h, dock_1024.form_h + 70);
  EXPECT_LE(medium_panel.form_h, medium_panel.view_h);

  // Tall 977pt window (~900pt panel, +1 ext): form fills >=80% of viewport
  // cleanly without dead-space cramping or spilling past the viewport.
  const PanelMeasure tall_panel = measure_panel(
      295, 900, /*rtl=*/false, /*has_ext=*/true, u"Separate sign-ins",
      u"Own logins, cookies, history, and extensions", u"Share with Main",
      u"Same logins, cookies, history, and extensions");
  EXPECT_GT(tall_panel.form_h, compact_panel.form_h + 100);
  EXPECT_LE(tall_panel.form_h, tall_panel.view_h);
  EXPECT_GE(tall_panel.form_h * 100 / tall_panel.view_h, 80);

  // RTL Arabic and long German labels lay out without clipping footer.
  {
    base::test::ScopedRestoreICUDefaultLocale restore_locale("ar");
    ASSERT_TRUE(base::i18n::IsRTL());
    const PanelMeasure rtl_panel = measure_panel(
        295, 900, /*rtl=*/true, /*has_ext=*/true, u"تسجيلات دخول منفصلة",
        u"بيانات تسجيل الدخول وملفات تعريف الارتباط والسجل والإضافات الخاصة بك",
        u"المشاركة مع الرئيسية",
        u"نفس تسجيلات الدخول وملفات تعريف الارتباط والسجل والإضافات");
    EXPECT_GT(rtl_panel.form_h, 0);
    EXPECT_LE(rtl_panel.form_h, rtl_panel.view_h);
  }
  {
    const PanelMeasure de_panel = measure_panel(
        260, 680, /*rtl=*/false, /*has_ext=*/true,
        u"Separate Anmeldungen für diesen Bereich",
        u"Eigene Anmeldungen, Cookies, Verlauf und Erweiterungen unabhängig nutzen",
        u"Mit Hauptbereich teilen",
        u"Dieselben Anmeldungen, Cookies, Verlauf und Erweiterungen verwenden");
    EXPECT_GT(de_panel.form_h, 0);
    EXPECT_GT(de_panel.view_h, 0);
  }
}

class AuxMockTimeViewsTest : public views::ViewsTestBase {
 public:
  AuxMockTimeViewsTest()
      : views::ViewsTestBase(base::test::TaskEnvironment::TimeSource::MOCK_TIME) {}
};

// Capture Card Copy confirmation animates to
// a checkmark, re-triggers cleanly on repeat clicks, resets after 1.5s, clears
// immediately on swatch change, and snaps cleanly under Reduce Motion.
TEST_F(AuxMockTimeViewsTest, CaptureConfirmStateAnimatesReTriggersAndRespectsReduceMotion) {
  int updates = 0;
  int state_changes = 0;
  CaptureConfirmState state(
      base::BindLambdaForTesting([&]() { ++updates; }),
      base::BindLambdaForTesting([&]() { ++state_changes; }));

  // Initial resting state shows only the base Copy icon.
  EXPECT_FALSE(state.confirmed());
  EXPECT_DOUBLE_EQ(state.progress(), 0.0);
  auto rest = state.CurrentBlend();
  EXPECT_DOUBLE_EQ(rest.base_alpha, 1.0);
  EXPECT_DOUBLE_EQ(rest.confirmed_alpha, 0.0);
  EXPECT_DOUBLE_EQ(rest.well_alpha, 0.0);

  // Trigger with animations enabled: starts at 0 and animates smoothly to 1.
  {
    auto enable_rich = gfx::AnimationTestApi::SetRichAnimationRenderMode(
        gfx::Animation::RichAnimationRenderMode::FORCE_ENABLED);
    state.Trigger(base::Milliseconds(1500), /*animate=*/true);
    EXPECT_TRUE(state.confirmed());
    EXPECT_EQ(state_changes, 1);
    EXPECT_GT(updates, 0);

    // Advance past the 200ms entrance transition.
    task_environment()->FastForwardBy(base::Milliseconds(250));
    EXPECT_TRUE(state.confirmed());
    EXPECT_DOUBLE_EQ(state.progress(), 1.0);
    const auto shown = state.CurrentBlend();
    EXPECT_DOUBLE_EQ(shown.base_alpha, 0.0);
    EXPECT_DOUBLE_EQ(shown.confirmed_alpha, 1.0);
    EXPECT_FLOAT_EQ(shown.confirmed_scale, 1.0f);
    EXPECT_DOUBLE_EQ(shown.well_alpha, 1.0);

    // Repeat click at t=1000ms restarts pulse and extends hold by another 1500ms.
    task_environment()->FastForwardBy(base::Milliseconds(750));
    EXPECT_TRUE(state.confirmed());
    state.Trigger(base::Milliseconds(1500), /*animate=*/true);
    EXPECT_TRUE(state.confirmed());
    EXPECT_DOUBLE_EQ(state.progress(), 0.0);
    task_environment()->FastForwardBy(base::Milliseconds(1000));
    EXPECT_TRUE(state.confirmed());
    EXPECT_DOUBLE_EQ(state.progress(), 1.0);

    // After the full 1500ms hold + 180ms exit fade, cleanly back to Copy icon.
    task_environment()->FastForwardBy(base::Milliseconds(750));
    EXPECT_FALSE(state.confirmed());
    EXPECT_DOUBLE_EQ(state.progress(), 0.0);
    const auto done = state.CurrentBlend();
    EXPECT_DOUBLE_EQ(done.base_alpha, 1.0);
    EXPECT_DOUBLE_EQ(done.confirmed_alpha, 0.0);

    // Clear() immediately cancels mid-hold (e.g. when switching style swatches).
    state.Trigger(base::Milliseconds(1500), /*animate=*/true);
    task_environment()->FastForwardBy(base::Milliseconds(250));
    EXPECT_TRUE(state.confirmed());
    state.Clear();
    EXPECT_FALSE(state.confirmed());
    EXPECT_DOUBLE_EQ(state.progress(), 0.0);
  }

  // Reduce Motion (animate=false): snaps directly to checkmark and back.
  state.Trigger(base::Milliseconds(1500), /*animate=*/false);
  EXPECT_TRUE(state.confirmed());
  EXPECT_DOUBLE_EQ(state.progress(), 1.0);
  const auto reduced = state.CurrentBlend();
  EXPECT_DOUBLE_EQ(reduced.base_alpha, 0.0);
  EXPECT_DOUBLE_EQ(reduced.confirmed_alpha, 1.0);
  EXPECT_FLOAT_EQ(reduced.confirmed_scale, 1.0f);

  task_environment()->FastForwardBy(base::Milliseconds(1500));
  EXPECT_FALSE(state.confirmed());
  EXPECT_DOUBLE_EQ(state.progress(), 0.0);
}

class SimpleButton : public views::Button {
  METADATA_HEADER(SimpleButton, views::Button)
 public:
  SimpleButton() : views::Button(views::Button::PressedCallback()) {}
};
BEGIN_METADATA(SimpleButton)
END_METADATA

// ShortcutTip must immediately dismiss and
// stay suppressed while a hover popup / running-chats card / anchored Aux
// bubble is visible so tooltips can never paint over readable popup text.
TEST_F(AuxMockTimeViewsTest, ShortcutTipSuppressedWhilePopupIsVisible) {
  auto disable_animations = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_DISABLED);

  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  auto* footer = widget->SetContentsView(std::make_unique<views::View>());
  auto* agent = footer->AddChildView(std::make_unique<SimpleButton>());
  agent->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
  widget->SetBounds(gfx::Rect(100, 100, 260, 48));
  footer->SetBounds(0, 0, 260, 48);
  agent->SetBounds(116, 10, 28, 28);
  widget->Show();

  ShortcutTip& tip = ShortcutTip::Install(*agent, u"Ask Aux");
  tip.SetKeys(ui::Accelerator(ui::VKEY_E, ui::EF_CONTROL_DOWN | ui::EF_COMMAND_DOWN));

  auto send_mouse = [&](ui::EventType type) {
    ui::MouseEvent ev(type, gfx::Point(14, 14), gfx::Point(230, 124),
                      base::TimeTicks::Now(), 0, 0);
    ui::Event::DispatcherApi(&ev).set_target(agent);
    static_cast<ui::EventHandler*>(&tip)->OnMouseEvent(&ev);
  };

  // Baseline: hovering the Agent button shows the shortcut tip after hover intent.
  send_mouse(ui::EventType::kMouseEntered);
  EXPECT_TRUE(tip.IsPendingForTesting());
  task_environment()->FastForwardBy(
      base::Milliseconds(frame_metrics::kHoverIntentMs + 50));
  EXPECT_TRUE(tip.IsShowingForTesting());

  // Opening the running-chats / "No running chats" card on the footer
  // immediately dismisses the visible tip and blocks re-showing on hover/focus.
  {
    ShortcutTip::ScopedSuppression card_open(*footer);
    EXPECT_TRUE(tip.IsSuppressed());
    EXPECT_FALSE(tip.IsShowingForTesting());
    EXPECT_FALSE(tip.IsPendingForTesting());

    // Pointer leaving and re-entering while the card is open must NOT show tip.
    send_mouse(ui::EventType::kMouseExited);
    send_mouse(ui::EventType::kMouseEntered);
    EXPECT_FALSE(tip.IsPendingForTesting());
    task_environment()->FastForwardBy(
        base::Milliseconds(frame_metrics::kHoverIntentMs + 200));
    EXPECT_FALSE(tip.IsShowingForTesting());

    // Keyboard focus traversal while the card is open must NOT show tip either.
    widget->GetFocusManager()->AdvanceFocus(/*reverse=*/false);
    task_environment()->FastForwardBy(
        base::Milliseconds(frame_metrics::kHoverIntentMs + 200));
    EXPECT_FALSE(tip.IsShowingForTesting());
  }

  // Once the popup closes, suppression lifts and hover works normally again.
  EXPECT_FALSE(tip.IsSuppressed());
  send_mouse(ui::EventType::kMouseExited);
  send_mouse(ui::EventType::kMouseEntered);
  task_environment()->FastForwardBy(
      base::Milliseconds(frame_metrics::kHoverIntentMs + 50));
  EXPECT_TRUE(tip.IsShowingForTesting());

  // Anchored CreateAuxBubble automatically suppresses tips on its anchor view
  // for the bubble's lifetime and restores them once closed.
  auto bubble = std::make_unique<views::BubbleDialogDelegate>(
      agent, views::BubbleBorder::BOTTOM_CENTER);
  bubble->SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
  bubble->SetContentsView(std::make_unique<views::View>());
  views::Widget* bubble_widget = CreateAuxBubble(std::move(bubble));
  EXPECT_TRUE(tip.IsSuppressed());
  EXPECT_FALSE(tip.IsShowingForTesting());

  bubble_widget->CloseNow();
  EXPECT_FALSE(tip.IsSuppressed());

  // SetPopupToggle suppresses tips on its toggle anchor even for unanchored
  // rect-positioned popups, and releases suppression when the popup closes.
  auto rect_popup = std::make_unique<views::BubbleDialogDelegate>(
      nullptr, views::BubbleBorder::BOTTOM_CENTER);
  rect_popup->SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
  rect_popup->SetAnchorRect(agent->GetBoundsInScreen());
  rect_popup->set_parent_window(widget->GetNativeView());
  rect_popup->SetContentsView(std::make_unique<views::View>());
  views::Widget* popup_widget = CreateAuxBubble(std::move(rect_popup));
  SetPopupToggle(*agent, *popup_widget);
  EXPECT_TRUE(tip.IsSuppressed());
  popup_widget->CloseNow();
  EXPECT_FALSE(tip.IsSuppressed());
}

}  // namespace
}  // namespace aux
