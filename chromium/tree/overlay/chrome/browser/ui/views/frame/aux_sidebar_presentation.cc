// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_sidebar_presentation.h"

#include <algorithm>
#include <cmath>

#include "cc/paint/paint_flags.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"
#include "chrome/browser/ui/views/tabs/common/pinned_tab_container_view.h"
#include "chrome/browser/ui/views/tabs/dragging/drag_session_data.h"
#include "chrome/browser/ui/views/tabs/dragging/tab_drag_context.h"
#include "chrome/browser/ui/views/tabs/dragging/tab_drag_controller.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_pinned_tab_entries_view.h"
#include "components/tabs/public/tab_interface.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {

namespace {

constexpr int kPinnedMarginTop = 4;
constexpr int kPinnedMarginBottom = 8;
constexpr int kEmptyPinnedDropHeight = 52;

constexpr SkColor kLightDividerColor = SkColorSetARGB(0x1A, 0x0A, 0x0A, 0x0A);
constexpr SkColor kDarkDividerColor = SkColorSetARGB(0x1A, 0xFA, 0xFA, 0xFA);

}  // namespace

AuxSectionDivider::AuxSectionDivider() {
  SetPreferredSize(gfx::Size(0, 1));
  SetCanProcessEventsWithinSubtree(false);
  SetVisible(false);
}

AuxSectionDivider::~AuxSectionDivider() = default;

void AuxSectionDivider::OnPaint(gfx::Canvas* canvas) {
  gfx::ScopedCanvas scoped(canvas);
  // The divider paints only inside a widget, whose theme tints the ink.
  const bool dark =
      GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
  cc::PaintFlags flags;
  flags.setAntiAlias(false);
  flags.setColor(aux_theme::SidebarForeground(
      GetWidget()->GetCurrentColorProviderKey(), GetColorProvider(),
      dark ? kDarkDividerColor : kLightDividerColor));
  const float scale = canvas->UndoDeviceScaleFactor();
  // A half-DIP hairline, at least one device pixel, on whole device pixels
  // around the middle of the view.
  const float thickness = std::ceil(scale * 0.5f);
  const float top =
      std::floor((static_cast<float>(height()) * scale - thickness) / 2);
  canvas->DrawRect(
      gfx::RectF(0.0f, top, static_cast<float>(width()) * scale, thickness),
      flags);
}

void AuxSectionDivider::OnThemeChanged() {
  views::View::OnThemeChanged();
  SchedulePaint();
}

BEGIN_METADATA(AuxSectionDivider)
END_METADATA

SidebarSectionPresentation CalculateSidebarSectionPresentation(
    const ProfilePreviewAdmission& admission,
    int actual_region_width,
    bool bookmarks_enabled,
    bool bookmark_has_contents) {
  const bool compact = !admission.AdmitsProfilePreview(actual_region_width);
  // While the collapse animates, or the sidebar is expanding out of its
  // collapsed state, the sections stay mounted even when the region is too
  // narrow to admit them at full size.
  const bool content_visible = !compact || admission.collapse_animating() ||
                               admission.expanding_from_collapsed();
  const bool bookmarks_visible = content_visible && bookmarks_enabled;
  const bool divider_visible = bookmarks_visible && bookmark_has_contents;
  return {
      .compact = compact,
      .content_visible = content_visible,
      .bookmarks_visible = bookmarks_visible,
      .divider_visible = divider_visible,
  };
}

PinnedPresentation CalculateAuxPinnedPresentation(
    const TabStripModel& model,
    const PinnedTabContainerView& pinned,
    const VerticalPinnedTabEntriesView* saved_entries,
    const AuxOrganizationWindowController* organization,
    const ProfilePreviewAdmission& admission,
    int actual_region_width,
    bool source839) {
  if (!admission.AdmitsProfilePreview(actual_region_width)) {
    return {.visible = false, .show_empty_placeholder = false};
  }
  bool has_visible_pin = false;
  for (int i = 0; i < model.count(); ++i) {
    const tabs::TabInterface* tab = model.GetTabAtIndex(i);
    if (!tab || !tab->IsPinned()) {
      continue;
    }
    if (saved_entries && saved_entries->RepresentsTab(*tab)) {
      continue;
    }
    if (organization && (organization->IsPinOfAnotherSpace(*tab) ||
                         organization->IsPinInFolder(*tab))) {
      continue;
    }
    has_visible_pin = true;
  }
  return {
      .visible = has_visible_pin || source839,
      // The drop placeholder stands in only while the container holds no
      // pinned tab views at all.
      .show_empty_placeholder = source839 && pinned.children().empty(),
  };
}

void ApplyAuxPinnedPresentation(PinnedTabContainerView& pinned,
                                PinnedPresentation presentation) {
  pinned.SetShowEmptyPlaceholder(presentation.show_empty_placeholder);
  pinned.SetVisible(presentation.visible);
  pinned.SetProperty(
      views::kFlexBehaviorKey,
      views::FlexSpecification(views::MinimumFlexSizeRule::kPreferred)
          .WithOrder(1)
          .WithWeight(1)
          .WithAlignment(views::LayoutAlignment::kStretch));
  pinned.SetProperty(
      views::kMarginsKey,
      presentation.visible
          ? gfx::Insets::TLBR(kPinnedMarginTop, frame_metrics::Gutter(),
                              kPinnedMarginBottom, frame_metrics::Gutter())
          : gfx::Insets());
}

gfx::Rect GetAuxEmptyPinnedDropBounds(const views::View& region,
                                      const views::ScrollView* scroll,
                                      const PinnedTabContainerView& pinned) {
  if (!scroll) {
    return gfx::Rect();
  }
  const gfx::Rect region_bounds = region.GetBoundsInScreen();
  const gfx::Rect scroll_bounds = scroll->GetBoundsInScreen();
  const int top = (pinned.GetVisible() && pinned.width() > 0 &&
                    pinned.height() > 0)
                      ? pinned.GetBoundsInScreen().y() - kPinnedMarginTop
                      : scroll_bounds.y();
  return gfx::Rect(region_bounds.x(), top, region_bounds.width(),
                   kEmptyPinnedDropHeight);
}

bool CalculateAuxEmptyPinnedDropActive(TabDragContext* drag_context,
                                       const PinnedTabContainerView& pinned,
                                       const views::View& region,
                                       const views::ScrollView* scroll,
                                       const gfx::Point& point_in_screen) {
  // Without the scroll body there is no empty pinned area to drop into.
  if (!scroll || !drag_context) {
    return false;
  }
  TabDragController* controller = drag_context->GetDragController();
  // Only a live drag attached to this strip can drop into its pins.
  if (!controller || !controller->active() ||
      controller->attached_context() != drag_context) {
    return false;
  }
  const DragSessionData& session = controller->GetSessionData();
  if (session.tab_drag_data_.empty() || session.group_header_id().has_value()) {
    return false;
  }
  const TabStripModel* model = drag_context->GetTabStripModel();
  if (!model) {
    return false;
  }
  bool has_tab = false;
  for (const TabDragData& item : session.tab_drag_data_) {
    if (item.pinned) {
      return false;
    }
    if (!item.contents) {
      continue;
    }
    const int index = model->GetIndexOfWebContents(item.contents);
    if (index == TabStripModel::kNoTab) {
      return false;
    }
    // A tab in a group leaves with its group, never alone into the pins.
    const tabs::TabInterface* tab = model->GetTabAtIndex(index);
    if (!tab || tab->GetGroup().has_value()) {
      return false;
    }
    has_tab = true;
  }
  return has_tab && GetAuxEmptyPinnedDropBounds(region, scroll, pinned)
                        .Contains(point_in_screen);
}

drag_math::Sections GetAuxSidebarDragSections(
    const views::View& region,
    const views::ScrollView& body,
    const views::View* bookmarks,
    const views::View* tabs,
    const VerticalPinnedTabEntriesView& pins) {
  drag_math::Sections sections;
  const gfx::Rect body_bounds = body.GetBoundsInScreen();
  if (bookmarks && bookmarks->IsDrawn()) {
    sections.bookmarks =
        gfx::IntersectRects(bookmarks->GetBoundsInScreen(), body_bounds);
  }
  if (tabs && tabs->IsDrawn()) {
    sections.tabs = gfx::IntersectRects(tabs->GetBoundsInScreen(), body_bounds);
  }
  // The tiles, and the pinned folders that share their section.
  const views::View* pins_section = &pins;
  while (pins_section->parent() && pins_section->parent() != &region) {
    pins_section = pins_section->parent();
  }
  if (pins_section->IsDrawn()) {
    sections.pins = pins_section->GetBoundsInScreen();
  }
  // Nothing pinned yet: the first pin goes at the top of the sidebar, so
  // everything above the list is Pins.
  if (!pins.HasSavedEntries()) {
    const gfx::Rect region_bounds = region.GetBoundsInScreen();
    const gfx::Rect strip(region_bounds.x(), region_bounds.y(),
                          region_bounds.width(),
                          std::max(0, body_bounds.y() - region_bounds.y()));
    sections.pins.Union(strip);
  }
  return sections;
}

}  // namespace aux
