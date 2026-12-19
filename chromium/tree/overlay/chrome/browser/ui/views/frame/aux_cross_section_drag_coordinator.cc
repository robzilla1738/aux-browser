// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_coordinator.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <optional>
#include <utility>
#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/numerics/clamped_math.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/uuid.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_bookmark_tab_representation.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_drag_hint.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_pin_conversion.h"
#include "chrome/browser/ui/views/frame/aux_bookmarks_section.h"
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_preview.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_organization_tree_view.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"
#include "chrome/browser/ui/views/frame/aux_saved_pin_bookmark_conversion.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_presentation.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"
#include "chrome/browser/ui/views/frame/tab_strip_region_view.h"
#include "chrome/browser/ui/views/tabs/common/pinned_tab_container_view.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_pinned_tab_entries_view.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "base/strings/utf_string_conversions.h"
#include "cc/paint/paint_flags.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/window_open_disposition.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/view_tracker.h"

namespace aux {
namespace {
using Shape = CrossSectionDragPreview::Shape;
// Lights the tab list while a bookmark or pin is carried over it: dropped
// there it is a plain tab again. The soft surface a folder's box has, with
// the hairline a pin's waiting place has.
class TabsDropHighlight final : public views::View {
  METADATA_HEADER(TabsDropHighlight, views::View)
 public:
  TabsDropHighlight() {
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    layer()->SetOpacity(0.f);
    SetCanProcessEventsWithinSubtree(false);
    SetProperty(views::kViewIgnoredByLayoutKey, true);
  }
  void SetShown(bool shown) {
    const float opacity = shown ? 1.f : 0.f;
    if (layer()->GetTargetOpacity() == opacity) return;
    if (!gfx::Animation::ShouldRenderRichAnimation() || gfx::Animation::PrefersReducedMotion()) {
      layer()->GetAnimator()->StopAnimating();
      layer()->SetOpacity(opacity);
      return;
    }
    ui::ScopedLayerAnimationSettings settings(layer()->GetAnimator());
    settings.SetTransitionDuration(base::Milliseconds(150));
    settings.SetTweenType(gfx::Tween::EASE_OUT);
    settings.SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
    layer()->SetOpacity(opacity);
  }
  void OnPaint(gfx::Canvas* canvas) override {
    if (!GetWidget()) return;
    const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    const SkColor ink = SidebarInk(*this, dark ? SK_ColorWHITE : SK_ColorBLACK);
    gfx::RectF rect(GetLocalBounds());
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(SkColorSetA(ink, dark ? 0x1a : 0x0d));
    canvas->DrawRoundRect(rect, kRadius, flags);
    rect.Inset(0.5f);
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setStrokeWidth(1);
    flags.setColor(SkColorSetA(ink, dark ? 0x33 : 0x26));
    canvas->DrawRoundRect(rect, kRadius - 0.5f, flags);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    SchedulePaint();
  }

 private:
  // A folder's box's corner.
  static constexpr float kRadius = 12;
};
BEGIN_METADATA(TabsDropHighlight)
END_METADATA
}  // namespace

class CrossSectionDragCoordinator::Impl {
 public:
  Impl(BrowserWindowInterface& browser,
       views::View& region,
       AuxBookmarksSection& section,
       views::View& tabs_section,
       AuxOrganizationTreeView* tabs_tree,
       VerticalPinnedTabEntriesView& pins,
       views::View& outer_scroll,
       PinnedTabContainerView* live_pins,
       ProfilePreviewAdmission& admission,
       CrossSectionDragPreview& preview,
       Delegate& delegate)
      : browser_(browser.GetWeakPtr()),
        profile_(browser.GetProfile()),
        tab_model_(browser.GetTabStripModel()),
        delegate_(delegate),
        region_(&region),
        section_(&section),
        bookmarks_(section.bookmarks_view()),
        tabs_section_(&tabs_section),
        tabs_tree_(tabs_tree),
        pins_(&pins),
        outer_scroll_(&outer_scroll),
        live_pins_(live_pins),
        preview_(&preview),
        admission_(admission.GetWeakPtr()),
        hint_(region) {
    CHECK(profile_ && tab_model_ && Bookmarks());
    CHECK(preview.parent() == &region);
    Pins()->SetEntryDragCallbacks(
        base::BindRepeating(
            [](base::WeakPtr<Impl> owner,
               const VerticalPinnedTabEntriesView::EntryDragData& data,
               const gfx::Rect& source,
               const gfx::Point& pointer) -> std::optional<gfx::Rect> {
              return owner ? owner->SavedUpdate(data, source, pointer)
                           : std::nullopt;
            },
            weak_.GetWeakPtr()),
        base::BindRepeating(
            [](base::WeakPtr<Impl> owner,
               const VerticalPinnedTabEntriesView::EntryDragData& data,
               base::OnceCallback<void(bool)> done) {
              if (owner) owner->SavedFinish(data, std::move(done));
              else std::move(done).Run(false);
            },
            weak_.GetWeakPtr()),
        base::BindRepeating(&Impl::SavedCleanup, weak_.GetWeakPtr()));
    Bookmarks()->SetDragCallbacks(
        base::BindRepeating(
            [](base::WeakPtr<Impl> owner, const bookmarks::BookmarkNode* node,
               const ui::ImageModel& image, const gfx::Rect& source,
               const gfx::Point& pointer) {
              return owner ? owner->BookmarkUpdate(node, image, source, pointer)
                           : BookmarkDragRoute::kList;
            },
            weak_.GetWeakPtr()),
        base::BindRepeating(&Impl::BookmarkFinish, weak_.GetWeakPtr()),
        base::BindRepeating(&Impl::BookmarkCleanup, weak_.GetWeakPtr()),
        base::BindRepeating(
            [](base::WeakPtr<Impl> owner, const gfx::Rect& slot, bool dropped,
               base::OnceClosure landed) {
              if (owner) owner->BookmarkLand(slot, dropped, std::move(landed));
              else if (landed) std::move(landed).Run();
            },
            weak_.GetWeakPtr()));
    Bookmarks()->SetProjectionChangedCallback(
        base::BindRepeating(&Impl::ProjectionChanged, weak_.GetWeakPtr()));
    Bookmarks()->SetTabsDropCallback(
        base::BindRepeating(
            [](base::WeakPtr<Impl> owner, const bookmarks::BookmarkNode& node,
               const gfx::Point& pointer) {
              return owner && owner->BookmarkToTabs(node, pointer);
            },
            weak_.GetWeakPtr()));
  }
  ~Impl() { Retire(); }
  void Retire() {
    if (retired_)
      return;
    retired_ = true;
    weak_.InvalidateWeakPtrs();
    // Remove only the callback slots this actual owner installed before capture
    // cancellation can synchronously call back into a retired profile.
    if (Bookmarks()) {
      Bookmarks()->SetDragCallbacks({}, {}, {}, {});
      Bookmarks()->SetProjectionChangedCallback({});
      Bookmarks()->SetTabsDropCallback({});
      Bookmarks()->CancelDrag();
      Bookmarks()->ClearExternalBookmarkInsertion(false);
    }
    if (Pins()) {
      Pins()->SetEntryDragCallbacks({}, {}, {});
      Pins()->CancelEntryDrag();
      Pins()->SetDropInsertion(std::nullopt);
    }
    if (TabsTree()) {
      TabsTree()->ClearExternalDrop(false);
    }
    tabs_target_.reset();
    remove_only_ = false;
    landing_pin_ = false;
    landing_tabs_ = false;
    candidate_id_.reset();
    autoscroll_.Stop();
    HidePreview();
    hint_.Hide();
    if (auto* highlight = highlight_.view(); highlight && highlight->parent())
      highlight->parent()->RemoveChildViewT(highlight);
  }
  void Cancel() {
    if (retired_)
      return;
    const auto alive = weak_.GetWeakPtr();
    if (Bookmarks())
      Bookmarks()->CancelDrag();
    if (!alive)
      return;
    if (Pins())
      Pins()->CancelEntryDrag();
    if (!alive)
      return;
    SavedCleanup();
    if (!alive)
      return;
    BookmarkCleanup();
    if (alive)
      hint_.Hide();
  }
  bool remove_only() const { return remove_only_; }
  const bookmarks::BookmarkNode* candidate() const {
    if (!Current() || !candidate_id_)
      return nullptr;
    const auto* node =
        static_cast<const VerticalTabBookmarksView*>(bookmarks_.view())
            ->FindNode(*candidate_id_);
    return node && node->uuid() == candidate_uuid_ ? node : nullptr;
  }

 private:
  bool Current() const {
    return !retired_ && browser_ && region_.view() && section_.view() &&
           bookmarks_.view() && pins_.view() && outer_scroll_.view() &&
           preview_.view() && admission_ &&
           browser_->GetProfile() == profile_ &&
           browser_->GetTabStripModel() == tab_model_;
  }
  VerticalTabBookmarksView* Bookmarks() {
    return static_cast<VerticalTabBookmarksView*>(bookmarks_.view());
  }
  VerticalPinnedTabEntriesView* Pins() {
    return static_cast<VerticalPinnedTabEntriesView*>(pins_.view());
  }
  AuxBookmarksSection* Section() {
    return static_cast<AuxBookmarksSection*>(section_.view());
  }
  AuxOrganizationTreeView* TabsTree() {
    return static_cast<AuxOrganizationTreeView*>(tabs_tree_.view());
  }
  CrossSectionDragPreview* Preview() {
    return static_cast<CrossSectionDragPreview*>(preview_.view());
  }
  views::ScrollView* OuterScroll() {
    return static_cast<views::ScrollView*>(outer_scroll_.view());
  }
  bool Admits() const {
    return admission_->AdmitsProfilePreview(region_.view()->width());
  }
  // The list the pointer is over; none beside the sidebar. Folders route to
  // Bookmarks or Tabs only (Pins stays URL-only), symmetric with Tab folders.
  drag_math::Section SectionAt(const gfx::Point& pointer,
                               bool allow_pins = true) {
    const bool bookmarks = Section()->GetVisible() && Section()->expanded() &&
                           Bookmarks()->GetVisible();
    auto sections = GetAuxSidebarDragSections(
        *region_.view(), *OuterScroll(), bookmarks ? Section() : nullptr,
        tabs_section_.view(), *Pins());
    if (!allow_pins) {
      sections.pins = gfx::Rect();
    }
    at_ = drag_math::SectionAt(sections, pointer, at_);
    return at_;
  }
  // Unified Tabs drop indicator for Bookmark folders, Bookmark URLs, and Saved
  // Pins: positional gap + soft slot (or folder light) whenever Tabs has rows,
  // falling back to TabsDropHighlight only for an empty/unready Tabs section.
  void UpdateTabsDropTarget(const gfx::Point& pointer, bool active) {
    if (!active) {
      tabs_target_.reset();
      if (auto* tree = TabsTree()) {
        tree->ClearExternalDrop(true);
      }
      ShowTabsHighlight(false);
      return;
    }
    if (auto* tree = TabsTree()) {
      tabs_target_ = tree->UpdateExternalDrop(pointer);
    } else {
      tabs_target_.reset();
    }
    ShowTabsHighlight(!tabs_target_.has_value());
  }
  // Puts the card away, unless it is on its way into the place it was dropped.
  void HidePreview() {
    // Move the lock first: Hide/layout can retire the coordinator. Its local
    // destructor still releases the genuine registered lock without touching
    // us.
    auto release = std::move(drag_lock_);
    if (Preview() && !Preview()->landing())
      Preview()->Hide();
  }
  // Carries the dragged row or pin's card under the pointer, as `shape`.
  bool Carry(const std::u16string& title,
             const ui::ImageModel& image,
             const gfx::Rect& source,
             Shape source_shape,
             const gfx::Point& pointer,
             Shape shape,
             const gfx::Size& size) {
    if (!Current())
      return false;
    if (admission_->hover_expanded() && !drag_lock_) {
      const auto alive = weak_.GetWeakPtr();
      auto lock = delegate_->AcquireDragExpansionLock();
      if (!alive || !Current())
        return false;
      CHECK(lock);
      drag_lock_ = std::move(lock);
    }
    Preview()->Carry(title, image, source, source_shape, pointer, shape, size);
    return true;
  }
  // The tab list lit as the place a bookmark or pin would go back to.
  void ShowTabsHighlight(bool shown) {
    auto* highlight = static_cast<TabsDropHighlight*>(highlight_.view());
    auto* tabs = tabs_section_.view();
    if (!shown || !tabs || !Current()) {
      if (highlight) highlight->SetShown(false);
      return;
    }
    if (!highlight) {
      // Under the card, over the lists.
      auto* region = region_.view();
      highlight = region->AddChildViewAt(std::make_unique<TabsDropHighlight>(),
                                         region->GetIndexOf(Preview()).value());
      highlight_.SetView(highlight);
    }
    // The part of Tabs in view, to the rows' own edges.
    gfx::Rect bounds = gfx::IntersectRects(tabs->GetBoundsInScreen(),
                                           OuterScroll()->GetBoundsInScreen());
    bounds.Inset(gfx::Insets::VH(0, frame_metrics::Gutter()));
    highlight->SetBoundsRect(views::View::ConvertRectFromScreen(region_.view(), bounds));
    highlight->SetShown(true);
  }
  // A drag near the list's top or bottom edge scrolls it, as a tab row's does.
  void TrackAutoscroll(const gfx::Point& pointer) {
    drag_pointer_ = pointer;
    auto* scroll = OuterScroll();
    if (!scroll || !scroll->GetBoundsInScreen().Contains(pointer) ||
        !InAutoscrollBand(*scroll, pointer)) {
      autoscroll_.Stop();
    } else if (!autoscroll_.IsRunning()) {
      autoscroll_.Start(FROM_HERE, base::Milliseconds(16),
          base::BindRepeating(&Impl::AutoscrollTick, weak_.GetWeakPtr()));
    }
  }
  void AutoscrollTick() {
    auto* scroll = OuterScroll();
    if (!scroll || !Current())
      return;
    AutoscrollStep(*scroll, drag_pointer_);
    // The rows moved under a still pointer: a bookmark drag finds its place again.
    Bookmarks()->ContinueDragAtLastPoint();
  }
  // A bookmark (folder or URL) dropped on Tabs moves cleanly into the target
  // slot/folder of this Space. Owns removing the bookmark once committed.
  bool BookmarkToTabs(const bookmarks::BookmarkNode& node,
                      const gfx::Point& pointer) {
    if (!Current() || node.is_permanent_node() ||
        IsSpaceBookmarkFolder(node) ||
        SectionAt(pointer, /*allow_pins=*/node.is_url()) !=
            drag_math::Section::kTabs) {
      return false;
    }
    auto target = tabs_target_;
    tabs_target_.reset();
    ShowTabsHighlight(false);
    auto* tree = TabsTree();
    auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());

    const bool is_folder = node.is_folder();
    if (!is_folder && !node.is_url()) {
      if (tree) tree->ClearExternalDrop(true);
      return false;
    }
    const auto associated =
        is_folder ? std::nullopt : Bookmarks()->GetAssociatedTabHandle(node);
    const std::string space_id =
        target ? target->space_id
               : (window ? window->ActiveSpaceId() : std::string());
    const bool url_valid =
        is_folder ||
        (node.url().is_valid() && node.url().spec().size() <= 32768);
    const bool has_org_service =
        organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
            profile_) != nullptr;
    const bool use_org_move =
        !space_id.empty() && url_valid &&
        (is_folder || (window && has_org_service));
    if (use_org_move) {
      const std::string parent_id = target ? target->parent_id : std::string();
      const uint64_t index =
          target ? target->index : std::numeric_limits<uint64_t>::max();
      const std::string source_uuid = node.uuid().AsLowercaseString();
      const std::string logical_id =
          base::Uuid::GenerateRandomV4().AsLowercaseString();
      const bool had_associated = associated.has_value() && associated->Get();
      const gfx::Rect source_origin = bookmark_source_origin_;
      landing_tabs_ = true;
      if (tree) {
        tree->HoldExternalDrop();
      }
      if (target && !target->slot_screen.IsEmpty()) {
        Preview()->SetShown(target->into_folder ? 0.55f : 1.f);
        Preview()->Settle(target->slot_screen, Shape::kRow);
      } else {
        Preview()->Hide();
      }
      RunWhenOrganizationSettles(
          browser_,
          base::BindOnce(
              [](base::WeakPtr<BrowserWindowInterface> browser,
                 std::string source_uuid, std::string space_id,
                 std::string parent_id, uint64_t index,
                 std::string logical_id,
                 organization::OrganizationService&,
                 organization::Context context,
                 organization::OrganizationService::Reply reply) {
                auto* owner =
                    browser
                        ? organization::OrganizationProfileServiceFactory::
                              GetForProfileIfExists(browser->GetProfile())
                        : nullptr;
                if (!owner) {
                  std::move(reply).Run({organization::Error::kOwnerLost});
                  return;
                }
                owner->MoveBookmarkFolderToTabs(
                    std::move(context), std::move(source_uuid),
                    std::move(space_id), std::move(parent_id), index,
                    std::move(reply), std::move(logical_id));
              },
              browser_, source_uuid, space_id, parent_id, index, logical_id),
          base::BindOnce(
              [](base::WeakPtr<Impl> owner, bool is_url,
                 bool had_associated, std::string logical_id,
                 gfx::Rect source_origin,
                 organization::CommitResult result) {
                if (!owner || !owner->Current()) {
                  return;
                }
                owner->landing_tabs_ = false;
                if (result.error == organization::Error::kNone) {
                  if (is_url && !had_associated) {
                    if (auto* w = AuxOrganizationWindowController::FromBrowser(
                            owner->browser_.get())) {
                      w->OpenLogicalTab(logical_id, base::DoNothing());
                    }
                  }
                } else {
                  if (auto* w = AuxOrganizationWindowController::FromBrowser(
                          owner->browser_.get())) {
                    w->AnnounceStatus(OrganizationErrorMessage(result.error));
                  }
                }
                if (auto* t = owner->TabsTree()) {
                  t->ReleaseDrop();
                }
                owner->Bookmarks()->SettleDetachedDrag();
                if (result.error != organization::Error::kNone &&
                    !source_origin.IsEmpty()) {
                  owner->Preview()->SetShown(1.f);
                  owner->Preview()->Settle(source_origin, Shape::kRow);
                } else {
                  owner->HidePreview();
                }
              },
              weak_.GetWeakPtr(), !is_folder, had_associated, logical_id,
              source_origin));
      return true;
    }

    if (is_folder) {
      if (tree) tree->ClearExternalDrop(true);
      return false;
    }

    // Fallback when Tabs is empty or organization is unavailable (e.g. Incognito).
    if (tree) tree->ClearExternalDrop(false);
    const GURL url = node.url();
    const base::Uuid bookmark_uuid = node.uuid();
    if (!associated || !associated->Get()) {
      browser_->OpenGURL(url, WindowOpenDisposition::kNewForegroundTab);
    }
    if (auto* bm = BookmarkModelFactory::GetForBrowserContext(profile_)) {
      if (const auto* bm_node = bm->GetNodeByUuid(
              bookmark_uuid, bookmarks::BookmarkModel::NodeTypeForUuidLookup::
                                 kLocalOrSyncableNodes)) {
        bm->Remove(bm_node, bookmarks::metrics::BookmarkEditSource::kUser,
                   FROM_HERE);
      }
    }
    Bookmarks()->SettleDetachedDrag();
    HidePreview();
    return true;
  }
  std::optional<gfx::Rect> SavedUpdate(
      const VerticalPinnedTabEntriesView::EntryDragData& data,
      const gfx::Rect& source,
      const gfx::Point& pointer) {
    if (!Current())
      return std::nullopt;
    TrackAutoscroll(pointer);
    const auto alive = weak_.GetWeakPtr();
    const auto section = Admits() ? SectionAt(pointer) : drag_math::Section::kNone;
    if (section == drag_math::Section::kBookmarks) {
      // Anywhere in the section counts: over its heading the pin goes first,
      // under its last bookmark last.
      const gfx::Rect rows = gfx::IntersectRects(Bookmarks()->GetBoundsInScreen(),
                                                 OuterScroll()->GetBoundsInScreen());
      std::optional<gfx::Rect> insertion;
      if (!rows.IsEmpty())
        insertion = Bookmarks()->UpdateExternalBookmarkInsertion(
            data.saved.url, data.title,
            gfx::Point(std::clamp(pointer.x(), rows.x(), rows.right() - 1),
                       std::clamp(pointer.y(), rows.y(), rows.bottom() - 1)));
      if (!alive || !Current())
        return std::nullopt;
      if (insertion) {
        remove_only_ = false;
        UpdateTabsDropTarget(pointer, false);
        // The tile turns into the row it would be, still under the pointer.
        if (!Carry(data.title, data.image, source, Shape::kTile, pointer,
                   Shape::kRow, insertion->size()))
          return std::nullopt;
        Preview()->SetShown(Bookmarks()->external_insertion_into_folder() ? 0.55f : 1.f);
        SetSavedZone(drag_math::Section::kBookmarks);
        return insertion;
      }
    }
    Bookmarks()->ClearExternalBookmarkInsertion(true);
    if (!alive || !Current())
      return std::nullopt;
    if (section == drag_math::Section::kTabs && tabs_section_.view()) {
      // Over Tabs it would be unpinned into the exact opened slot/folder.
      remove_only_ = true;
      UpdateTabsDropTarget(pointer, true);
      const gfx::Size row(
          tabs_target_ && !tabs_target_->slot_screen.IsEmpty()
              ? tabs_target_->slot_screen.width()
              : std::max(0, tabs_section_.view()->width() -
                                2 * frame_metrics::Gutter()),
          frame_metrics::RowHeight());
      if (!Carry(data.title, data.image, source, Shape::kTile, pointer, Shape::kRow, row))
        return std::nullopt;
      Preview()->SetShown(tabs_target_ && tabs_target_->into_folder ? 0.55f : 1.f);
      SetSavedZone(drag_math::Section::kTabs);
      // Engaged and not empty: the release is the region's, as over Bookmarks.
      return tabs_target_ ? tabs_target_->slot_screen : gfx::Rect(pointer, row);
    }
    if (remove_only_) {
      remove_only_ = false;
      UpdateTabsDropTarget(pointer, false);
    }
    HidePreview();
    SetSavedZone(drag_math::Section::kPins);
    return std::nullopt;  // intra-saved-pin reorder remains leaf-owned.
  }
  void SavedFinish(const VerticalPinnedTabEntriesView::EntryDragData& data,
                   base::OnceCallback<void(bool)> done) {
    if (!Current()) { std::move(done).Run(false); return; }
    const bool remove_only = std::exchange(remove_only_, false);
    auto tabs_target = std::exchange(tabs_target_, std::nullopt);
    ShowTabsHighlight(false);
    // Into Bookmarks or Tabs the card settles in the place the rows opened.
    std::optional<gfx::Rect> slot;
    if (!remove_only) {
      slot = Bookmarks()->external_insertion_slot();
    } else if (tabs_target && !tabs_target->slot_screen.IsEmpty()) {
      slot = tabs_target->slot_screen;
      if (auto* tree = TabsTree()) {
        tree->HoldExternalDrop();
      }
    } else if (auto* tree = TabsTree()) {
      tree->ClearExternalDrop(true);
    }
    if (slot) {
      const bool into_folder =
          remove_only && tabs_target && tabs_target->into_folder;
      Preview()->SetShown(into_folder ? 0.55f : 1.f);
      Preview()->Settle(*slot, Shape::kRow);
    } else {
      Preview()->Hide();
    }
    if (!Current()) { std::move(done).Run(false); return; }
    auto saved = data.saved;
    saved.title = data.title;
    const std::string logical_id = saved.logical_id;
    ConvertSavedPinToBookmark(*browser_, *Pins(), *Bookmarks(), saved,
        data.live_tab, remove_only, base::BindOnce(
          [](base::WeakPtr<Impl> owner, bool remove_only,
             std::optional<AuxOrganizationTreeView::ExternalDropTarget> target,
             std::string logical_id,
             base::OnceCallback<void(bool)> done, bool success) {
            if (!owner || !owner->Current()) { std::move(done).Run(false); return; }
            if (success && remove_only && target && !logical_id.empty()) {
              organization::Command move;
              move.action = organization::Action::kMoveEntry;
              move.id = std::move(logical_id);
              move.space_id = target->space_id;
              move.parent_id = target->parent_id;
              move.index = target->index;
              std::vector<organization::Command> commands;
              commands.push_back(std::move(move));
              RunOrganizationCommands(
                  owner->browser_, std::move(commands),
                  base::BindOnce(
                      [](base::WeakPtr<Impl> owner,
                         base::OnceCallback<void(bool)> done,
                         organization::CommitResult) {
                        if (owner && owner->Current()) {
                          if (auto* t = owner->TabsTree()) t->ReleaseDrop();
                          owner->HidePreview();
                          owner->delegate_->SavedPinConversionCompleted();
                        }
                        std::move(done).Run(true);
                      },
                      owner, std::move(done)));
              return;
            }
            if (remove_only) {
              if (auto* t = owner->TabsTree()) t->ReleaseDrop();
            }
            owner->HidePreview();
            if (!owner || !owner->Current()) { std::move(done).Run(false); return; }
            if (success) owner->delegate_->SavedPinConversionCompleted();
            std::move(done).Run(success);
          }, weak_.GetWeakPtr(), remove_only, std::move(tabs_target),
          logical_id, std::move(done)));
  }
  // Aux: a pin's tile carried onto Bookmarks or Tabs, or back to the pins, is
  // a level change on the trackpad, once per crossing. Bookmarks feel their
  // own places.
  void SetSavedZone(drag_math::Section zone) {
    if (std::exchange(saved_zone_, zone) != zone)
      PerformHaptic(Haptic::kLevelChange);
  }
  // Back over the pins mid-drag, and when a pin's drag ends.
  void SavedCleanup() {
    autoscroll_.Stop();
    at_ = drag_math::Section::kNone;
    saved_zone_ = drag_math::Section::kPins;
    const auto alive = weak_.GetWeakPtr();
    if (Bookmarks())
      Bookmarks()->ClearExternalBookmarkInsertion(true);
    if (!alive)
      return;
    remove_only_ = false;
    UpdateTabsDropTarget({}, false);
    HidePreview();
  }
  // Every move of a dragged bookmark (URL or folder), and its release: carries
  // its card and says which list it is over.
  BookmarkDragRoute BookmarkUpdate(const bookmarks::BookmarkNode* node,
                                   const ui::ImageModel& image,
                                   const gfx::Rect& source,
                                   const gfx::Point& pointer) {
    if (!Current())
      return BookmarkDragRoute::kList;
    TrackAutoscroll(pointer);
    candidate_id_.reset();
    if (!node || node->is_permanent_node() || IsSpaceBookmarkFolder(*node) ||
        (!node->is_url() && !node->is_folder())) {
      return BookmarkDragRoute::kList;
    }
    const bool is_url = node->is_url();
    bookmark_source_origin_ = source;
    const int64_t id = node->id();
    const auto uuid = node->uuid();
    std::u16string title = node->GetTitle();
    if (title.empty() && is_url)
      title = base::UTF8ToUTF16(node->url().has_host() ? node->url().host() : node->url().spec());
    const auto alive = weak_.GetWeakPtr();
    const auto section = Admits() ? SectionAt(pointer, /*allow_pins=*/is_url)
                                  : drag_math::Section::kNone;
    auto route = BookmarkDragRoute::kList;
    Shape shape = Shape::kRow;
    gfx::Size size = source.size();
    if (is_url && section == drag_math::Section::kPins) {
      // The tiles make room at the nearest place; with nothing pinned yet the
      // grid shows its first place at the top of the sidebar.
      auto slot = Pins()->UpdateDropInsertion(pointer);
      if (alive && Current() && slot && slot->IsEmpty()) {
        // The grid has only now come into the sidebar: lay it out to learn the place.
        if (auto* widget = region_.view()->GetWidget()) widget->LayoutRootViewIfNecessary();
        if (alive && Current()) slot = Pins()->UpdateDropInsertion(pointer);
      }
      if (!alive || !Current())
        return BookmarkDragRoute::kList;
      const auto* current = Bookmarks()->FindNode(id);
      if (slot && !slot->IsEmpty() && current && current->uuid() == uuid) {
        candidate_id_ = id;
        candidate_uuid_ = uuid;
        pin_slot_ = *slot;
        route = BookmarkDragRoute::kPins;
        shape = Shape::kTile;
        size = slot->size();
      }
    } else if (section == drag_math::Section::kTabs) {
      route = BookmarkDragRoute::kTabs;
    }
    if (route != BookmarkDragRoute::kPins) {
      Pins()->SetDropInsertion(std::nullopt);
      if (!alive || !Current())
        return BookmarkDragRoute::kList;
    }
    UpdateTabsDropTarget(pointer, route == BookmarkDragRoute::kTabs);
    if (!alive || !Current())
      return BookmarkDragRoute::kList;
    if (!Carry(title, image, source, Shape::kRow, pointer, shape, size))
      return BookmarkDragRoute::kList;
    Preview()->SetShown(
        route == BookmarkDragRoute::kTabs && tabs_target_ &&
                tabs_target_->into_folder
            ? 0.55f
            : 1.f);
    return route;
  }
  // Dropped on Pins: it becomes a pin.
  void BookmarkFinish(const bookmarks::BookmarkNode* node) {
    if (!Current() || !node || !node->is_url()) return;
    const auto associated = Bookmarks()->GetAssociatedTabHandle(*node);
    // The card settles into the pin's place, which stays open until the pin
    // itself is in it.
    landing_pin_ = true;
    if (pin_slot_) Preview()->Settle(*pin_slot_, Shape::kTile);
    if (!Current()) return;
    ConvertBookmarkToPinnedEntry(*browser_, *Pins(), *node, associated,
        base::BindOnce([](base::WeakPtr<Impl> owner, bool success) {
          if (!owner || !owner->Current()) return;
          owner->candidate_id_.reset();
          owner->landing_pin_ = false;
          const auto alive = owner;
          // Not pinned after all: its place closes.
          if (!success) owner->Pins()->SetDropInsertion(std::nullopt);
          if (!alive || !owner->Current()) return;
          // Pinned or not, the bookmarks come to rest.
          owner->Bookmarks()->SettleDetachedDrag();
          if (!alive || !owner->Current()) return;
          owner->HidePreview();
          if (alive && owner->Current() && success)
            owner->delegate_->BookmarkConversionCompleted();
        }, weak_.GetWeakPtr()));
  }
  // The drag ended inside Bookmarks.
  void BookmarkLand(const gfx::Rect& slot, bool dropped, base::OnceClosure landed) {
    if (!Current()) {
      if (landed) std::move(landed).Run();
      return;
    }
    Preview()->SetShown(1.f);
    if (dropped) Preview()->Settle(slot, Shape::kRow, std::move(landed));
    else Preview()->Return(slot, Shape::kRow, std::move(landed));
  }
  // A bookmark's drag is over, however it ended.
  void BookmarkCleanup() {
    autoscroll_.Stop();
    candidate_id_.reset();
    pin_slot_.reset();
    at_ = drag_math::Section::kNone;
    const auto alive = weak_.GetWeakPtr();
    if (Pins() && !landing_pin_)
      Pins()->SetDropInsertion(std::nullopt);
    if (!alive)
      return;
    if (!landing_tabs_) {
      UpdateTabsDropTarget({}, false);
    } else {
      ShowTabsHighlight(false);
    }
    HidePreview();
  }
  void ProjectionChanged() {
    if (!Current())
      return;
    hint_.Update(Bookmarks()->drag_projection_active(),
                 Bookmarks()->drag_projection_detached(),
                 Bookmarks()->drag_title(), Bookmarks()->drag_screen_point());
    // Over the page the hint says what a drop does; the card gives way to it.
    if (Current())
      Preview()->SetShown(Bookmarks()->drag_projection_detached() ? 0.f : 1.f);
  }

  base::WeakPtr<BrowserWindowInterface> browser_;
  const raw_ptr<Profile> profile_;
  const raw_ptr<TabStripModel> tab_model_;
  const raw_ref<Delegate> delegate_;
  views::ViewTracker region_, section_, bookmarks_, tabs_section_, tabs_tree_,
      pins_, outer_scroll_, live_pins_, preview_, highlight_;
  base::RepeatingTimer autoscroll_;
  gfx::Point drag_pointer_;
  base::WeakPtr<ProfilePreviewAdmission> admission_;
  BookmarkDragHint hint_;
  std::unique_ptr<ExpandOnHoverLock> drag_lock_;
  std::optional<int64_t> candidate_id_;
  base::Uuid candidate_uuid_;
  std::optional<AuxOrganizationTreeView::ExternalDropTarget> tabs_target_;
  // The list the dragged bookmark or pin is over.
  drag_math::Section at_ = drag_math::Section::kNone;
  // The list a dragged pin's tile would land in, as last felt.
  drag_math::Section saved_zone_ = drag_math::Section::kPins;
  // Where a bookmark carried over Pins would go, on screen.
  std::optional<gfx::Rect> pin_slot_;
  // Screen bounds of the source bookmark row so failed Tabs commits bounce back.
  gfx::Rect bookmark_source_origin_;
  // A bookmark dropped on Pins or Tabs is settling asynchronously.
  bool landing_pin_ = false;
  bool landing_tabs_ = false;
  bool remove_only_ = false;
  bool retired_ = false;
  base::WeakPtrFactory<Impl> weak_{this};
};
CrossSectionDragCoordinator::CrossSectionDragCoordinator(
    BrowserWindowInterface& browser,
    views::View& region,
    AuxBookmarksSection& bookmarks,
    views::View& tabs_section,
    AuxOrganizationTreeView* tabs_tree,
    VerticalPinnedTabEntriesView& saved_pins,
    views::View& actual_outer_scroll_body,
    PinnedTabContainerView* actual_live_pinned_tabs,
    ProfilePreviewAdmission& admission,
    CrossSectionDragPreview& preview,
    Delegate& delegate)
    : impl_(std::make_unique<Impl>(browser,
                                   region,
                                   bookmarks,
                                   tabs_section,
                                   tabs_tree,
                                   saved_pins,
                                   actual_outer_scroll_body,
                                   actual_live_pinned_tabs,
                                   admission,
                                   preview,
                                   delegate)) {}
CrossSectionDragCoordinator::~CrossSectionDragCoordinator() = default;
void CrossSectionDragCoordinator::Cancel() {
  impl_->Cancel();
}
void CrossSectionDragCoordinator::Retire() {
  impl_->Retire();
}
bool CrossSectionDragCoordinator::remove_without_insertion() const {
  return impl_->remove_only();
}
const bookmarks::BookmarkNode* CrossSectionDragCoordinator::candidate_bookmark()
    const {
  return impl_->candidate();
}
}  // namespace aux
