// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_PRESENTATION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_PRESENTATION_H_
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"
class PinnedTabContainerView;
class TabStripModel;
class TabDragContext;
namespace views { class ScrollView; }
class VerticalPinnedTabEntriesView;
namespace aux {
class AuxOrganizationWindowController;
class ProfilePreviewAdmission;
// A noninteractive divider with a preferred height of one pixel.
// The parent sets its width and shows it when needed.
class AuxSectionDivider final : public views::View {
  METADATA_HEADER(AuxSectionDivider, views::View)
 public:
  AuxSectionDivider();
  ~AuxSectionDivider() override;
  void OnPaint(gfx::Canvas*) override;
  void OnThemeChanged() override;
};
struct SidebarSectionPresentation {
  bool compact;
  bool content_visible;
  bool bookmarks_visible;
  bool divider_visible;
  bool operator==(const SidebarSectionPresentation&) const = default;
};
// Read installation, preference and content state from their owners.
// Compact geometry and a visually collapsed sidebar are independent.
SidebarSectionPresentation CalculateSidebarSectionPresentation(
    const ProfilePreviewAdmission&, int actual_region_width,
    bool bookmarks_enabled, bool bookmark_has_contents);
struct PinnedPresentation {
  bool visible;
  bool show_empty_placeholder;
  bool operator==(const PinnedPresentation&) const = default;
};
// The region tracks whether a drag should show a placeholder. It
// always has a pinned tab container, even when it has no saved
// entries to display.
PinnedPresentation CalculateAuxPinnedPresentation(const TabStripModel&,
    const PinnedTabContainerView&, const VerticalPinnedTabEntriesView*,
    const AuxOrganizationWindowController*,
    const ProfilePreviewAdmission&, int actual_region_width, bool source839);
void ApplyAuxPinnedPresentation(PinnedTabContainerView&, PinnedPresentation);
// Return the view bounds in screen coordinates.
gfx::Rect GetAuxEmptyPinnedDropBounds(const views::View& region, const views::ScrollView*,
                                     const PinnedTabContainerView&);
// Update the placeholder from the region’s drag target query.
// Use the region’s current drag context after checking for publication
// and saved entries. Clear it on drag exit and teardown.
bool CalculateAuxEmptyPinnedDropActive(TabDragContext*,
    const PinnedTabContainerView&, const views::View& region, const views::ScrollView*,
    const gfx::Point& point_in_screen);
// The sidebar's lists as a dragged row or pin finds them
// (drag_math::SectionAt): Pins (the tiles and the pinned folders under them),
// Bookmarks and Tabs on screen, each only where it shows. With nothing pinned,
// the strip above the list stands in for Pins, which appear there once a drag
// reaches it. `bookmarks` is null while that section is closed or takes no
// drops; `tabs` while there is no tab list.
drag_math::Sections GetAuxSidebarDragSections(const views::View& region,
    const views::ScrollView& body, const views::View* bookmarks,
    const views::View* tabs, const VerticalPinnedTabEntriesView& pins);
}  // namespace aux
#endif
